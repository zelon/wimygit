import { runGit } from "./git-api";
import { getLfsLocks, getLfsLocalLocks } from "./git-lfs";

// ─── Per-repo setting ─────────────────────────────────────────────────────────
//
// Easy mode is remembered per repository path: { [repoPath]: true }.

export const EASY_MODE_STORAGE_KEY = "wimygit_easy_mode";

export type EasyModeMap = Record<string, boolean>;

export function loadEasyModeMap(): EasyModeMap {
  try {
    const raw = localStorage.getItem(EASY_MODE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const map: EasyModeMap = {};
        for (const [k, v] of Object.entries(parsed)) if (v === true) map[k] = true;
        return map;
      }
    }
  } catch {
    // ignore
  }
  return {};
}

export function saveEasyModeMap(map: EasyModeMap): void {
  try {
    localStorage.setItem(EASY_MODE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

// ─── Easy Commit ──────────────────────────────────────────────────────────────
//
// Commits only the selected files and pushes them, in one step:
//   0. pre-checks (upstream, selected files locked by someone else)
//   1. git fetch
//   2. conflict check: files changed upstream since the merge base must not
//      overlap any local change, or bringing them in would clash
//   3. git merge --ff-only @{u} when behind (safe after step 2)
//   4. git add (new files) + git commit -- <selected>
//   5. git push; on failure the commit is undone (reset --soft) and the
//      selected files are unstaged, so the repo looks as it did before.
// Anything staged beforehand that was not selected is left alone.

export type EasyCommitStep = "check" | "fetch" | "update" | "commit" | "push";

export const EASY_COMMIT_STEP_LABELS: Record<EasyCommitStep, string> = {
  check: "Checking...",
  fetch: "Fetching...",
  update: "Getting latest...",
  commit: "Committing...",
  push: "Pushing...",
};

export type EasyCommitResult =
  | { status: "ok"; pushedFiles: string[] }
  /** Stopped before anything changed. */
  | { status: "blocked"; title: string; message: string; files?: string[] }
  /** Failed after the commit; the commit was undone. */
  | { status: "failed"; title: string; message: string };

export interface EasyCommitOptions {
  cwd: string;
  /** Selected files, as shown in the unstaged list. */
  files: string[];
  /** The subset of `files` that is untracked. */
  untracked: Set<string>;
  message: string;
  /** Every file with a local change (staged, unstaged, untracked). */
  localChanges: string[];
  /** Whether the repo has LFS lockable files, so locks are worth checking. */
  checkLfsLocks: boolean;
  onStep?: (step: EasyCommitStep) => void;
}

const PUSH_REJECTED = /\[rejected\]|non-fast-forward|fetch first|\(stale info\)/i;

function gitError(stderr: string, stdout: string, fallback: string): string {
  return (stderr || stdout).trim() || fallback;
}

export async function easyCommit(opts: EasyCommitOptions): Promise<EasyCommitResult> {
  // One automatic retry when someone pushes between our fetch and our push.
  const first = await easyCommitOnce(opts);
  if (first.status === "failed" && first.title === RETRY_MARKER) {
    const second = await easyCommitOnce(opts);
    if (second.status === "failed" && second.title === RETRY_MARKER) {
      return {
        status: "failed",
        title: "Push was rejected",
        message:
          "Someone else pushed at the same time. Your commit was undone and your files are unchanged. Please try again.",
      };
    }
    return second;
  }
  return first;
}

const RETRY_MARKER = "__retry__";

async function easyCommitOnce(opts: EasyCommitOptions): Promise<EasyCommitResult> {
  const { cwd, files, untracked, message, localChanges, checkLfsLocks, onStep } = opts;

  // ── 0. Pre-checks ──
  onStep?.("check");
  if (files.length === 0) {
    return { status: "blocked", title: "No files selected", message: "Select the files to commit." };
  }
  if (!message.trim()) {
    return { status: "blocked", title: "No commit message", message: "Enter a commit message." };
  }
  const upstream = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], cwd);
  if (upstream.exit_code !== 0 || !upstream.stdout.trim()) {
    return {
      status: "blocked",
      title: "No upstream branch",
      message:
        "This branch is not connected to a remote branch, so Easy Commit cannot push it. Switch to Normal mode to set it up.",
    };
  }
  if (checkLfsLocks) {
    try {
      const [all, mine] = await Promise.all([getLfsLocks(cwd), getLfsLocalLocks(cwd)]);
      const mineSet = new Set(mine.map((l) => l.lock_id));
      const selected = new Set(files);
      const others = all.filter(
        (l) => selected.has(l.filename) && !mineSet.has(l.lock_id),
      );
      if (others.length > 0) {
        return {
          status: "blocked",
          title: "Files locked by someone else",
          message: "These files are locked by another user:",
          files: others.map((l) => `${l.filename} (${l.owner})`),
        };
      }
    } catch {
      // LFS unavailable: skip the lock check, the server enforces locks on push.
    }
  }

  // ── 1. Fetch ──
  onStep?.("fetch");
  const fetch = await runGit(["fetch"], cwd);
  if (fetch.exit_code !== 0) {
    return {
      status: "blocked",
      title: "Fetch failed",
      message: gitError(fetch.stderr, fetch.stdout, "git fetch failed"),
    };
  }

  // ── 2. Conflict check ──
  const upstreamChanged = await runGit(
    ["-c", "core.quotePath=false", "diff", "--name-only", "HEAD...@{u}"],
    cwd,
  );
  if (upstreamChanged.exit_code !== 0) {
    return {
      status: "blocked",
      title: "Conflict check failed",
      message: gitError(upstreamChanged.stderr, upstreamChanged.stdout, "git diff failed"),
    };
  }
  const changedUpstream = new Set(upstreamChanged.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
  const overlap = [...new Set(localChanges)].filter((f) => changedUpstream.has(f));
  if (overlap.length > 0) {
    return {
      status: "blocked",
      title: "Someone else changed the same files",
      message:
        "These files have newer versions on the server. Nothing was committed.",
      files: overlap,
    };
  }

  // ── 3. Bring in upstream changes (none overlap local changes) ──
  const behind = await runGit(["rev-list", "--count", "HEAD..@{u}"], cwd);
  if (behind.exit_code === 0 && parseInt(behind.stdout.trim(), 10) > 0) {
    onStep?.("update");
    const ahead = await runGit(["rev-list", "--count", "@{u}..HEAD"], cwd);
    const isAhead = ahead.exit_code === 0 && parseInt(ahead.stdout.trim(), 10) > 0;
    // Local unpushed commits (made in Normal mode) need a rebase; otherwise
    // a fast-forward, which never touches the changed files.
    const update = isAhead
      ? await runGit(["rebase", "--autostash", "@{u}"], cwd)
      : await runGit(["merge", "--ff-only", "@{u}"], cwd);
    if (update.exit_code !== 0) {
      if (isAhead) await runGit(["rebase", "--abort"], cwd);
      return {
        status: "blocked",
        title: "Could not get the latest changes",
        message: gitError(update.stderr, update.stdout, "Update failed") + "\n\nNothing was committed.",
      };
    }
  }

  // ── 4. Commit the selected files only ──
  onStep?.("commit");
  const newFiles = files.filter((f) => untracked.has(f));
  if (newFiles.length > 0) {
    const add = await runGit(["add", "--", ...newFiles], cwd);
    if (add.exit_code !== 0) {
      await runGit(["reset", "-q", "--", ...newFiles], cwd);
      return {
        status: "failed",
        title: "Commit failed",
        message: gitError(add.stderr, add.stdout, "git add failed"),
      };
    }
  }
  const commit = await runGit(["commit", "-m", message, "--", ...files], cwd);
  if (commit.exit_code !== 0) {
    await runGit(["reset", "-q", "--", ...files], cwd);
    return {
      status: "failed",
      title: "Commit failed",
      message: gitError(commit.stderr, commit.stdout, "git commit failed"),
    };
  }
  const head = (await runGit(["rev-parse", "HEAD"], cwd)).stdout.trim();

  // ── 5. Push ──
  onStep?.("push");
  const push = await runGit(["push"], cwd);
  if (push.exit_code === 0) return { status: "ok", pushedFiles: files };

  // The push may have reached the server even though it reported an error.
  await runGit(["fetch"], cwd);
  const onServer = await runGit(["merge-base", "--is-ancestor", head, "@{u}"], cwd);
  if (onServer.exit_code === 0) return { status: "ok", pushedFiles: files };

  // Undo our commit, but only if HEAD is still the commit we made.
  const nowHead = (await runGit(["rev-parse", "HEAD"], cwd)).stdout.trim();
  let undone = false;
  if (nowHead === head) {
    const reset = await runGit(["reset", "-q", "--soft", "HEAD~1"], cwd);
    if (reset.exit_code === 0) {
      await runGit(["reset", "-q", "--", ...files], cwd);
      undone = true;
    }
  }
  const pushErr = gitError(push.stderr, push.stdout, "git push failed");
  if (undone && PUSH_REJECTED.test(pushErr)) {
    return { status: "failed", title: RETRY_MARKER, message: pushErr };
  }
  return {
    status: "failed",
    title: "Push failed",
    message: undone
      ? `${pushErr}\n\nYour commit was undone and your files are unchanged.`
      : `${pushErr}\n\nThe commit could not be undone automatically; it is still in your local history.`,
  };
}
