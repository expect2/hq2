#!/usr/bin/env bash
set -euo pipefail

# hq2 one-step installer (supports local checkout install or curl-pipeable GitHub install)
# Usage:
#   ./install.sh                                # Install from current checkout
#   curl -fsSL https://raw.githubusercontent.com/expect2/hq2/main/install.sh | bash

HQ2_HOME="${HQ2_HOME:-$HOME/.hq2}"
INSTALL_DIR="$HQ2_HOME/app"
BIN_DIR="${HQ2_BIN_DIR:-$HOME/.local/bin}"
REPO_URL="${HQ2_REPO_URL:-https://github.com/expect2/hq2.git}"

say() { printf "\033[1m[hq2]\033[0m %s\n" "$*"; }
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

if ! command -v git >/dev/null 2>&1; then
  MISSING_DEPS+=("git")
fi

if ! command -v tmux >/dev/null 2>&1; then
  MISSING_DEPS+=("tmux")
fi

BUN_STATUS="ok"
BUN_VERSION=""
if ! command -v bun >/dev/null 2>&1; then
  BUN_STATUS="missing"
  MISSING_DEPS+=("bun")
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
        printf "  • \033[1mgit\033[0m is not installed.\n" >&2
        if [ "$OS_NAME" = "Darwin" ]; then
          printf "    Install with: xcode-select --install   (or: brew install git)\n\n" >&2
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
          printf "    Install with: brew install tmux\n\n" >&2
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
            printf "    Install with: curl -fsSL https://bun.sh/install | bash   (or: brew install oven-sh/bun/bun)\n\n" >&2
          else
            printf "    Install with: curl -fsSL https://bun.sh/install | bash\n\n" >&2
          fi
        fi
        ;;
    esac
  done

  printf "After installing the missing tool(s), open a new shell (or refresh PATH) and re-run this installer.\n" >&2
  exit 1
fi

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

mkdir -p "$HQ2_HOME" "$BIN_DIR"

if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/package.json" ] && [ -f "$SCRIPT_DIR/bin/hq2.mjs" ]; then
  say "Installing hq2 from local checkout: $SCRIPT_DIR"
  SRC_DIR="$SCRIPT_DIR"
else
  say "Cloning/updating hq2 into $INSTALL_DIR"
  if [ -d "$INSTALL_DIR/.git" ]; then
    git -C "$INSTALL_DIR" pull --ff-only
  else
    rm -rf "$INSTALL_DIR"
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  fi
  SRC_DIR="$INSTALL_DIR"
fi

say "Installing dependencies and building..."
(cd "$SRC_DIR" && bun install --frozen-lockfile 2>/dev/null || bun install)
(cd "$SRC_DIR" && bun run build)

chmod +x "$SRC_DIR/bin/hq2.mjs"
ln -sf "$SRC_DIR/bin/hq2.mjs" "$BIN_DIR/hq2"

say "Installed hq2 -> $BIN_DIR/hq2"

if ! command -v hq2 >/dev/null 2>&1; then
  say "Add $BIN_DIR to your PATH:"
  echo "  export PATH=\"$BIN_DIR:\$PATH\""
fi

say "Installing hq2 agent coordination skill..."
"$BIN_DIR/hq2" install-skill || true

if [ "${HQ2_SKIP_BOOT:-0}" != "1" ]; then
  say "Configuring user-space hq2d boot persistence..."
  "$BIN_DIR/hq2" internal install-boot || true
fi

if ! command -v vercel >/dev/null 2>&1; then
  say "Tip: install Vercel CLI ('npm i -g vercel') and run 'hq2 board setup' to enable multi-agent Vercel Board coordination."
else
  say "Tip: run 'hq2 board setup' (or press 'B' inside hq2) to connect your Vercel Board."
fi

say "Done! Run 'hq2' to open the cockpit."
