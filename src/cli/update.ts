import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { runningHq2SourceRoot } from "../shared/source-repo.js";
import { assertNotBlockedInAgentSession } from "./operator.js";

export async function runUpdate(args: string[]): Promise<void> {
  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) {
    console.log([
      "Usage: hq2 update [--harnesses]",
      "",
      "Update this Git checkout or download a fresh copy of the installed GitHub archive.",
      "--harnesses   Also update the installed Claude Code, Codex, Antigravity and Grok CLIs.",
      "Install locked dependencies and rebuild with Bun, even when the branch is current.",
      "Run `hq2 restart` once agents are idle to load the new build.",
    ].join("\n"));
    return;
  }
  const withHarnesses = args.length === 1 && args[0] === "--harnesses";
  if (args.length && !withHarnesses) throw new Error("Usage: hq2 update [--harnesses]");
  assertNotBlockedInAgentSession("update");

  const root = runningHq2SourceRoot();
  if (!root) throw new Error("Could not locate the hq2 installation.");
  if (existsSync(join(root, ".git"))) {
    updateCheckout(root);
  } else {
    const { ARCHIVE_METADATA, updateArchive } = await import("../../scripts/archive-install.js");
    if (!existsSync(join(root, ARCHIVE_METADATA))) {
      throw new Error(`Run bash install.sh in the extracted hq2 folder first (${root}), then run hq2 update.`);
    }
    const changed = updateArchive(root);
    console.log(changed
      ? "Updated the hq2 archive. Run `hq2 restart` once agents are idle, then reopen the TUI."
      : "Archive installation is up to date.");
  }
  if (withHarnesses) {
    const { updateHarnesses } = await import("./update-harnesses.js");
    if (!await updateHarnesses()) process.exitCode = 1;
  }
}

function updateCheckout(root: string): void {
  // Git hooks and other callers may export their own repository or index. Clear
  // Git's repository-local environment for the build as well as for Git itself.
  const env = { ...process.env };
  const git = (...argv: string[]) =>
    execFileSync("git", argv, { cwd: root, env, encoding: "utf8", stdio: ["inherit", "pipe", "pipe"] }).trimEnd();
  for (const name of git("rev-parse", "--local-env-vars").split("\n")) delete env[name];
  if (realpathSync(git("rev-parse", "--show-toplevel")) !== root) {
    throw new Error(`The hq2 package at ${root} must be the root of its own Git checkout.`);
  }

  const branch = git("branch", "--show-current");
  if (!branch) {
    throw new Error(`The hq2 installation at ${root} has a detached HEAD (pinned tag or commit). Select a tracking branch there to enable updates.`);
  }
  const ref = `refs/heads/${branch}`;
  const [upstreamRemote, upstreamRef] = git("for-each-ref", "--format=%(upstream:remotename)%0a%(upstream:remoteref)", ref).split("\n");
  if (git("status", "--porcelain", "--untracked-files=no", "--ignore-submodules=none")) {
    throw new Error(`The hq2 checkout at ${root} has uncommitted changes to tracked files. Commit or stash them before updating.`);
  }

  // Local installs can point to linked worktrees whose branch has never tracked a remote.
  // Resolve the remote's actual HEAD even if the local origin/HEAD is missing or stale.
  const fallback = !upstreamRemote || !upstreamRef;
  const remote = fallback ? "origin" : upstreamRemote;
  const remoteRef = fallback ? "HEAD" : upstreamRef;
  if (fallback && git("config", "--default", "", "--get", `branch.${branch}.merge`)) {
    throw new Error(`Branch ${branch} has an invalid upstream. Repair its Git tracking configuration in ${root} before updating.`);
  }
  if (fallback && !git("remote").split("\n").includes("origin")) {
    throw new Error(`Branch ${branch} in ${root} has no upstream or origin remote. Configure a tracking branch to enable updates.`);
  }
  console.log(`Updating ${root} (${branch} from ${remote}/${remoteRef.replace(/^refs\/heads\//, "")})`);
  // Pin the advertised commit before fetching; concurrent fetches cannot change this target.
  const target = git("ls-remote", "--exit-code", "--", remote, remoteRef).split("\t")[0];
  if (!target) throw new Error(`Could not resolve ${remoteRef} on ${remote}.`);
  git("fetch", "--no-tags", "--no-recurse-submodules", "--", remote, remoteRef);
  if (git("branch", "--show-current") !== branch) {
    throw new Error(`The checked-out branch changed during fetch. Run hq2 update again in ${root}.`);
  }
  const [ahead, behind] = git("rev-list", "--left-right", "--count", `HEAD...${target}`).split(/\s+/).map(Number);
  if (ahead && (behind || fallback)) {
    throw new Error(`Branch ${branch} cannot fast-forward to ${remote}/${remoteRef} without dropping local work. Reconcile it or set its intended upstream before updating.`);
  }
  if (behind) {
    git("merge", "--ff-only", "--no-squash", "--no-autostash", "--no-overwrite-ignore", target);
  } else {
    console.log(ahead ? `Keeping ${ahead} local commit(s) ahead of upstream.` : "Already up to date.");
  }

  // Rebuild current HEAD on every run so a failed install/build is retryable.
  for (const argv of [["install", "--frozen-lockfile"], ["run", "build"]]) {
    const cmd = `bun ${argv.join(" ")}`;
    console.log(cmd);
    const result = spawnSync(process.execPath, argv, { cwd: root, env, stdio: "inherit" });
    if (result.error || result.status !== 0) {
      throw new Error(`${cmd} failed in ${root}${result.error ? `: ${result.error.message}` : ""}. Fix the error and rerun hq2 update.`);
    }
  }
  console.log(`Built hq2 at ${git("rev-parse", "--short", "HEAD")}. Run \`hq2 restart\` once agents are idle, then reopen the TUI.`);
}
