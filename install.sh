#!/usr/bin/env bash
set -euo pipefail

# hq2 one-step installer (supports local checkout install or curl-pipeable GitHub install)
# Usage:
#   ./install.sh                                # Install from current checkout
#   curl -fsSL https://raw.githubusercontent.com/expect2/hq2/main/install.sh | bash
# Optional env vars:
#   HQ2_HOME             Data directory (default: $HOME/.hq2)
#   HQ2_BIN_DIR          Symlink directory (default: $HOME/.local/bin)
#   HQ2_REPO_URL         Git remote URL (default: https://github.com/expect2/hq2.git)
#   HQ2_REF              Optional branch, tag, or commit SHA to install
#   HQ2_SKIP_BOOT=1      Skip launchd/systemd boot service setup
#   HQ2_FORCE_RESTART=1  Restart hq2d even if same build or agents are working (also --force-restart)
#   HQ2_NO_MODIFY_PATH=1 Skip updating ~/.zprofile or ~/.profile when BIN_DIR is not on PATH

HQ2_HOME="${HQ2_HOME:-$HOME/.hq2}"
INSTALL_DIR="$HQ2_HOME/app"
BIN_DIR="${HQ2_BIN_DIR:-$HOME/.local/bin}"
HQ2_REPO_URL_EXPLICIT=0
if [ -n "${HQ2_REPO_URL:-}" ]; then
  HQ2_REPO_URL_EXPLICIT=1
fi
REPO_URL="${HQ2_REPO_URL:-https://github.com/expect2/hq2.git}"
HQ2_REF="${HQ2_REF:-}"
FORCE_RESTART="${HQ2_FORCE_RESTART:-0}"
OVERRIDE_REMOTE_NAME=""
ARCHIVE_TEMP=""

cleanup_override_remote() {
  if [ -n "$ARCHIVE_TEMP" ]; then rm -rf "$ARCHIVE_TEMP"; fi
  if [ -n "$OVERRIDE_REMOTE_NAME" ] && [ -d "$INSTALL_DIR/.git" ]; then
    git -C "$INSTALL_DIR" remote remove "$OVERRIDE_REMOTE_NAME" >/dev/null 2>&1 || true
    OVERRIDE_REMOTE_NAME=""
  fi
}
trap cleanup_override_remote EXIT

for arg in "$@"; do
  case "$arg" in
    --force-restart)
      FORCE_RESTART=1
      ;;
  esac
done

say() { printf "\033[1m[hq2]\033[0m %s\n" "$*"; }
warn() { printf "\033[33m[hq2] warning:\033[0m %s\n" "$*" >&2; }
die() { printf "\033[31m[hq2] error:\033[0m %s\n" "$*" >&2; exit 1; }

OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
case "$OS_NAME" in
  Darwin)
    PLATFORM="macOS"
    ;;
  Linux)
    if grep -qi microsoft /proc/version 2>/dev/null; then
      PLATFORM="Linux (WSL2)"
    else
      PLATFORM="Linux"
    fi
    ;;
  MINGW*|MSYS*|CYGWIN*)
    die "Native Windows shell ($OS_NAME) is not supported. Run hq2 inside WSL2 (or run .\\install.ps1 from PowerShell)."
    ;;
  *)
    die "Unsupported OS: $OS_NAME (hq2 supports macOS, Linux, and Windows via WSL2)"
    ;;
esac

say "Detected platform: $PLATFORM"

# Check all required prerequisites up front and give clear, OS-specific instructions
MISSING_DEPS=()
version_lt() {
  # Returns 0 (true) if $1 < $2 (semver major.minor.patch)
  local a_maj a_min a_pat b_maj b_min b_pat
  IFS='.' read -r a_maj a_min a_pat <<< "${1%%-*}"
  IFS='.' read -r b_maj b_min b_pat <<< "${2%%-*}"
  a_maj=${a_maj:-0}; a_min=${a_min:-0}; a_pat=${a_pat:-0}
  b_maj=${b_maj:-0}; b_min=${b_min:-0}; b_pat=${b_pat:-0}
  if [ "$a_maj" -ne "$b_maj" ]; then [ "$a_maj" -lt "$b_maj" ]; return; fi
  if [ "$a_min" -ne "$b_min" ]; then [ "$a_min" -lt "$b_min" ]; return; fi
  [ "$a_pat" -lt "$b_pat" ]
}

HAS_BREW=0
if command -v brew >/dev/null 2>&1; then
  HAS_BREW=1
fi

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  candidate="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [ -f "$candidate/package.json" ] && [ -f "$candidate/bin/hq2.mjs" ]; then SCRIPT_DIR="$candidate"; fi
fi

ARCHIVE_INSTALL=0
if [ -n "$SCRIPT_DIR" ] && [ ! -e "$SCRIPT_DIR/.git" ]; then
  # GitHub's Download ZIP / source tarball. No Git or macOS CLT probe is necessary.
  ARCHIVE_INSTALL=1
elif [ -z "$SCRIPT_DIR" ] && [ -L "$HQ2_HOME/archive/current" ] && [ ! -e "$INSTALL_DIR/.git" ]; then
  ARCHIVE_INSTALL=1
else
  GIT_BIN="$(command -v git 2>/dev/null || true)"
  if [ -z "$GIT_BIN" ] || { [ "$OS_NAME" = "Darwin" ] && [ "$GIT_BIN" = "/usr/bin/git" ] && ! xcode-select -p >/dev/null 2>&1; } || ! git --version >/dev/null 2>&1; then
    if [ -n "$SCRIPT_DIR" ] || [ -e "$INSTALL_DIR/.git" ]; then
      MISSING_DEPS+=("git")
    else
      ARCHIVE_INSTALL=1
    fi
  fi
fi

if ! command -v tmux >/dev/null 2>&1; then
  MISSING_DEPS+=("tmux")
fi

BUN_STATUS="ok"
BUN_VERSION=""
if ! command -v bun >/dev/null 2>&1; then
  BUN_STATUS="missing"
  MISSING_DEPS+=("bun")
  if [ "$OS_NAME" = "Linux" ] && ! command -v unzip >/dev/null 2>&1; then
    MISSING_DEPS+=("unzip")
  fi
else
  BUN_VERSION="$(bun --version 2>/dev/null || echo "0.0.0")"
  if version_lt "$BUN_VERSION" "1.4.4"; then
    BUN_STATUS="outdated"
    MISSING_DEPS+=("bun")
  fi
fi

if [ "${#MISSING_DEPS[@]}" -gt 0 ]; then
  printf "\n\033[31m[hq2] Missing required prerequisite(s):\033[0m %s\n\n" "${MISSING_DEPS[*]}" >&2

  for dep in "${MISSING_DEPS[@]}"; do
    case "$dep" in
      git)
        printf "  • \033[1mgit\033[0m is not installed or unavailable.\n" >&2
        if [ "$OS_NAME" = "Darwin" ]; then
          printf "    macOS needs Apple's Command Line Tools: run xcode-select --install, then re-run this installer\n" >&2
          if [ "$HAS_BREW" -eq 1 ]; then
            printf "    (or install with Homebrew: brew install git)\n" >&2
          fi
          printf "\n" >&2
        else
          printf "    Install with:\n" >&2
          printf "      Ubuntu/Debian: sudo apt update && sudo apt install -y git\n" >&2
          printf "      Fedora/RHEL:   sudo dnf install -y git\n" >&2
          printf "      Arch:          sudo pacman -S git\n\n" >&2
        fi
        ;;
      tmux)
        printf "  • \033[1mtmux\033[0m is not installed (hq2 uses an isolated 'tmux -L hq2' server for agent PTYs).\n" >&2
        if [ "$OS_NAME" = "Darwin" ]; then
          if [ "$HAS_BREW" -eq 1 ]; then
            printf "    Install with: brew install tmux\n\n" >&2
          else
            printf "    Homebrew is not installed. Install Homebrew first:\n" >&2
            printf '      /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"\n' >&2
            printf "    Then install tmux:\n" >&2
            printf "      brew install tmux\n\n" >&2
          fi
        else
          printf "    Install with:\n" >&2
          printf "      Ubuntu/Debian: sudo apt update && sudo apt install -y tmux\n" >&2
          printf "      Fedora/RHEL:   sudo dnf install -y tmux\n" >&2
          printf "      Arch:          sudo pacman -S tmux\n\n" >&2
        fi
        ;;
      bun)
        if [ "$BUN_STATUS" = "outdated" ]; then
          printf "  • \033[1mbun >= 1.4.4\033[0m is required (found %s).\n" "$BUN_VERSION" >&2
          printf "    Upgrade with: bun upgrade\n\n" >&2
        else
          printf "  • \033[1mbun (>= 1.4.4)\033[0m is not installed.\n" >&2
          if [ "$OS_NAME" = "Darwin" ]; then
            if [ "$HAS_BREW" -eq 1 ]; then
              printf "    Install with Homebrew (recommended): brew install oven-sh/bun/bun\n" >&2
              printf "    Or with the official script:         curl -fsSL https://bun.sh/install | bash\n" >&2
              printf "    If using the curl installer on fresh macOS, add Bun to ~/.zprofile:\n" >&2
              printf '      export PATH="$HOME/.bun/bin:$PATH"\n' >&2
              printf "    Then open a new shell or run: source ~/.zprofile\n\n" >&2
            else
              printf "    Install with: curl -fsSL https://bun.sh/install | bash\n" >&2
              printf "    Then add Bun to ~/.zprofile (bun.sh/install skips profile edits if ~/.zshrc is absent):\n" >&2
              printf '      export PATH="$HOME/.bun/bin:$PATH"\n' >&2
              printf "    Open a new shell or run: source ~/.zprofile\n\n" >&2
            fi
          else
            printf "    Install with: curl -fsSL https://bun.sh/install | bash\n\n" >&2
          fi
        fi
        ;;
      unzip)
        printf "  • \033[1munzip\033[0m is not installed (required by the Bun installer).\n" >&2
        printf "    Install with:\n" >&2
        printf "      Ubuntu/Debian: sudo apt update && sudo apt install -y unzip\n" >&2
        printf "      Fedora/RHEL:   sudo dnf install -y unzip\n" >&2
        printf "      Arch:          sudo pacman -S unzip\n\n" >&2
        ;;
    esac
  done

  printf "After installing the missing tool(s), open a new shell (or refresh PATH) and re-run this installer.\n" >&2
  exit 1
fi

mkdir -p "$HQ2_HOME" "$BIN_DIR"

if [ "$ARCHIVE_INSTALL" -eq 1 ]; then
  archive_repo="${REPO_URL#https://github.com/}"
  archive_repo="${archive_repo%/}"
  archive_repo="${archive_repo%.git}"
  archive_ref="${HQ2_REF:-main}"
  if [[ "$REPO_URL" != https://github.com/* || ! "$archive_repo" =~ ^[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+$ || "$archive_repo" == *..* ]]; then
    die "Archive installs require an HTTPS GitHub repository URL (HQ2_REPO_URL)."
  fi
  if [[ ! "$archive_ref" =~ ^[a-zA-Z0-9._/-]+$ || "$archive_ref" == *..* || "$archive_ref" == /* ]]; then
    die "Invalid GitHub archive ref: $archive_ref"
  fi
  SRC_DIR="$HQ2_HOME/archive/current"
  archive_source="$SCRIPT_DIR"
  if [ -z "$archive_source" ] && [ -L "$SRC_DIR" ] && [ -z "$HQ2_REF" ] && [ "$HQ2_REPO_URL_EXPLICIT" -eq 0 ]; then
    # Re-running the one-liner follows the archive's recorded repository and ref.
    "$SRC_DIR/bin/hq2.mjs" update
  else
    if [ -z "$archive_source" ]; then
      command -v curl >/dev/null && command -v tar >/dev/null || die "Downloading an hq2 archive requires curl and tar. You can also extract GitHub's Download ZIP and run bash install.sh."
      ARCHIVE_TEMP="$(mktemp -d "${TMPDIR:-/tmp}/hq2-install.XXXXXXXX")"
      archive_source="$ARCHIVE_TEMP/source"
      mkdir "$archive_source"
      say "Downloading $archive_repo at $archive_ref"
      curl -q --fail --silent --show-error --proto '=https' --max-filesize 67108864 \
        --output "$ARCHIVE_TEMP/source.tar.gz" -- "https://codeload.github.com/$archive_repo/tar.gz/$archive_ref"
      tar -xzf "$ARCHIVE_TEMP/source.tar.gz" --no-same-owner --no-same-permissions --strip-components=1 -C "$archive_source"
    fi
    if [ ! -f "$archive_source/scripts/archive-install.ts" ]; then
      die "This source version predates the Git-free installer. Select a newer ref or install it with Git."
    fi
    say "Installing hq2 from source archive into $HQ2_HOME/archive"
    bun "$archive_source/scripts/archive-install.ts" "$archive_source" "$HQ2_HOME/archive" "$archive_repo" "$archive_ref"
  fi
elif [ -n "$SCRIPT_DIR" ]; then
  say "Installing hq2 from local checkout: $SCRIPT_DIR"
  SRC_DIR="$SCRIPT_DIR"
else
  say "Cloning/updating hq2 into $INSTALL_DIR"
  if [ -d "$INSTALL_DIR/.git" ]; then
    ORIGIN_URL="$(git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || true)"
    USE_OVERRIDE_REMOTE=0
    TARGET_REMOTE="origin"
    QUERY_REPO_URL="${ORIGIN_URL:-$REPO_URL}"
    if [ "$HQ2_REPO_URL_EXPLICIT" -eq 1 ] && [ "$REPO_URL" != "$ORIGIN_URL" ]; then
      USE_OVERRIDE_REMOTE=1
      TARGET_REMOTE="hq2-tmp-$$-$(date +%s)"
      while git -C "$INSTALL_DIR" remote get-url "$TARGET_REMOTE" >/dev/null 2>&1; do
        TARGET_REMOTE="${TARGET_REMOTE}-x"
      done
      QUERY_REPO_URL="$REPO_URL"
      git -C "$INSTALL_DIR" remote add "$TARGET_REMOTE" "$REPO_URL"
      OVERRIDE_REMOTE_NAME="$TARGET_REMOTE"
    fi

    if [ -n "$HQ2_REF" ]; then
      say "Updating $INSTALL_DIR to ref: $HQ2_REF"
      if [ "$USE_OVERRIDE_REMOTE" -eq 1 ]; then
        if git -C "$INSTALL_DIR" fetch --no-tags "$TARGET_REMOTE" "+refs/heads/$HQ2_REF:refs/remotes/$TARGET_REMOTE/$HQ2_REF" 2>/dev/null; then
          git -C "$INSTALL_DIR" checkout --no-track -B "$HQ2_REF" "refs/remotes/$TARGET_REMOTE/$HQ2_REF"
        elif git -C "$INSTALL_DIR" fetch --no-tags "$TARGET_REMOTE" "+refs/tags/$HQ2_REF:refs/remotes/$TARGET_REMOTE/tags/$HQ2_REF" 2>/dev/null \
          && git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/remotes/$TARGET_REMOTE/tags/$HQ2_REF"; then
          git -C "$INSTALL_DIR" checkout --detach "refs/remotes/$TARGET_REMOTE/tags/$HQ2_REF"
        elif printf "%s" "$HQ2_REF" | grep -Eq '^[0-9a-fA-F]{7,40}$'; then
          if git -C "$INSTALL_DIR" fetch --no-tags --depth 1 "$TARGET_REMOTE" "$HQ2_REF" 2>/dev/null \
            && git -C "$INSTALL_DIR" rev-parse --verify --quiet "FETCH_HEAD^{commit}" >/dev/null; then
            git -C "$INSTALL_DIR" checkout --detach "FETCH_HEAD^{commit}"
          else
            git -C "$INSTALL_DIR" fetch --no-tags "$TARGET_REMOTE" "+refs/heads/*:refs/remotes/$TARGET_REMOTE/*" "+refs/tags/*:refs/remotes/$TARGET_REMOTE/tags/*" 2>/dev/null || true
            OVERRIDE_COMMIT_FOUND=0
            if git -C "$INSTALL_DIR" rev-parse --verify --quiet "${HQ2_REF}^{commit}" >/dev/null; then
              TARGET_COMMIT="$(git -C "$INSTALL_DIR" rev-parse --verify "${HQ2_REF}^{commit}")"
              while IFS= read -r override_ref; do
                [ -n "$override_ref" ] || continue
                if git -C "$INSTALL_DIR" merge-base --is-ancestor "$TARGET_COMMIT" "$override_ref" 2>/dev/null; then
                  OVERRIDE_COMMIT_FOUND=1
                  break
                fi
              done < <(git -C "$INSTALL_DIR" for-each-ref --format='%(refname)' "refs/remotes/$TARGET_REMOTE")
            fi
            if [ "$OVERRIDE_COMMIT_FOUND" -eq 1 ]; then
              git -C "$INSTALL_DIR" checkout --detach "${HQ2_REF}^{commit}"
            else
              die "Commit '$HQ2_REF' not found in $QUERY_REPO_URL. Existing checkout in $INSTALL_DIR was left unchanged."
            fi
          fi
        else
          die "Ref '$HQ2_REF' not found on remote $QUERY_REPO_URL (no matching branch or tag). Existing checkout in $INSTALL_DIR was left unchanged."
        fi
      else
        if git -C "$INSTALL_DIR" fetch --tags origin "+refs/heads/$HQ2_REF:refs/remotes/origin/$HQ2_REF" 2>/dev/null; then
          git -C "$INSTALL_DIR" checkout -B "$HQ2_REF" "refs/remotes/origin/$HQ2_REF"
          git -C "$INSTALL_DIR" branch --set-upstream-to="origin/$HQ2_REF" "$HQ2_REF" >/dev/null 2>&1 || true
        elif git -C "$INSTALL_DIR" fetch origin "+refs/tags/$HQ2_REF:refs/tags/$HQ2_REF" 2>/dev/null \
          && git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/tags/$HQ2_REF"; then
          git -C "$INSTALL_DIR" checkout --detach "refs/tags/$HQ2_REF"
        elif printf "%s" "$HQ2_REF" | grep -Eq '^[0-9a-fA-F]{7,40}$'; then
          git -C "$INSTALL_DIR" fetch --depth 1 origin "$HQ2_REF" 2>/dev/null || true
          if ! git -C "$INSTALL_DIR" rev-parse --verify --quiet "${HQ2_REF}^{commit}" >/dev/null; then
            if [ -f "$INSTALL_DIR/.git/shallow" ]; then
              git -C "$INSTALL_DIR" fetch --prune --unshallow --tags origin "+refs/heads/*:refs/remotes/origin/*" 2>/dev/null \
                || git -C "$INSTALL_DIR" fetch --prune --unshallow --tags origin 2>/dev/null \
                || true
            else
              git -C "$INSTALL_DIR" fetch --prune --tags origin "+refs/heads/*:refs/remotes/origin/*" 2>/dev/null \
                || git -C "$INSTALL_DIR" fetch --prune --tags origin 2>/dev/null \
                || true
            fi
          fi
          if git -C "$INSTALL_DIR" rev-parse --verify --quiet "${HQ2_REF}^{commit}" >/dev/null; then
            git -C "$INSTALL_DIR" checkout --detach "${HQ2_REF}^{commit}"
          else
            die "Commit '$HQ2_REF' not found in $QUERY_REPO_URL. Existing checkout in $INSTALL_DIR was left unchanged."
          fi
        else
          git -C "$INSTALL_DIR" remote prune origin >/dev/null 2>&1 || true
          die "Ref '$HQ2_REF' not found on remote $QUERY_REPO_URL (no matching branch or tag). Existing checkout in $INSTALL_DIR was left unchanged."
        fi
      fi
    elif [ "$USE_OVERRIDE_REMOTE" -eq 1 ]; then
      say "Updating $INSTALL_DIR from override remote: $QUERY_REPO_URL"
      git -C "$INSTALL_DIR" fetch --no-tags "$TARGET_REMOTE" "+refs/heads/*:refs/remotes/$TARGET_REMOTE/*"
      DEFAULT_BRANCH="$(git -C "$INSTALL_DIR" ls-remote --symref "$TARGET_REMOTE" HEAD 2>/dev/null | awk '/^ref: refs\/heads\// { sub("^ref: refs/heads/", "", $2); print $2; exit }' || true)"
      if [ -z "$DEFAULT_BRANCH" ]; then
        if git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/remotes/$TARGET_REMOTE/main"; then
          DEFAULT_BRANCH="main"
        elif git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/remotes/$TARGET_REMOTE/master"; then
          DEFAULT_BRANCH="master"
        fi
      fi
      if [ -n "$DEFAULT_BRANCH" ] && git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/remotes/$TARGET_REMOTE/$DEFAULT_BRANCH"; then
        git -C "$INSTALL_DIR" checkout --detach "refs/remotes/$TARGET_REMOTE/$DEFAULT_BRANCH"
      elif git -C "$INSTALL_DIR" fetch --no-tags --depth 1 "$TARGET_REMOTE" HEAD 2>/dev/null \
        && git -C "$INSTALL_DIR" rev-parse --verify --quiet "FETCH_HEAD^{commit}" >/dev/null; then
        git -C "$INSTALL_DIR" checkout --detach "FETCH_HEAD^{commit}"
      else
        die "Unable to determine default branch for $QUERY_REPO_URL. Existing checkout in $INSTALL_DIR was left unchanged."
      fi
    else
      CURRENT_BRANCH="$(git -C "$INSTALL_DIR" symbolic-ref --short -q HEAD || true)"
      if [ -n "$CURRENT_BRANCH" ]; then
        git -C "$INSTALL_DIR" pull --ff-only
      else
        git -C "$INSTALL_DIR" fetch origin
        DEFAULT_BRANCH="$(git -C "$INSTALL_DIR" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || true)"
        if [ -z "$DEFAULT_BRANCH" ]; then
          git -C "$INSTALL_DIR" remote set-head origin -a >/dev/null 2>&1 || true
          DEFAULT_BRANCH="$(git -C "$INSTALL_DIR" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || true)"
        fi
        if [ -z "$DEFAULT_BRANCH" ]; then
          if git -C "$INSTALL_DIR" show-ref --verify --quiet refs/remotes/origin/main; then
            DEFAULT_BRANCH="main"
          elif git -C "$INSTALL_DIR" show-ref --verify --quiet refs/remotes/origin/master; then
            DEFAULT_BRANCH="master"
          else
            die "Unable to determine default branch for $INSTALL_DIR (currently on detached HEAD). Set HQ2_REF=<branch|tag|sha> to select a ref."
          fi
        fi
        say "Checkout in $INSTALL_DIR was on detached HEAD; switching to $DEFAULT_BRANCH"
        git -C "$INSTALL_DIR" checkout -B "$DEFAULT_BRANCH" "refs/remotes/origin/$DEFAULT_BRANCH"
      fi
    fi

    cleanup_override_remote
  else
    rm -rf "$INSTALL_DIR"
    if [ -n "$HQ2_REF" ]; then
      say "Cloning hq2 at ref: $HQ2_REF"
      if ! git clone --depth 1 --branch "$HQ2_REF" "$REPO_URL" "$INSTALL_DIR" 2>/dev/null; then
        rm -rf "$INSTALL_DIR"
        git clone "$REPO_URL" "$INSTALL_DIR"
        if git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/remotes/origin/$HQ2_REF"; then
          git -C "$INSTALL_DIR" checkout -B "$HQ2_REF" "refs/remotes/origin/$HQ2_REF"
          git -C "$INSTALL_DIR" branch --set-upstream-to="origin/$HQ2_REF" "$HQ2_REF" >/dev/null 2>&1 || true
        elif git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/tags/$HQ2_REF"; then
          git -C "$INSTALL_DIR" checkout --detach "refs/tags/$HQ2_REF"
        elif git -C "$INSTALL_DIR" rev-parse --verify --quiet "${HQ2_REF}^{commit}" >/dev/null; then
          git -C "$INSTALL_DIR" checkout --detach "${HQ2_REF}^{commit}"
        else
          rm -rf "$INSTALL_DIR"
          die "Ref '$HQ2_REF' not found in $REPO_URL (no matching branch, tag, or commit)."
        fi
      fi
    else
      git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
    fi
  fi
  SRC_DIR="$INSTALL_DIR"
fi

if [ "$ARCHIVE_INSTALL" -eq 0 ]; then
  say "Installing dependencies and building..."
  (cd "$SRC_DIR" && bun install --frozen-lockfile 2>/dev/null || bun install)
  (cd "$SRC_DIR" && bun run build)
fi

chmod +x "$SRC_DIR/bin/hq2.mjs"
ln -sf "$SRC_DIR/bin/hq2.mjs" "$BIN_DIR/hq2"

say "Installed hq2 -> $BIN_DIR/hq2"

path_contains() {
  case ":$PATH:" in
    *":$1:"*) return 0 ;;
    *) return 1 ;;
  esac
}

if ! path_contains "$BIN_DIR"; then
  if [ "${HQ2_NO_MODIFY_PATH:-0}" != "1" ]; then
    RC_FILE=""
    if [ "$OS_NAME" = "Darwin" ]; then
      case "${SHELL:-/bin/zsh}" in
        */bash) RC_FILE="$HOME/.bash_profile" ;;
        *) RC_FILE="$HOME/.zprofile" ;;
      esac
    elif [ "$OS_NAME" = "Linux" ]; then
      RC_FILE="$HOME/.profile"
    fi

    if [ -n "$RC_FILE" ]; then
      if [ -f "$RC_FILE" ] && grep -Fq "# Added by hq2 installer" "$RC_FILE" 2>/dev/null; then
        : # Already added by hq2 installer
      else
        RC_WRITABLE=0
        if [ -e "$RC_FILE" ]; then
          [ -w "$RC_FILE" ] && RC_WRITABLE=1
        else
          [ -w "$(dirname "$RC_FILE")" ] && RC_WRITABLE=1
        fi

        if [ "$RC_WRITABLE" -eq 1 ]; then
          if [ "$BIN_DIR" = "$HOME/.local/bin" ]; then
            PATH_EXPORT_ENTRY='$HOME/.local/bin'
          else
            PATH_EXPORT_ENTRY="$BIN_DIR"
          fi
          {
            printf '\n# Added by hq2 installer\n'
            printf 'export PATH="%s:$PATH"\n' "$PATH_EXPORT_ENTRY"
          } >> "$RC_FILE"
          say "Added $BIN_DIR to PATH in $RC_FILE"
        else
          say "Add $BIN_DIR to your PATH:"
          echo "  export PATH=\"$BIN_DIR:\$PATH\""
        fi
      fi
    fi
  else
    say "Add $BIN_DIR to your PATH:"
    echo "  export PATH=\"$BIN_DIR:\$PATH\""
  fi
fi

INSTALL_WARNINGS=0

say "Installing hq2 agent coordination skill..."
SKILL_OUT=""
SKILL_RC=0
SKILL_OUT="$("$BIN_DIR/hq2" install-skill 2>&1)" || SKILL_RC=$?
if [ -n "$SKILL_OUT" ]; then
  printf "%s\n" "$SKILL_OUT"
fi
if [ "$SKILL_RC" -ne 0 ]; then
  warn "hq2 install-skill failed (exit $SKILL_RC); run '$BIN_DIR/hq2 install-skill' to retry."
  INSTALL_WARNINGS=$((INSTALL_WARNINGS + 1))
fi

if [ "${HQ2_SKIP_BOOT:-0}" != "1" ]; then
  say "Configuring user-space hq2d boot persistence..."
  BOOT_OUT=""
  BOOT_RC=0
  BOOT_ARGS=("internal" "install-boot")
  if [ "$FORCE_RESTART" = "1" ]; then
    BOOT_ARGS+=("--force-restart")
  fi
  BOOT_OUT="$("$BIN_DIR/hq2" "${BOOT_ARGS[@]}" 2>&1)" || BOOT_RC=$?
  if [ -n "$BOOT_OUT" ]; then
    printf "%s\n" "$BOOT_OUT"
  fi
  if [ "$BOOT_RC" -ne 0 ]; then
    warn "hq2 internal install-boot failed (exit $BOOT_RC); run '$BIN_DIR/hq2 internal install-boot' to retry."
    INSTALL_WARNINGS=$((INSTALL_WARNINGS + 1))
  elif [ -n "$BOOT_OUT" ]; then
    BOOT_WARN_COUNT="$(printf "%s\n" "$BOOT_OUT" | grep -Eic '^[[:space:]]*warning:' || true)"
    if [ "${BOOT_WARN_COUNT:-0}" -gt 0 ]; then
      INSTALL_WARNINGS=$((INSTALL_WARNINGS + BOOT_WARN_COUNT))
    fi
  fi
else
  if [ -f "$HQ2_HOME/hq2d.pid" ]; then
    RUNNING_PID="$(tr -d '[:space:]' < "$HQ2_HOME/hq2d.pid" 2>/dev/null || true)"
    if [ -n "$RUNNING_PID" ] && kill -0 "$RUNNING_PID" 2>/dev/null; then
      RUNNING_CMD=""
      if [ -r "/proc/$RUNNING_PID/cmdline" ]; then
        RUNNING_CMD="$(tr '\0' ' ' < "/proc/$RUNNING_PID/cmdline" 2>/dev/null | sed 's/[[:space:]]*$//' || true)"
      fi
      if [ -z "$RUNNING_CMD" ]; then
        RUNNING_CMD="$(ps -p "$RUNNING_PID" -o command= 2>/dev/null || true)"
      fi
      HQ2D_CMD_RE='^([^[:space:]]*/)?hq2d([[:space:]]|$)|^([^[:space:]]*/)?(bun|node)[[:space:]]+(run[[:space:]]+)?([^[:space:]]*/)?hq2d\.mjs([[:space:]]|$)|^([^[:space:]]*/)?hq2d\.mjs([[:space:]]|$)|^(([^[:space:]]*/)?(bun|node)[[:space:]]+(run[[:space:]]+)?)?([^[:space:]]*/)?hq2(\.mjs)?[[:space:]]+daemon([[:space:]]|$)|^([^[:space:]]*/)?(bun|node)[[:space:]]+(run[[:space:]]+)?([^[:space:]]*/)?src/daemon/entry\.ts([[:space:]]|$)'
      if printf "%s" "$RUNNING_CMD" | grep -Eq "$HQ2D_CMD_RE"; then
        warn "An unmanaged hq2d process (pid $RUNNING_PID) is already running and boot setup was skipped (HQ2_SKIP_BOOT=1). Restart it (e.g. 'hq2 down && hq2') so it picks up the new build."
        INSTALL_WARNINGS=$((INSTALL_WARNINGS + 1))
      fi
    fi
  fi
fi

if ! command -v vercel >/dev/null 2>&1; then
  say "Tip: install Vercel CLI ('npm i -g vercel') and run 'hq2 board setup' to enable multi-agent Vercel Board coordination."
else
  say "Tip: run 'hq2 board setup' (or press 'B' inside hq2) to connect your Vercel Board."
fi

if ! command -v hq2 >/dev/null 2>&1; then
  if [ "$INSTALL_WARNINGS" -gt 0 ]; then
    say "Done (with $INSTALL_WARNINGS warning(s) above). Open a new terminal (or run: export PATH=\"$BIN_DIR:\$PATH\"), then run: hq2"
  else
    say "Done! Open a new terminal (or run: export PATH=\"$BIN_DIR:\$PATH\"), then run: hq2"
  fi
else
  if [ "$INSTALL_WARNINGS" -gt 0 ]; then
    say "Done (with $INSTALL_WARNINGS warning(s) above). Run 'hq2' to open the cockpit."
  else
    say "Done! Run 'hq2' to open the cockpit."
  fi
fi
