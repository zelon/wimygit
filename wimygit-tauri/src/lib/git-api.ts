import { invoke } from "@tauri-apps/api/core";
import type {
  RepoState,
  GitResult,
  GitStatus,
  BranchInfo,
  RemoteInfo,
  StashEntry,
  CommitInfo,
  CommitFile,
  TagInfo,
  WorktreeInfo,
  DirEntry,
  PluginInfo,
  PluginArgument,
  FileCommit,
  BlameEntry,
  BranchDiffCommit,
  BranchDiffFile,
} from "./git-types";

// ============= Git Executor =============

export async function findGitPath(): Promise<string> {
  return invoke<string>("find_git_path");
}

export async function runGit(args: string[], cwd: string): Promise<GitResult> {
  return invoke<GitResult>("run_git", { args, cwd });
}

export async function runGitSimple(
  args: string[],
  cwd: string
): Promise<string> {
  const result = await runGit(args, cwd);
  if (result.exit_code !== 0) {
    throw new Error(result.stderr || `git ${args[0]} failed`);
  }
  return result.stdout;
}

export async function getRepoState(cwd: string): Promise<RepoState> {
  return invoke<RepoState>("get_repo_state", { cwd });
}

/** Where HEAD is: on a branch, detached, or detached because a rebase is in progress. */
export type HeadState =
  | { kind: "branch"; name: string }
  | { kind: "detached" }
  | { kind: "rebasing"; detail: string | null };

/**
 * HEAD state together with the repo state it was derived from, so callers
 * that need both (e.g. the rebase/merge banner) do not query git twice.
 * `repoState` is null when it could not be read.
 */
export async function getHeadAndRepoState(
  cwd: string,
): Promise<{ head: HeadState; repoState: RepoState | null }> {
  const [branch, repoState] = await Promise.all([
    getCurrentBranch(cwd),
    getRepoState(cwd).catch(() => null),
  ]);
  return { head: toHeadState(branch, repoState), repoState };
}

function toHeadState(branch: string, repoState: RepoState | null): HeadState {
  // HEAD is detached during a rebase; report the rebase instead of a bare detached HEAD.
  if (repoState?.state === "rebase" || repoState?.state === "rebase-interactive") {
    return { kind: "rebasing", detail: repoState.detail };
  }
  // `git branch --show-current` prints nothing when HEAD is detached.
  return branch === "" ? { kind: "detached" } : { kind: "branch", name: branch };
}

export async function isGitRepository(path: string): Promise<boolean> {
  return invoke<boolean>("is_git_repository", { path });
}

export async function getRepositoryRoot(path: string): Promise<string> {
  return invoke<string>("get_repository_root", { path });
}

/**
 * Directory passed as the first command-line argument (e.g. `wimygit .`), or null.
 * Rejects with "Invalid directory: ..." if the argument is not a directory.
 */
export async function getStartupDir(): Promise<string | null> {
  return invoke<string | null>("get_startup_dir");
}

export async function getGitAuthor(
  cwd: string
): Promise<{ name: string; email: string }> {
  const [name, email] = await invoke<[string, string]>("get_git_author", {
    cwd,
  });
  return { name, email };
}

// ============= TimeLapse =============

/** Get all commits that touched a file, following renames. Newest first. */
export async function getFileCommits(
  cwd: string,
  filePath: string
): Promise<FileCommit[]> {
  return invoke<FileCommit[]>("get_file_commits", { cwd, filePath });
}

/** Get blame for every line of a file at the given commit (or HEAD if empty). */
export async function getBlameAtCommit(
  cwd: string,
  commitHash: string,
  filePath: string
): Promise<BlameEntry[]> {
  return invoke<BlameEntry[]>("get_blame_at_commit", { cwd, commitHash, filePath });
}

// ============= Git Status =============

export async function getGitStatus(cwd: string): Promise<GitStatus> {
  return invoke<GitStatus>("parse_git_status", { cwd });
}

// ============= Git Branches =============

export async function getBranches(cwd: string): Promise<BranchInfo[]> {
  return invoke<BranchInfo[]>("get_branches", { cwd });
}

export async function getCurrentBranch(cwd: string): Promise<string> {
  return invoke<string>("get_current_branch", { cwd });
}

export async function getLocalOnlyBranches(cwd: string): Promise<string[]> {
  return invoke<string[]>("get_local_only_branches", { cwd });
}

export async function getStaleBranches(cwd: string): Promise<string[]> {
  return invoke<string[]>("get_stale_remote_branches", { cwd });
}

// ============= Git Remotes =============

export async function getRemotes(cwd: string): Promise<RemoteInfo[]> {
  return invoke<RemoteInfo[]>("get_remotes", { cwd });
}

export async function addRemote(
  cwd: string,
  name: string,
  url: string
): Promise<void> {
  return invoke<void>("add_remote", { cwd, name, url });
}

export async function removeRemote(cwd: string, name: string): Promise<void> {
  return invoke<void>("remove_remote", { cwd, name });
}

// ============= Git Stash =============

export async function getStashList(cwd: string): Promise<StashEntry[]> {
  return invoke<StashEntry[]>("get_stash_list", { cwd });
}

export async function stashPush(
  cwd: string,
  message?: string,
  includeUntracked: boolean = false
): Promise<void> {
  return invoke<void>("stash_push", {
    cwd,
    message,
    include_untracked: includeUntracked,
  });
}

export async function stashApply(cwd: string, index: number): Promise<void> {
  return invoke<void>("stash_apply", { cwd, index });
}

export async function stashPop(cwd: string, index: number): Promise<void> {
  return invoke<void>("stash_pop", { cwd, index });
}

export async function stashDrop(cwd: string, index: number): Promise<void> {
  return invoke<void>("stash_drop", { cwd, index });
}

// ============= Git Operations =============

export async function gitFetch(
  cwd: string,
  remote: string = "origin"
): Promise<string> {
  return runGitSimple(["fetch", remote], cwd);
}

export async function gitFetchAll(cwd: string): Promise<string> {
  return runGitSimple(["fetch", "--all"], cwd);
}

export async function gitPull(
  cwd: string,
  remote: string = "origin",
  branch?: string
): Promise<string> {
  const args = ["pull", remote];
  if (branch) args.push(branch);
  return runGitSimple(args, cwd);
}

export async function gitPush(
  cwd: string,
  remote: string = "origin",
  branch?: string,
  setUpstream: boolean = false
): Promise<string> {
  const args = ["push"];
  if (setUpstream) args.push("-u");
  args.push(remote);
  if (branch) args.push(branch);
  return runGitSimple(args, cwd);
}

export async function gitCommit(
  cwd: string,
  message: string,
  amend: boolean = false
): Promise<string> {
  const args = ["commit"];
  if (amend) args.push("--amend");
  args.push("-m", message);
  return runGitSimple(args, cwd);
}

export async function getLastCommitMessage(cwd: string): Promise<string> {
  return runGitSimple(["log", "-1", "--pretty=format:%B"], cwd);
}

/**
 * Returns the commit message git prepared in .git/MERGE_MSG (e.g. after
 * `git revert --no-commit`, `git cherry-pick --no-commit` or a conflicted
 * merge). Comment lines are stripped because `git commit -m` keeps them.
 * Returns null when the file does not exist.
 *
 * The repo state (REVERT_HEAD etc.) is intentionally not checked: it is not
 * written in every case (e.g. `cherry-pick --no-commit` writes no
 * CHERRY_PICK_HEAD), while `git commit` itself uses MERGE_MSG whenever it
 * exists. Git removes the file on commit, abort and reset.
 */
export async function getPreparedCommitMessage(cwd: string): Promise<string | null> {
  let msgPath = (await runGitSimple(["rev-parse", "--git-path", "MERGE_MSG"], cwd)).trim();
  // --git-path may be relative to cwd (e.g. ".git/MERGE_MSG")
  if (!msgPath.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(msgPath)) {
    msgPath = `${cwd.replace(/[\\/]+$/, "")}/${msgPath}`;
  }
  let raw: string;
  try {
    raw = await readTextFile(msgPath);
  } catch {
    return null;
  }
  const msg = raw
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("#"))
    .join("\n")
    .trim();
  return msg || null;
}

export async function gitStage(cwd: string, files: string[]): Promise<string> {
  return runGitSimple(["add", ...files], cwd);
}

/**
 * Stage every change in the repo (modified, deleted and untracked files) with
 * `git add -A`, without listing paths on the command line. Note that this also
 * marks conflicted files as resolved, so callers must not use it while there
 * are conflicts.
 */
export async function gitStageAll(cwd: string): Promise<string> {
  return runGitSimple(["add", "-A"], cwd);
}

/**
 * Paths (relative to the repo root) of files that currently have conflicts,
 * read from the index with `git ls-files -u`, so it does not depend on a
 * possibly stale status.
 */
export async function getUnmergedPaths(cwd: string): Promise<Set<string>> {
  // -z: NUL-separated records with unquoted paths. Each record is
  // "<mode> <object> <stage>\t<path>"; a conflicted path has one per stage.
  const out = await runGitSimple(["ls-files", "-u", "-z", "--full-name"], cwd);
  const paths = new Set<string>();
  for (const record of out.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab >= 0) paths.add(record.slice(tab + 1));
  }
  return paths;
}

export async function gitUnstage(
  cwd: string,
  files: string[]
): Promise<string> {
  return runGitSimple(["reset", "HEAD", "--", ...files], cwd);
}

export async function gitDiscard(
  cwd: string,
  files: string[]
): Promise<string> {
  return runGitSimple(["checkout", "--", ...files], cwd);
}

export async function gitCheckout(
  cwd: string,
  branch: string
): Promise<string> {
  return runGitSimple(["checkout", branch], cwd);
}

export async function gitCreateBranch(
  cwd: string,
  name: string,
  checkout: boolean = true
): Promise<string> {
  if (checkout) {
    return runGitSimple(["checkout", "-b", name], cwd);
  }
  return runGitSimple(["branch", name], cwd);
}

export async function gitDeleteBranch(
  cwd: string,
  name: string,
  force: boolean = false
): Promise<string> {
  const flag = force ? "-D" : "-d";
  return runGitSimple(["branch", flag, name], cwd);
}

export async function gitMerge(
  cwd: string,
  branch: string
): Promise<string> {
  return runGitSimple(["merge", branch], cwd);
}

export async function gitLog(
  cwd: string,
  count: number = 50,
  format: string = "%H|%an|%ae|%at|%s"
): Promise<string> {
  return runGitSimple(
    ["log", `-${count}`, `--pretty=format:${format}`],
    cwd
  );
}

export async function gitDiff(
  cwd: string,
  file?: string,
  staged: boolean = false
): Promise<string> {
  const args = ["diff"];
  if (staged) args.push("--cached");
  if (file) args.push(file);
  return runGitSimple(args, cwd);
}

export async function gitApplyPatch(
  cwd: string,
  patch: string,
  cached: boolean,
  reverse: boolean
): Promise<void> {
  return invoke<void>("apply_patch", { cwd, patch, cached, reverse });
}

// ============= Filesystem =============

export async function readTextFile(filePath: string): Promise<string> {
  return invoke<string>("read_text_file", { filePath });
}

export async function writeTextFile(filePath: string, content: string): Promise<void> {
  return invoke<void>("write_text_file", { filePath, content });
}

// ============= Git History =============

export async function getHistory(
  cwd: string,
  path: string = "",
  skip: number = 0,
  count: number = 100,
  all: boolean = true,
  grep?: string,
): Promise<CommitInfo[]> {
  return invoke<CommitInfo[]>("get_history", { cwd, path, skip, count, all, grep: grep ?? null });
}

export async function getCommitFiles(
  cwd: string,
  commitId: string
): Promise<CommitFile[]> {
  return invoke<CommitFile[]>("get_commit_files", { cwd, commitId: commitId });
}

export async function getCommitDiff(
  cwd: string,
  commitId: string,
  filePath: string,
  filePath2?: string,
  parentHash?: string,
  contextLines?: number,
  ignoreWhitespace?: boolean,
): Promise<string> {
  return invoke<string>("get_commit_diff", {
    cwd,
    commitId,
    filePath,
    filePath2: filePath2 ?? null,
    parentHash: parentHash ?? null,
    contextLines: contextLines ?? null,
    ignoreWhitespace: ignoreWhitespace ?? null,
  });
}

export async function getDiff(
  cwd: string,
  staged: boolean = false,
  filePath?: string,
  contextLines?: number,
  parent?: string,
  ignoreWhitespace?: boolean,
): Promise<string> {
  return invoke<string>("get_diff", {
    cwd,
    staged,
    filePath: filePath ?? null,
    contextLines: contextLines ?? null,
    parent: parent ?? null,
    ignoreWhitespace: ignoreWhitespace ?? null,
  });
}

export async function getCommitParents(cwd: string, commitId: string): Promise<string[]> {
  return invoke<string[]>("get_commit_parents", { cwd, commitId });
}

/** Returns base64-encoded raw bytes of a file at the given git ref (e.g. "HEAD" or ":0" for index).
 *  Automatically smudges Git LFS pointers so the caller always receives real binary content. */
export async function getGitFileBlob(cwd: string, refSpec: string, filePath: string): Promise<string> {
  return invoke<string>("get_git_file_blob", { cwd, refSpec, filePath });
}

/** Smudge a raw LFS pointer string and return the actual file content as base64.
 *  Used for working-tree files read via readFile() that turn out to be LFS pointers. */
export async function smudgeLfsPointer(cwd: string, pointer: string): Promise<string> {
  return invoke<string>("smudge_lfs_pointer", { cwd, pointer });
}

export async function runDifftool(cwd: string, args: string[]): Promise<void> {
  return invoke<void>("run_difftool", { cwd, args });
}

export async function runMergetool(cwd: string, args: string[]): Promise<void> {
  return invoke<void>("run_mergetool", { cwd, args });
}

// ============= Git Tags =============

export async function getTags(cwd: string): Promise<TagInfo[]> {
  return invoke<TagInfo[]>("get_tags", { cwd });
}

export async function createTag(
  cwd: string,
  name: string,
  target?: string,
  message?: string
): Promise<void> {
  return invoke<void>("create_tag", {
    cwd,
    name,
    target: target ?? null,
    message: message ?? null,
  });
}

export async function deleteTag(cwd: string, name: string): Promise<void> {
  return invoke<void>("delete_tag", { cwd, name });
}

export async function pushTag(
  cwd: string,
  remote: string,
  name: string
): Promise<void> {
  return invoke<void>("push_tag", { cwd, remote, name });
}

// ============= Git Worktrees =============

export async function getWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  return invoke<WorktreeInfo[]>("get_worktrees", { cwd });
}

export async function addWorktree(
  cwd: string,
  path: string,
  branch: string,
  isNewBranch: boolean
): Promise<void> {
  return invoke<void>("add_worktree", {
    cwd,
    path,
    branch,
    isNewBranch,
  });
}

export async function removeWorktree(cwd: string, path: string): Promise<void> {
  return invoke<void>("remove_worktree", { cwd, path });
}

// ============= Filesystem =============

export async function listDirEntries(dirPath: string): Promise<DirEntry[]> {
  return invoke<DirEntry[]>("list_dir_entries", { dirPath });
}

export async function openInFileManager(path: string): Promise<void> {
  return invoke<void>("open_in_file_manager", { path });
}

export async function openInTerminal(path: string): Promise<void> {
  return invoke<void>("open_in_terminal", { path });
}

// ============= Plugins =============

export async function getPluginDir(): Promise<string> {
  return invoke<string>("get_plugin_dir");
}

export async function loadPlugins(pluginDir: string): Promise<PluginInfo[]> {
  return invoke<PluginInfo[]>("load_plugins", { pluginDir });
}

export async function runPlugin(
  command: string,
  args: PluginArgument[],
  executionType: string,
  repoPath: string
): Promise<string> {
  return invoke<string>("run_plugin", {
    command,
    arguments: args,
    executionType,
    repoPath,
  });
}

export async function removePluginDir(pluginDir: string): Promise<void> {
  return invoke<void>("remove_plugin_dir", { pluginDir });
}

export async function installPlugin(
  pluginsDir: string,
  gitUrl: string
): Promise<string> {
  return invoke<string>("run_git_simple", {
    args: ["clone", gitUrl],
    cwd: pluginsDir,
  });
}

export async function updatePlugin(pluginDir: string): Promise<string> {
  return invoke<string>("run_git_simple", { args: ["pull"], cwd: pluginDir });
}

// ============= Merge Info =============

export interface MergeInfo {
  ours: string;
  theirs: string;
  base: string;
}

export async function getConflictDiff(
  cwd: string,
  filename: string,
  mode: "unified" | "ours" | "theirs",
  contextLines: number = 3,
  ignoreWhitespace: boolean = false,
): Promise<string> {
  if (mode === "unified") {
    return getDiff(cwd, false, filename, contextLines, undefined, ignoreWhitespace);
  }
  const baseResult = await runGit(["merge-base", "HEAD", "MERGE_HEAD"], cwd);
  if (baseResult.exit_code !== 0) throw new Error("Not in a merge conflict state");
  const base = baseResult.stdout.trim();
  const ref = mode === "ours" ? "HEAD" : "MERGE_HEAD";
  const args = ["diff", `-U${contextLines}`];
  if (ignoreWhitespace) args.push("-w");
  args.push(base, ref, "--", filename);
  return runGitSimple(args, cwd);
}

export async function resolveConflictUsing(
  cwd: string,
  side: "ours" | "theirs",
  files: string[]
): Promise<void> {
  await runGitSimple(["checkout", `--${side}`, "--", ...files], cwd);
  await runGitSimple(["add", "--", ...files], cwd);
}

export async function getMergeInfo(cwd: string): Promise<MergeInfo | null> {
  try {
    const ours = (await runGitSimple(["rev-parse", "--abbrev-ref", "HEAD"], cwd)).trim();

    const mergeHeadResult = await runGit(["rev-parse", "MERGE_HEAD"], cwd);
    if (mergeHeadResult.exit_code !== 0) return null;
    const mergeHead = mergeHeadResult.stdout.trim();

    const theirsNameResult = await runGit(["name-rev", "--name-only", "--no-undefined", mergeHead], cwd);
    let theirs = theirsNameResult.exit_code === 0
      ? theirsNameResult.stdout.trim().replace(/[~^]\d*$/, "")
      : mergeHead.slice(0, 8);
    theirs = theirs.replace(/^remotes\//, "");

    const baseResult = await runGit(["merge-base", "HEAD", "MERGE_HEAD"], cwd);
    let base = "";
    if (baseResult.exit_code === 0) {
      const baseHash = baseResult.stdout.trim();
      const baseNameResult = await runGit(["name-rev", "--name-only", "--no-undefined", baseHash], cwd);
      base = baseNameResult.exit_code === 0
        ? baseNameResult.stdout.trim().replace(/[~^]\d*$/, "").replace(/^remotes\//, "")
        : (await runGit(["rev-parse", "--short", baseHash], cwd)).stdout.trim();
    }

    return { ours, theirs, base };
  } catch {
    return null;
  }
}

// ============= Branch Diff =============

const SEP = "\x1f";

export async function getBranchDiffCommits(
  cwd: string,
  base: string,
  compare: string
): Promise<BranchDiffCommit[]> {
  const out = await runGitSimple(
    ["log", `${base}..${compare}`, `--format=%H${SEP}%h${SEP}%an${SEP}%ai${SEP}%s`],
    cwd
  );
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(SEP);
      const [hash, short_hash, author, date] = parts;
      const subject = parts.slice(4).join(SEP);
      return { hash, short_hash, author, date, subject };
    });
}

export async function getBranchDiffFiles(
  cwd: string,
  base: string,
  compare: string,
  commitHash?: string
): Promise<BranchDiffFile[]> {
  const args = commitHash
    ? ["diff", "--numstat", `${commitHash}^!`]
    : ["diff", "--numstat", `${base}...${compare}`];
  const out = await runGitSimple(args, cwd);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [added, deleted, filename] = line.split("\t");
      return {
        filename,
        added: added === "-" ? 0 : parseInt(added, 10),
        deleted: deleted === "-" ? 0 : parseInt(deleted, 10),
      };
    });
}

export async function getBranchFileDiff(
  cwd: string,
  base: string,
  compare: string,
  filePath: string,
  commitHash?: string,
  contextLines: number = 3
): Promise<string> {
  const args = commitHash
    ? ["diff", `-U${contextLines}`, `${commitHash}^!`, "--", filePath]
    : ["diff", `-U${contextLines}`, `${base}...${compare}`, "--", filePath];
  return runGitSimple(args, cwd);
}

// ============= App commands =============

export async function getExecutableDir(): Promise<string> {
  return invoke<string>("get_executable_dir");
}

export async function getConfigDir(): Promise<string> {
  return invoke<string>("get_config_dir");
}
