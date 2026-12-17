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
// Commits only the selected files and, when the branch has an upstream,
// pushes them, in one go. The work is shown as steps:
//   fetch  - git fetch, then a conflict check (files changed upstream since
//            the merge base must not overlap any local change), then
//            git merge --ff-only @{u} (or a rebase) when behind
//   stage  - git add of the selected new (untracked) files
//   commit - git commit -- <selected>
//   push   - git push; on failure the commit is undone (reset --soft) and
//            the selected files are unstaged, so the repo looks as before.
// Without an upstream only stage and commit run. Pre-checks (message, files,
// LFS locks) run before the first step. Anything staged beforehand that was
// not selected is left alone.

export type EasyCommitStep = "fetch" | "stage" | "commit" | "push";

/** Text of each step while it runs, and once it is done or failed. */
export const EASY_COMMIT_STEP_TEXT: Record<EasyCommitStep, { running: string; name: string }> = {
  fetch: { running: "Fetching...", name: "Fetch" },
  stage: { running: "Staging...", name: "Stage" },
  commit: { running: "Committing...", name: "Commit" },
  push: { running: "Pushing...", name: "Push" },
};

export type EasyCommitResult =
  | { status: "ok"; pushed: boolean; pushedFiles: string[] }
  /** Stopped before anything changed. `step` is unset for pre-checks. */
  | { status: "blocked"; step?: EasyCommitStep; title: string; message: string; files?: string[] }
  /** Failed during stage, commit or push; the changes were undone. */
  | { status: "failed"; step: EasyCommitStep; title: string; message: string };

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
  /** Called with the steps that will run, before the first one starts
   *  (again if the whole run is retried). */
  onPlan?: (steps: EasyCommitStep[]) => void;
  /** Called when a step starts; `detail` replaces its running text
   *  (e.g. "Getting latest..." within the fetch step). */
  onStep?: (step: EasyCommitStep, detail?: string) => void;
}

const PUSH_REJECTED = /\[rejected\]|non-fast-forward|fetch first|\(stale info\)/i;

function gitError(stderr: string, stdout: string, fallback: string): string {
  return (stderr || stdout).trim() || fallback;
}

/** Whether the current branch tracks a remote branch (Easy Commit pushes). */
export async function hasUpstream(cwd: string): Promise<boolean> {
  const r = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], cwd);
  return r.exit_code === 0 && r.stdout.trim() !== "";
}

export async function easyCommit(opts: EasyCommitOptions): Promise<EasyCommitResult> {
  // One automatic retry when someone pushes between our fetch and our push.
  const first = await easyCommitOnce(opts);
  if (first.status === "failed" && first.title === RETRY_MARKER) {
    const second = await easyCommitOnce(opts);
    if (second.status === "failed" && second.title === RETRY_MARKER) {
      return {
        status: "failed",
        step: "push",
        title: "Push failed: rejected",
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
  const { cwd, files, untracked, message, localChanges, checkLfsLocks, onPlan, onStep } = opts;

  // ── Pre-checks ──
  if (files.length === 0) {
    return { status: "blocked", title: "No files selected", message: "Check the files to commit." };
  }
  if (!message.trim()) {
    return { status: "blocked", title: "No commit message", message: "Enter a commit message." };
  }
  const push = await hasUpstream(cwd);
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
  onPlan?.(push ? ["fetch", "stage", "commit", "push"] : ["stage", "commit"]);

  if (push) {
    // ── Fetch: fetch, conflict check, bring in upstream changes ──
    onStep?.("fetch");
    const fetch = await runGit(["fetch"], cwd);
    if (fetch.exit_code !== 0) {
      return {
        status: "blocked",
        step: "fetch",
        title: "Fetch failed",
        message: gitError(fetch.stderr, fetch.stdout, "git fetch failed"),
      };
    }

    onStep?.("fetch", "Checking for conflicts...");
    const upstreamChanged = await runGit(
      ["-c", "core.quotePath=false", "diff", "--name-only", "HEAD...@{u}"],
      cwd,
    );
    if (upstreamChanged.exit_code !== 0) {
      return {
        status: "blocked",
        step: "fetch",
        title: "Fetch failed: conflict check",
        message: gitError(upstreamChanged.stderr, upstreamChanged.stdout, "git diff failed"),
      };
    }
    const changedUpstream = new Set(upstreamChanged.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
    const overlap = [...new Set(localChanges)].filter((f) => changedUpstream.has(f));
    if (overlap.length > 0) {
      return {
        status: "blocked",
        step: "fetch",
        title: "Fetch stopped: someone else changed the same files",
        message:
          "These files have newer versions on the server. Nothing was committed.",
        files: overlap,
      };
    }

    const behind = await runGit(["rev-list", "--count", "HEAD..@{u}"], cwd);
    if (behind.exit_code === 0 && parseInt(behind.stdout.trim(), 10) > 0) {
      onStep?.("fetch", "Getting latest...");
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
          step: "fetch",
          title: "Fetch stopped: could not get the latest changes",
          message: gitError(update.stderr, update.stdout, "Update failed") + "\n\nNothing was committed.",
        };
      }
    }
  }

  // ── Stage the selected new files (tracked files are committed by path) ──
  onStep?.("stage");
  const newFiles = files.filter((f) => untracked.has(f));
  if (newFiles.length > 0) {
    const add = await runGit(["add", "--", ...newFiles], cwd);
    if (add.exit_code !== 0) {
      await runGit(["reset", "-q", "--", ...newFiles], cwd);
      return {
        status: "failed",
        step: "stage",
        title: "Stage failed",
        message: gitError(add.stderr, add.stdout, "git add failed"),
      };
    }
  }

  // ── Commit the selected files only ──
  onStep?.("commit");
  const commit = await runGit(["commit", "-m", message, "--", ...files], cwd);
  if (commit.exit_code !== 0) {
    await runGit(["reset", "-q", "--", ...files], cwd);
    return {
      status: "failed",
      step: "commit",
      title: "Commit failed",
      message: gitError(commit.stderr, commit.stdout, "git commit failed"),
    };
  }
  if (!push) return { status: "ok", pushed: false, pushedFiles: [] };
  const head = (await runGit(["rev-parse", "HEAD"], cwd)).stdout.trim();

  // ── Push ──
  onStep?.("push");
  const pushResult = await runGit(["push"], cwd);
  if (pushResult.exit_code === 0) return { status: "ok", pushed: true, pushedFiles: files };

  // The push may have reached the server even though it reported an error.
  await runGit(["fetch"], cwd);
  const onServer = await runGit(["merge-base", "--is-ancestor", head, "@{u}"], cwd);
  if (onServer.exit_code === 0) return { status: "ok", pushed: true, pushedFiles: files };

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
  const pushErr = gitError(pushResult.stderr, pushResult.stdout, "git push failed");
  if (undone && PUSH_REJECTED.test(pushErr)) {
    return { status: "failed", step: "push", title: RETRY_MARKER, message: pushErr };
  }
  return {
    status: "failed",
    step: "push",
    title: "Push failed",
    message: undone
      ? `${pushErr}\n\nYour commit was undone and your files are unchanged.`
      : `${pushErr}\n\nThe commit could not be undone automatically; it is still in your local history.`,
  };
}
