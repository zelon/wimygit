import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { CreateBranchModal } from "../shared/CreateBranchModal";
import { CreateTagModal } from "../shared/CreateTagModal";
import {
  getHistory,
  getCommitFiles,
  getCommitParents,
  getRepoState,
  getCommitMessageDraft,
  getLocalOnlyBranches,
  getStaleBranches,
  getRemotes,
  runGit,
  type HeadState,
  type CommitInfo,
  type CommitFile,
  type SelectedDiffInfo,
} from "../../lib";
import { invoke } from "@tauri-apps/api/core";
import { confirm as tauriConfirm, message as tauriMessage } from "@tauri-apps/plugin-dialog";
import { GraphSvg, ROW_H } from "./GitGraph";
import { computeGraphLayout, computeLinearLayout } from "./git-graph-layout";

interface HistoryTabProps {
  repoPath: string;
  filePath?: string | null;
  refreshKey: number;
  silentRefreshKey?: number;
  /** HEAD of the repo, loaded by App; null until loaded. */
  headState: HeadState | null;
  onRefresh: () => void;
  onFileSelect?: (info: SelectedDiffInfo) => void;
  onClearPath?: () => void;
  onShowInWorkspace?: () => void;
  onShowInWorkspaceFile?: (absolutePath: string) => void;
  onShowInHistoryFile?: (absolutePath: string) => void;
  onOpenCompare?: (base: string, compare: string) => void;
  /** Switches to the Pending Changes tab. */
  onShowPending?: () => void;
}

// ─── helpers ──────────────────────────────────────────────────────────────────

function parseRefNames(refNames: string) {
  if (!refNames) return [];
  return refNames
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      if (r.startsWith("HEAD ->")) return { label: r.replace("HEAD -> ", ""), kind: "head" as const };
      // A bare "HEAD" (without "-> branch") in %D means HEAD is detached.
      if (r === "HEAD") return { label: "detached HEAD", kind: "detached" as const };
      if (r.startsWith("tag: ")) return { label: r.replace("tag: ", ""), kind: "tag" as const };
      if (r.includes("/")) return { label: r, kind: "remote" as const };
      return { label: r, kind: "branch" as const };
    });
}

function BranchIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" className="shrink-0">
      <path d="M11.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zm-2.25.75a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25zM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zM3.5 3.25a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0z" />
    </svg>
  );
}

function CommitIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" className="shrink-0">
      <path d="M11.93 8.5a4.002 4.002 0 0 1-7.86 0H.75a.75.75 0 0 1 0-1.5h3.32a4.002 4.002 0 0 1 7.86 0h3.32a.75.75 0 0 1 0 1.5Zm-1.43-.75a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z" />
    </svg>
  );
}

const REF_BADGE: Record<string, string> = {
  head: "bg-green-600 text-white",
  detached: "bg-orange-500 text-orange-950",
  rebasing: "bg-violet-500 text-white",
  branch: "bg-blue-500 text-white",
  remote: "bg-gray-500 text-white",
  tag: "bg-yellow-500 text-white",
};

function formatDate(ts: number) {
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function formatRelativeTime(ts: number): string | null {
  const diffMs = Date.now() - ts * 1000;
  if (diffMs < 0 || diffMs >= 8 * 60 * 60 * 1000) return null;
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return "(just now)";
  if (diffMin < 60) return `(${diffMin} minute${diffMin === 1 ? "" : "s"} ago)`;
  const diffHr = Math.floor(diffMin / 60);
  return `(${diffHr} hour${diffHr === 1 ? "" : "s"} ago)`;
}

const FILE_STATUS_ICON: Record<string, { icon: string; cls: string }> = {
  M: { icon: "M", cls: "text-yellow-600 dark:text-yellow-400" },
  A: { icon: "+", cls: "text-green-600 dark:text-green-400" },
  D: { icon: "−", cls: "text-red-600 dark:text-red-400" },
  R: { icon: "→", cls: "text-blue-600 dark:text-blue-400" },
  C: { icon: "C", cls: "text-purple-600 dark:text-purple-400" },
  T: { icon: "T", cls: "text-gray-600 dark:text-gray-400" },
};

// ─── context menu ─────────────────────────────────────────────────────────────

interface ContextMenuProps {
  x: number; y: number;
  commit: CommitInfo;
  repoPath: string;
  localOnlyBranches: Set<string>;
  staleBranches: Set<string>;
  selectedForCompare: string[];
  onClose: () => void;
  onRefresh: () => void;
  onOpenCreateBranch: (commitHash: string) => void;
  onOpenCreateTag: (commitHash: string) => void;
  onOpenCompare?: (base: string, compare: string) => void;
  onShowPending?: () => void;
}

interface MenuItem {
  label: string;
  action?: () => void;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  submenu?: MenuItem[];
  /** When set, a branch badge with this name is shown after the label. */
  branch?: { name: string; current: boolean };
  /** When set, a commit badge with this (short) id is shown after the label. */
  commit?: string;
}

function ContextMenu({ x, y, commit, repoPath, localOnlyBranches, staleBranches, selectedForCompare, onClose, onRefresh, onOpenCreateBranch, onOpenCreateTag, onOpenCompare, onShowPending }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [openSubmenu, setOpenSubmenu] = useState<number | null>(null);

  // Local branches pointing at this commit. Queried from refs/heads because
  // %D cannot tell a local "feature/x" from a remote-tracking "origin/x".
  const [localBranches, setLocalBranches] = useState<string[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    runGit(["for-each-ref", "--points-at", commit.hash, "--format=%(refname:short)", "refs/heads"], repoPath)
      .then((r) => {
        if (cancelled) return;
        setLocalBranches(r.exit_code === 0 ? r.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : []);
      })
      .catch(() => { if (!cancelled) setLocalBranches([]); });
    return () => { cancelled = true; };
  }, [commit.hash, repoPath]);
  const currentBranch = parseRefNames(commit.ref_names).find((r) => r.kind === "head")?.label;

  useEffect(() => {
    const h = (e: MouseEvent) => { if (e.button !== 0) return; if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [onClose]);

  const run = async (args: string[]) => {
    onClose();
    try { await invoke("run_git_simple", { args, cwd: repoPath }); onRefresh(); }
    catch (e) { alert(String(e)); }
  };

  // Applies the inverse changes of the commit to the working tree without
  // committing (git revert --no-commit), then switches to the Pending tab so
  // the user can review the result and commit it with the prepared message.
  // The repo stays in the "reverting" state until that commit; RepoStateBanner
  // offers Abort meanwhile.
  const revert = async () => {
    onClose();
    let parents: string[];
    try { parents = await getCommitParents(repoPath, commit.hash); }
    catch { parents = commit.parents ?? []; }
    const isMerge = parents.length > 1;

    const subject = commit.message.split("\n")[0];
    const lines = [
      `Revert ${commit.short_hash}?`,
      "",
      `  ${commit.short_hash} ${subject}`,
      "",
      "The inverse changes will be applied to the working tree. Review them in the Pending tab and commit.",
    ];
    if (isMerge) {
      lines.push("", "This is a merge commit. It will be reverted relative to its first parent (-m 1).");
    }
    // Use the dialog plugin's confirm and await it: the plugin replaces
    // window.confirm with an async function, so a plain `confirm()` returns
    // a (truthy) Promise and never blocks.
    const ok = await tauriConfirm(lines.join("\n"), { title: "Revert", kind: "warning" });
    if (!ok) return;

    // Shown only after the user confirmed, so cancelling shows no extra popup.
    if (getCommitMessageDraft(repoPath).trim()) {
      await tauriMessage(
        "The commit message box in the Pending tab already has text.\nThe revert commit message will be appended after the existing message.",
        { title: "Revert", kind: "info" },
      );
    }

    const args = ["revert", "--no-commit"];
    if (isMerge) args.push("-m", "1");
    args.push(commit.hash);

    // Whether the inverse changes were applied to the working tree (fully or
    // with conflicts), i.e. there is something to review in the Pending tab.
    let prepared = false;
    try {
      const result = await invoke<{ stdout: string; stderr: string; exit_code: number }>(
        "run_git", { args, cwd: repoPath });
      prepared = result.exit_code === 0;
      if (result.exit_code !== 0) {
        // git output may be localized, so detect conflicts via repo state
        // (REVERT_HEAD) instead of parsing messages.
        let conflicted = false;
        try { conflicted = (await getRepoState(repoPath)).state === "reverting"; }
        catch { /* fall through to generic error */ }
        if (conflicted) {
          prepared = true;
          await tauriMessage(
            `Revert of ${commit.short_hash} stopped due to conflicts.\n\nResolve the conflicts in the Pending tab and commit, or use Abort in the banner.`,
            { title: "Revert", kind: "warning" });
        } else {
          await tauriMessage(`Revert failed:\n${result.stderr.trim() || result.stdout.trim()}`,
            { title: "Revert", kind: "error" });
        }
      }
    } catch (e) {
      await tauriMessage(String(e), { title: "Revert", kind: "error" });
    }
    onRefresh();
    if (prepared) onShowPending?.();
  };

  const localOnlyRefsOnCommit = parseRefNames(commit.ref_names)
    .filter(r => (r.kind === "branch" || r.kind === "head") && localOnlyBranches.has(r.label))
    .map(r => r.label);

  const staleRefsOnCommit = parseRefNames(commit.ref_names)
    .filter(r => r.kind === "remote" && staleBranches.has(r.label))
    .map(r => r.label);

  // Switch is only meaningful for a single commit; with 2 rows selected the
  // target is ambiguous, so the whole menu is disabled.
  const multiSelected = selectedForCompare.length >= 2;
  const switchSubmenu: MenuItem[] = [
    ...(localBranches ?? []).map((branch): MenuItem => {
      const isCurrent = branch === currentBranch;
      return {
        label: "Switch",
        branch: { name: branch, current: isCurrent },
        disabled: multiSelected || isCurrent,
        title: isCurrent ? `Already on ${branch}` : `git switch ${branch}`,
        action: () => run(["switch", branch]),
      };
    }),
    {
      label: "Switch --detach",
      commit: commit.short_hash,
      disabled: multiSelected,
      title: `git switch --detach ${commit.short_hash}\nHEAD will point to this commit, not to a branch.`,
      action: () => run(["switch", "--detach", commit.hash]),
    },
  ];

  const items: MenuItem[] = [
    ...(selectedForCompare.length === 2 && onOpenCompare ? [
      {
        label: "⇄ Compare commits",
        action: () => { onClose(); onOpenCompare(selectedForCompare[0], selectedForCompare[1]); },
      },
      { label: "──", action: () => { } },
    ] : []),
    {
      label: "Switch(Checkout)",
      disabled: multiSelected,
      title: multiSelected ? "Select a single commit to switch" : undefined,
      submenu: switchSubmenu,
    },
    {
      label: "Create Branch here…", action: () => {
        onClose();
        onOpenCreateBranch(commit.hash);
      }
    },
    {
      label: "Create Tag here…", action: () => {
        onClose();
        onOpenCreateTag(commit.hash);
      }
    },
    {
      label: "Cherry-pick", action: async () => {
        onClose();
        try { await invoke("run_git", { args: ["cherry-pick", commit.hash], cwd: repoPath }); }
        catch { /* run_git only fails if git is not found; conflicts are non-throwing */ }
        onRefresh();
      }
    },
    { label: "Revert…", action: () => revert() },
    { label: "──", action: () => { } },
    { label: "Reset Soft", action: async () => { if (await tauriConfirm(`Reset soft to ${commit.short_hash}?`)) run(["reset", "--soft", commit.hash]); } },
    { label: "Reset Mixed", action: async () => { if (await tauriConfirm(`Reset mixed to ${commit.short_hash}?`)) run(["reset", "--mixed", commit.hash]); } },
    { label: "Reset Hard", danger: true, action: async () => { if (await tauriConfirm(`Reset HARD to ${commit.short_hash}?`)) run(["reset", "--hard", commit.hash]); } },
    { label: "──", action: () => { } },
    { label: "Copy Commit ID", action: () => { onClose(); navigator.clipboard.writeText(commit.hash).catch(() => { }); } },
    { label: "Copy Short ID", action: () => { onClose(); navigator.clipboard.writeText(commit.short_hash).catch(() => { }); } },
    ...(localOnlyRefsOnCommit.length > 0 ? [
      { label: "──", action: () => { } },
      ...localOnlyRefsOnCommit.map(branch => ({
        label: `Push "${branch}" to remote…`,
        action: async () => {
          onClose();
          let remotes: { name: string }[];
          try { remotes = await getRemotes(repoPath); }
          catch { alert("Failed to get remotes."); return; }
          if (remotes.length === 0) { alert("No remotes configured."); return; }

          let remote: string;
          if (remotes.length === 1) {
            remote = remotes[0].name;
          } else {
            const names = remotes.map(r => r.name).join(", ");
            const input = prompt(`Push to which remote? (${names})`, remotes[0].name);
            if (!input?.trim()) return;
            remote = input.trim();
          }

          try {
            await invoke("run_git_simple", { args: ["push", "-u", remote, branch], cwd: repoPath });
            onRefresh();
          } catch (e) { alert(String(e)); }
        },
      })),
    ] : []),
    ...(staleRefsOnCommit.length > 0 ? [
      { label: "──", action: () => { } },
      ...staleRefsOnCommit.map(branch => ({
        label: `Delete remote tracking ref "${branch}"`,
        danger: true,
        action: async () => {
          onClose();
          try {
            await invoke("run_git_simple", { args: ["branch", "-dr", branch], cwd: repoPath });
            onRefresh();
          } catch (e) { alert(String(e)); }
        },
      })),
    ] : []),
    ...(onOpenCompare ? (() => {
      const localBranchRefs = parseRefNames(commit.ref_names)
        .filter(r => r.kind === "branch" || r.kind === "head");
      if (localBranchRefs.length === 0) return [];
      return [
        { label: "──", action: () => { } },
        ...localBranchRefs.map(ref => ({
          label: `⇄ Compare '${ref.label}' with…`,
          action: () => { onClose(); onOpenCompare("", ref.label); },
        })),
      ];
    })() : []),
  ];

  return (
    <div ref={ref} style={{ position: "fixed", top: y, left: x, zIndex: 9999 }}
      className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded shadow-lg py-1 min-w-[200px] text-sm">
      {items.map((item, i) => {
        if (item.label === "──") {
          return <div key={i} className="border-t border-gray-200 dark:border-gray-700 my-1" />;
        }
        if (item.submenu) {
          const open = openSubmenu === i && !item.disabled;
          return (
            <div key={i} className="relative"
              onMouseEnter={() => setOpenSubmenu(i)}
              onMouseLeave={() => setOpenSubmenu(null)}>
              <MenuButton item={item} active={open}
                // Clicking a submenu parent only opens it, like native context
                // menus; it must not toggle the submenu hover already opened.
                onClick={() => { if (!item.disabled) setOpenSubmenu(i); }}
                trailing="▸" />
              {open && (
                <div className="absolute left-full top-0 -mt-1 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded shadow-lg py-1 min-w-[220px]">
                  {item.submenu.map((sub, j) => (
                    <MenuButton key={j} item={sub} onClick={() => { if (!sub.disabled) sub.action?.(); }} />
                  ))}
                </div>
              )}
            </div>
          );
        }
        return <MenuButton key={i} item={item} onClick={() => { if (!item.disabled) item.action?.(); }} />;
      })}
    </div>
  );
}

function MenuButton({ item, onClick, active, trailing }: { item: MenuItem; onClick: () => void; active?: boolean; trailing?: string }) {
  const color = item.disabled
    ? "text-gray-400 dark:text-gray-500 cursor-default"
    : item.danger
    ? "text-red-600 dark:text-red-400 hover:bg-gray-100 dark:hover:bg-gray-700"
    : "hover:bg-gray-100 dark:hover:bg-gray-700";
  return (
    <button onClick={onClick} title={item.title} aria-disabled={item.disabled || undefined}
      className={`w-full flex items-center justify-between gap-4 text-left px-4 py-1.5 whitespace-nowrap ${color} ${active ? "bg-gray-100 dark:bg-gray-700" : ""}`}>
      <span className="inline-flex items-center gap-1.5">
        {item.label}
        {item.branch && (
          // Same colors as the History row badges; dimmed when the item is disabled.
          <span className={`inline-flex items-center gap-0.5 rounded text-[11px] px-1 leading-4 ${item.branch.current ? REF_BADGE.head : REF_BADGE.branch} ${item.disabled ? "opacity-50" : ""}`}>
            <BranchIcon size={10} />
            {item.branch.name}
          </span>
        )}
        {item.commit && (
          <span className={`inline-flex items-center gap-0.5 rounded text-[11px] px-1 leading-4 font-mono bg-gray-500 text-white ${item.disabled ? "opacity-50" : ""}`}>
            <CommitIcon size={10} />
            {item.commit}
          </span>
        )}
      </span>
      {trailing && <span className="text-xs">{trailing}</span>}
    </button>
  );
}

// ─── file context menu ────────────────────────────────────────────────────────

interface FileContextMenuProps {
  x: number;
  y: number;
  absolutePath: string;
  onClose: () => void;
  onShowInWorkspace: (absolutePath: string) => void;
  onShowInHistory: (absolutePath: string) => void;
}

function FileContextMenu({ x, y, absolutePath, onClose, onShowInWorkspace, onShowInHistory }: FileContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const h = (e: MouseEvent) => { if (e.button !== 0) return; if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [onClose]);

  return (
    <div ref={ref} style={{ position: "fixed", top: y, left: x, zIndex: 9999 }}
      className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded shadow-lg py-1 min-w-[180px] text-sm">
      <button onClick={() => { onClose(); onShowInWorkspace(absolutePath); }}
        className="w-full text-left px-4 py-1.5 hover:bg-gray-100 dark:hover:bg-gray-700">
        Show in Workspace
      </button>
      <button onClick={() => { onClose(); onShowInHistory(absolutePath); }}
        className="w-full text-left px-4 py-1.5 hover:bg-gray-100 dark:hover:bg-gray-700">
        Show in History
      </button>
    </div>
  );
}

// ─── main component ───────────────────────────────────────────────────────────

const PAGE_SIZE = 100;

export function HistoryTab({ repoPath, filePath, refreshKey, silentRefreshKey, headState, onRefresh, onFileSelect, onClearPath, onShowInWorkspace, onShowInWorkspaceFile, onShowInHistoryFile, onOpenCompare, onShowPending }: HistoryTabProps) {
  const [commits, setCommits] = useState<CommitInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  const [selectedCommit, setSelectedCommit] = useState<CommitInfo | null>(null);
  const [commitFiles, setCommitFiles] = useState<CommitFile[]>([]);
  const [parents, setParents] = useState<string[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<CommitFile | null>(null);

  const [selectedForCompare, setSelectedForCompare] = useState<string[]>([]);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; commit: CommitInfo } | null>(null);
  const [createBranchModal, setCreateBranchModal] = useState<{ commitHash: string; hasRemotes: boolean } | null>(null);
  const [createTagModal, setCreateTagModal] = useState<string | null>(null); // commit hash
  const [fileCtxMenu, setFileCtxMenu] = useState<{ x: number; y: number; absolutePath: string } | null>(null);
  const [allBranches, setAllBranches] = useState(true);
  const [staleBranches, setStaleBranches] = useState<Set<string>>(new Set());
  const [localOnlyBranches, setLocalOnlyBranches] = useState<Set<string>>(new Set());

  // ── load history ──────────────────────────────────────────────────────────

  const loadHistoryGenRef = useRef(0);

  const loadHistory = useCallback(async (skip = 0) => {
    if (!repoPath) return;
    const gen = ++loadHistoryGenRef.current;
    if (skip === 0) setLoading(true); else setLoadingMore(true);
    try {
      const result = await getHistory(repoPath, filePath ?? "", skip, PAGE_SIZE, allBranches, searchQuery || undefined);
      if (gen !== loadHistoryGenRef.current) return;
      setCommits((prev) => skip === 0 ? result : [...prev, ...result]);
      setHasMore(result.length === PAGE_SIZE);
      setError(null);
    } catch (e) {
      if (gen === loadHistoryGenRef.current) setError(String(e));
    } finally {
      if (gen === loadHistoryGenRef.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [repoPath, filePath, allBranches, searchQuery]);

  useEffect(() => {
    setSelectedCommit(null);
    setCommitFiles([]);
    setSelectedFile(null);
    setParents([]);
    setSelectedForCompare([]);
    loadHistory(0);
    // gen is bumped on cleanup to invalidate any in-flight fetch from this
    // effect run; always read live, not a snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => { loadHistoryGenRef.current++; };
  }, [repoPath, refreshKey, loadHistory]);

  const silentHistoryGenRef = useRef(0);

  useEffect(() => {
    if (!silentRefreshKey || !repoPath) return;
    const gen = ++silentHistoryGenRef.current;
    (async () => {
      try {
        const result = await getHistory(repoPath, filePath ?? "", 0, PAGE_SIZE, allBranches, searchQuery || undefined);
        if (gen !== silentHistoryGenRef.current) return;
        setCommits(result);
        setHasMore(result.length === PAGE_SIZE);
      } catch {
        // silent refresh errors are ignored
      }
    })();
  }, [repoPath, silentRefreshKey, filePath, allBranches, searchQuery]);

  useEffect(() => {
    if (!repoPath) return;
    let cancelled = false;
    getStaleBranches(repoPath)
      .then((branches) => { if (!cancelled) setStaleBranches(new Set(branches)); })
      .catch(() => { if (!cancelled) setStaleBranches(new Set()); });
    getLocalOnlyBranches(repoPath)
      .then((branches) => { if (!cancelled) setLocalOnlyBranches(new Set(branches)); })
      .catch(() => { if (!cancelled) setLocalOnlyBranches(new Set()); });
    return () => { cancelled = true; };
  }, [repoPath, refreshKey]);

  // ── select commit → load files + parents ─────────────────────────────────

  // Ignores a slower load of a previously selected commit, now that a quick
  // right-click can change the selection right after a click.
  const selectGenRef = useRef(0);

  const handleSelectCommit = useCallback(async (commit: CommitInfo) => {
    const gen = ++selectGenRef.current;
    setSelectedCommit(commit);
    setSelectedFile(null);
    setCommitFiles([]);
    setSelectedForCompare([commit.hash]);
    setFilesLoading(true);
    try {
      const [files, parentHashes] = await Promise.all([
        getCommitFiles(repoPath, commit.hash),
        getCommitParents(repoPath, commit.hash),
      ]);
      if (gen !== selectGenRef.current) return;
      setCommitFiles(files);
      setParents(parentHashes);

      // Path is filtered to a single file → auto-select that file within the
      // commit so Quick Diff updates immediately, without an extra click.
      const relPath = filePath
        ? filePath.replace(/\\/g, "/").replace(repoPath.replace(/\\/g, "/"), "").replace(/^\//, "")
        : "";
      if (relPath) {
        const matched = files.find((f) => f.filename === relPath || f.filename2 === relPath);
        if (matched) {
          setSelectedFile(matched);
          onFileSelect?.({
            commitId: commit.hash,
            commit,
            file: matched,
            parents: parentHashes,
          });
        }
      }
    } finally {
      if (gen === selectGenRef.current) setFilesLoading(false);
    }
  }, [repoPath, filePath, onFileSelect]);

  // ── Ctrl+click commit → toggle compare selection ──────────────────────────

  const handleCtrlClickCommit = useCallback((hash: string) => {
    setSelectedForCompare((prev) => {
      if (prev.includes(hash)) return prev.filter((h) => h !== hash);
      if (prev.length < 2) return [...prev, hash];
      return [prev[1], hash]; // FIFO: replace oldest
    });
  }, []);

  // ── select file → notify parent for Quick Diff ────────────────────────────

  const handleSelectFile = useCallback((file: CommitFile) => {
    if (!selectedCommit) return;
    setSelectedFile(file);
    onFileSelect?.({
      commitId: selectedCommit.hash,
      commit: selectedCommit,
      file,
      parents,
    });
  }, [selectedCommit, parents, onFileSelect]);

  // ── graph layout ──────────────────────────────────────────────────────────

  const isPathFiltered = !!filePath && (
    filePath.replace(/\\/g, "/").replace(repoPath.replace(/\\/g, "/"), "") || "/"
  ) !== "/";

  const graphRows = useMemo(
    () => (isPathFiltered || !!searchQuery) ? computeLinearLayout(commits.length) : computeGraphLayout(commits),
    [commits, isPathFiltered, searchQuery]
  );

  // ── render ────────────────────────────────────────────────────────────────

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-gray-500">Loading history...</div>;
  }
  if (error) {
    return <div className="p-4 text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20">{error}</div>;
  }

  const displayPath = filePath
    ? filePath.replace(/\\/g, "/").replace(repoPath.replace(/\\/g, "/"), "") || "/"
    : "/";

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* ── Path indicator + options ── */}
      <div className="flex items-center gap-2 px-3 py-1.5 text-xs border-b border-gray-200 dark:border-gray-700 shrink-0">
        <span className="text-gray-500 dark:text-gray-400">Path:</span>
        <span className="font-mono text-gray-700 dark:text-gray-300 truncate">{displayPath}</span>
        {displayPath !== "/" && (
          <>
            {onShowInWorkspace && (
              <button
                onClick={onShowInWorkspace}
                className="ml-6 shrink-0 px-2 py-0.5 rounded border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 active:bg-gray-200 dark:active:bg-gray-600 transition-colors"
              >
                Show in Workspace
              </button>
            )}
            {onClearPath && (
              <button
                onClick={onClearPath}
                className="ml-1 shrink-0 px-2 py-0.5 rounded border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 active:bg-gray-200 dark:active:bg-gray-600 transition-colors"
              >
                Clear Path
              </button>
            )}
          </>
        )}
        <label className="ml-auto flex items-center gap-1 cursor-pointer shrink-0 select-none text-gray-600 dark:text-gray-400">
          <input type="checkbox" checked={allBranches} onChange={(e) => setAllBranches(e.target.checked)} className="cursor-pointer" />
          All Branches
        </label>
      </div>
      {/* ── Search bar ── */}
      <div className="flex items-center gap-2 px-3 py-1 border-b border-gray-200 dark:border-gray-700 shrink-0">
        <button
          onClick={() => setSearchQuery(searchInput)}
          className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 shrink-0"
          title="Search"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <path d="M10.68 11.74a6 6 0 0 1-7.922-8.982 6 6 0 0 1 8.982 7.922l3.04 3.04a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215ZM11.5 7a4.499 4.499 0 1 0-8.997 0A4.499 4.499 0 0 0 11.5 7Z" />
          </svg>
        </button>
        <input
          ref={searchRef}
          type="text"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") setSearchQuery(searchInput);
            if (e.key === "Escape") { setSearchInput(""); setSearchQuery(""); }
          }}
          placeholder="Search commits..."
          className="flex-1 min-w-0 bg-transparent text-xs text-gray-700 dark:text-gray-300 placeholder-gray-400 outline-none"
        />
        {searchQuery && (
          loading ? (
            <span className="text-xs text-gray-400 shrink-0">...</span>
          ) : (
            <span className="text-xs text-gray-400 shrink-0">{commits.length}{hasMore ? "+" : ""} results</span>
          )
        )}
        {searchInput && (
          <button
            onClick={() => { setSearchInput(""); setSearchQuery(""); }}
            className="shrink-0 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
            title="Clear search"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
              <path d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z" />
            </svg>
          </button>
        )}
      </div>
      {/* ── Top: commit list ── */}
      <div className="flex-[3] overflow-y-auto border-b border-gray-200 dark:border-gray-700">
        {commits.map((commit, idx) => {
          const refs = parseRefNames(commit.ref_names);
          const isSelected = selectedCommit?.hash === commit.hash;
          const compareOrder = selectedForCompare.indexOf(commit.hash);
          const isSelectedForCompare = compareOrder >= 0;
          const relative = formatRelativeTime(commit.timestamp);
          const graphRow = graphRows[idx];
          return (
            <div
              key={commit.hash}
              onClick={(e) => {
                if (e.ctrlKey) { handleCtrlClickCommit(commit.hash); }
                else { handleSelectCommit(commit); }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                // Like Windows lists: right-clicking moves the selection to
                // the row, so the menu's target is the row shown as selected.
                // Right-clicking inside a multi-selection keeps it, so the
                // menu can act on all selected rows (e.g. Compare).
                const inMultiSelection = selectedForCompare.length >= 2 && isSelectedForCompare;
                if (!inMultiSelection && !isSelected) handleSelectCommit(commit);
                setContextMenu({ x: e.clientX, y: e.clientY, commit });
              }}
              className={`flex items-center gap-2 px-2 cursor-pointer border-b border-gray-100 dark:border-gray-800 select-none ${
                isSelectedForCompare
                  ? "ring-2 ring-inset ring-blue-400 dark:ring-blue-500 " + (isSelected ? "bg-blue-50 dark:bg-blue-900/30" : "bg-blue-50/40 dark:bg-blue-900/10")
                  : isSelected
                  ? "bg-blue-50 dark:bg-blue-900/30"
                  : "hover:bg-gray-50 dark:hover:bg-gray-800"
              }`}
              style={{ height: ROW_H }}
            >
              {/* Graph (SVG) */}
              {graphRow && <GraphSvg row={graphRow} />}
              {/* Message (with inline refs) */}
              <div className="flex-1 min-w-0 flex items-center gap-1">
                {isSelectedForCompare && selectedForCompare.length === 2 && (
                  <span className="shrink-0 w-4 h-4 flex items-center justify-center rounded-full bg-blue-500 text-white text-[10px] font-bold leading-none">
                    {compareOrder + 1}
                  </span>
                )}
                {refs.map((r, i) => {
                  if (r.kind === "detached") {
                    // HEAD is also detached during a rebase; show the rebase instead.
                    const rebasing = headState?.kind === "rebasing";
                    return (
                      <span
                        key={i}
                        title={rebasing
                          ? (headState.detail ?? "Rebase in progress")
                          : "HEAD points to this commit, not to a branch"}
                        className={`inline-flex items-center shrink-0 rounded text-[13px] px-[5px] leading-5 font-medium ${rebasing ? REF_BADGE.rebasing : REF_BADGE.detached}`}
                      >
                        {rebasing ? "rebasing" : r.label}
                      </span>
                    );
                  }
                  const isStale = r.kind === "remote" && staleBranches.has(r.label);
                  const isLocalOnly = (r.kind === "branch" || r.kind === "head") && localOnlyBranches.has(r.label);
                  const isCurrent = r.kind === "head";

                  const outerCls = isStale
                    ? "border border-red-950"
                    : isLocalOnly
                    ? "border border-orange-950"
                    : "";

                  const nameBg = isStale
                    ? "bg-red-800 text-white"
                    : isCurrent
                    ? "bg-green-700 text-white"
                    : isLocalOnly
                    ? "bg-orange-700 text-white"
                    : REF_BADGE[r.kind];

                  return (
                    <span key={i} className={`inline-flex items-center shrink-0 leading-4 overflow-hidden rounded ${outerCls}`}>
                      <span className={`${isCurrent ? "text-[13px] px-[5px] leading-5" : "text-[10px] px-1 leading-4"} inline-flex items-center gap-0.5 ${nameBg}`}>
                        {(r.kind === "head" || r.kind === "branch" || r.kind === "remote") && (
                          <BranchIcon size={isCurrent ? 13 : 10} />
                        )}
                        {r.kind === "tag" && (
                          <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor" className="shrink-0">
                            <path d="M1 7.775V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.026 5.026a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.752 1.752 0 0 1 1 7.775zM6 5a1 1 0 1 0 0 2 1 1 0 0 0 0-2z" />
                          </svg>
                        )}
                        {r.label}
                      </span>
                      {isCurrent && (
                        <span className="text-[13px] px-[5px] leading-5 bg-green-600 text-white">HEAD</span>
                      )}
                      {isLocalOnly && (
                        <span className="text-[10px] px-1 leading-4 bg-orange-500 text-white">local only</span>
                      )}
                      {isStale && (
                        <span className="text-[10px] px-1 leading-4 bg-red-600 text-white">deleted on remote</span>
                      )}
                    </span>
                  );
                })}
                <span className="text-xs text-gray-800 dark:text-gray-200 truncate">{commit.message}</span>
              </div>
              {/* Author */}
              <span className="text-xs text-gray-500 dark:text-gray-400 shrink-0 grow-0 truncate text-right" style={{ width: "8rem" }}>{commit.author}</span>
              {/* DateTime */}
              <span className="text-xs text-gray-400 shrink-0 grow-0 text-right" style={{ width: "13rem" }}>
                {relative && <span className="text-gray-500 dark:text-gray-400 mr-1">{relative}</span>}
                {formatDate(commit.timestamp)}
              </span>
              {/* CommitId (right end) */}
              <span className="font-mono text-xs text-blue-600 dark:text-blue-400 shrink-0 grow-0 text-right" style={{ width: "4.5rem" }}>{commit.short_hash}</span>
            </div>
          );
        })}
        {hasMore && (
          <div className="p-3 text-center">
            <button onClick={() => loadHistory(commits.length)} disabled={loadingMore}
              className="px-4 py-1.5 text-xs bg-gray-200 dark:bg-gray-700 rounded hover:bg-gray-300 disabled:opacity-50">
              {loadingMore ? "Loading..." : "Load more"}
            </button>
          </div>
        )}
      </div>

      {/* ── Bottom: Detail (left) + Files (right) ── */}
      <div className="flex-[2] flex overflow-hidden min-h-0">

        {/* Detail panel */}
        <div className="flex-1 flex flex-col overflow-hidden border-r border-gray-200 dark:border-gray-700">
          <div className="shrink-0 px-3 py-1.5 text-xs font-medium text-gray-500 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
            Detail
          </div>
          <div className="flex-1 overflow-y-auto p-2 text-xs text-gray-700 dark:text-gray-300 space-y-1">
            {selectedCommit ? (
              <>
                <div><span className="text-gray-400">Commit</span><br />
                  <span className="font-mono text-blue-600 dark:text-blue-400 break-all">{selectedCommit.hash}</span>
                </div>
                <div><span className="text-gray-400">Author</span><br />{selectedCommit.author}</div>
                <div><span className="text-gray-400">Date</span><br />{formatDate(selectedCommit.timestamp)}</div>
                {parents.length > 0 && (
                  <div><span className="text-gray-400">Parents</span><br />
                    <span className="font-mono text-blue-600 dark:text-blue-400">
                      {parents.map((p) => p.slice(0, 7)).join(", ")}
                    </span>
                  </div>
                )}
                <div><span className="text-gray-400">Message</span><br />
                  <span className="whitespace-pre-wrap">{selectedCommit.message}</span>
                </div>
              </>
            ) : (
              <span className="text-gray-400 italic">Select a commit</span>
            )}
          </div>
        </div>

        {/* Files panel */}
        <div className="flex-1 flex flex-col overflow-hidden">
          <div className="shrink-0 px-3 py-1.5 text-xs font-medium text-gray-500 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
            Files {selectedCommit ? `(${commitFiles.length})` : ""}
          </div>
          <div className="flex-1 overflow-y-auto">
            {filesLoading ? (
              <div className="flex items-center justify-center h-12 text-xs text-gray-400">Loading...</div>
            ) : commitFiles.length === 0 && selectedCommit ? (
              <div className="flex items-center justify-center h-12 text-xs text-gray-400">No files changed</div>
            ) : (
              commitFiles.map((file, i) => {
                const si = FILE_STATUS_ICON[file.status] ?? { icon: file.status, cls: "text-gray-500" };
                const isSelected = selectedFile?.filename === file.filename;
                const absPath = repoPath.replace(/\\/g, "/") + "/" + file.filename;
                return (
                  <div key={i}
                    onClick={() => handleSelectFile(file)}
                    onContextMenu={(e) => { e.preventDefault(); setFileCtxMenu({ x: e.clientX, y: e.clientY, absolutePath: absPath }); }}
                    className={`flex items-center gap-2 px-3 py-1 text-xs cursor-pointer border-b border-gray-50 dark:border-gray-800 ${isSelected ? "bg-blue-50 dark:bg-blue-900/30" : "hover:bg-gray-50 dark:hover:bg-gray-800"
                      }`}
                  >
                    <span className={`font-mono font-bold w-4 shrink-0 ${si.cls}`}>{si.icon}</span>
                    <span className="truncate" title={file.display}>{file.display}</span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {fileCtxMenu && onShowInWorkspaceFile && onShowInHistoryFile && (
        <FileContextMenu
          x={fileCtxMenu.x} y={fileCtxMenu.y}
          absolutePath={fileCtxMenu.absolutePath}
          onClose={() => setFileCtxMenu(null)}
          onShowInWorkspace={onShowInWorkspaceFile}
          onShowInHistory={onShowInHistoryFile}
        />
      )}
      {contextMenu && (
        <ContextMenu x={contextMenu.x} y={contextMenu.y} commit={contextMenu.commit}
          repoPath={repoPath} localOnlyBranches={localOnlyBranches} staleBranches={staleBranches}
          selectedForCompare={selectedForCompare}
          onClose={() => setContextMenu(null)}
          onRefresh={() => { setContextMenu(null); onRefresh(); }}
          onShowPending={onShowPending}
          onOpenCreateBranch={async (hash) => {
            const remotes = await getRemotes(repoPath).catch(() => []);
            setCreateBranchModal({ commitHash: hash, hasRemotes: remotes.length > 0 });
          }}
          onOpenCreateTag={(hash) => setCreateTagModal(hash)}
          onOpenCompare={onOpenCompare} />
      )}
      {createBranchModal && (
        <CreateBranchModal
          commitHash={createBranchModal.commitHash}
          hasRemotes={createBranchModal.hasRemotes}
          onConfirm={async (name, checkout, pushToRemote) => {
            const { commitHash } = createBranchModal;
            setCreateBranchModal(null);
            try {
              const args = checkout
                ? ["checkout", "-b", name, commitHash]
                : ["branch", name, commitHash];
              await invoke("run_git_simple", { args, cwd: repoPath });
              if (pushToRemote) {
                const remotes = await getRemotes(repoPath);
                if (remotes.length > 0) {
                  let remote: string | undefined;
                  if (remotes.length === 1) {
                    remote = remotes[0].name;
                  } else {
                    const names = remotes.map(r => r.name).join(", ");
                    remote = prompt(`Push to which remote? (${names})`, remotes[0].name)?.trim();
                  }
                  if (remote) {
                    await invoke("run_git_simple", { args: ["push", "-u", remote, name], cwd: repoPath });
                  }
                }
              }
              onRefresh();
            } catch (e) { alert(String(e)); }
          }}
          onCancel={() => setCreateBranchModal(null)}
        />
      )}
      {createTagModal && (
        <CreateTagModal
          commitHash={createTagModal}
          onConfirm={async (name) => {
            setCreateTagModal(null);
            try {
              await invoke("run_git_simple", { args: ["tag", name, createTagModal], cwd: repoPath });
              onRefresh();
            } catch (e) { alert(String(e)); }
          }}
          onCancel={() => setCreateTagModal(null)}
        />
      )}
    </div>
  );
}
