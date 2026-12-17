import { useState, useEffect, useCallback, useRef, lazy, Suspense } from "react";
import { open, message } from "@tauri-apps/plugin-dialog";
import { exists } from "@tauri-apps/plugin-fs";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { APP_NAME, AI_USE_COMMIT_MESSAGE_EVENT } from "./constants";
import { Header, TabBar, RepoTabBar, GitLogPanel, LeftSidebar, RepoStateBanner, BusyOverlay, type BusyStep } from "./components/layout";
import type { PendingFilePreview, BranchFileDiffInfo } from "./components/layout/SidebarQuickDiff";
import { PendingTab } from "./components/tabs";
import { MergeEditor } from "./components/shared/MergeEditor";
import { SettingsModal } from "./components/shared/SettingsModal";
import type { FileStatus, AiTabState } from "./lib";

// Lazy-loaded tabs (not needed at startup)
const HistoryTab = lazy(() => import("./components/tabs/HistoryTab").then(m => ({ default: m.HistoryTab })));
const BranchTab = lazy(() => import("./components/tabs/BranchTab").then(m => ({ default: m.BranchTab })));
const RemoteTab = lazy(() => import("./components/tabs/RemoteTab").then(m => ({ default: m.RemoteTab })));
const StashTab = lazy(() => import("./components/tabs/StashTab").then(m => ({ default: m.StashTab })));
const TagTab = lazy(() => import("./components/tabs/TagTab").then(m => ({ default: m.TagTab })));
const WorktreeTab = lazy(() => import("./components/tabs/WorktreeTab").then(m => ({ default: m.WorktreeTab })));
const PluginTab = lazy(() => import("./components/tabs/PluginTab").then(m => ({ default: m.PluginTab })));
const TimeLapsePanel = lazy(() => import("./components/layout/TimeLapsePanel").then(m => ({ default: m.TimeLapsePanel })));
const BranchDiffTab = lazy(() => import("./components/tabs/BranchDiffTab").then(m => ({ default: m.BranchDiffTab })));
import {
  isGitRepository,
  getRepositoryRoot,
  getStartupDir,
  getPluginDir,
  loadPlugins,
  hasLfsAttributes,
  checkLfsInstalled,
  getGitStatus,
  getLfsLocalLocks,
  lfsUnlockFile,
  getHeadAndRepoState,
  loadEasyModeMap,
  saveEasyModeMap,
  type EasyModeMap,
  type HeadState,
  type RepoState,
  type PluginInfo,
  type SelectedDiffInfo,
  type LfsLock,
} from "./lib";
import { LfsUnlockModal } from "./components/shared/LfsUnlockModal";
import {
  loadAutoFetchSettings,
  saveAutoFetchSettings,
  type AutoFetchSettings,
} from "./hooks/useAutoFetch";

const BASE_INNER_TABS = [
  { id: "pending", label: "Pending Changes" },
  { id: "history", label: "History" },
  { id: "branches", label: "Branches" },
  { id: "remotes", label: "Remotes" },
  { id: "tags", label: "Tags" },
  { id: "worktrees", label: "Worktrees" },
  { id: "stash", label: "Stash" },
];

interface RepoTabState {
  id: string;
  repoPath: string;
  repoName: string;
  activeTab: string;
  refreshKey: number;
  silentRefreshKey: number;
}

const STORAGE_KEY = "repoTabs_v2";

function makeId() {
  return Math.random().toString(36).slice(2, 9);
}

function repoNameFromPath(path: string) {
  return path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? path;
}

const IS_WINDOWS = navigator.userAgent.includes("Windows");

// Compare repo paths ignoring separator style, trailing slashes and (on Windows) case.
function isSamePath(a: string, b: string) {
  const norm = (p: string) => {
    const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
    return IS_WINDOWS ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

function loadStoredTabs(): Pick<RepoTabState, "id" | "repoPath" | "repoName">[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return [];
}

function saveStoredTabs(tabs: RepoTabState[]) {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(tabs.map(({ id, repoPath, repoName }) => ({ id, repoPath, repoName })))
  );
}

function App() {
  const [repoTabs, setRepoTabs] = useState<RepoTabState[]>(() => {
    const stored = loadStoredTabs();
    return stored.map((s) => ({
      id: s.id,
      repoPath: s.repoPath,
      repoName: s.repoName,
      activeTab: "pending",
      refreshKey: 0,
      silentRefreshKey: 0,
    }));
  });
  const [activeRepoId, setActiveRepoId] = useState<string>(() => {
    const stored = loadStoredTabs();
    if (stored.length === 0) return "";
    const lastActive = localStorage.getItem("activeRepoId");
    return stored.find((s) => s.id === lastActive)?.id ?? stored[0].id;
  });
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [openError, setOpenError] = useState<string | null>(null);
  const [selectedDiff, setSelectedDiff] = useState<SelectedDiffInfo | null>(null);
  const [pendingFilePreview, setPendingFilePreview] = useState<PendingFilePreview | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [workspaceHighlight, setWorkspaceHighlight] = useState<{ path: string; triggerCount: number } | null>(null);
  const [showTimeLapse, setShowTimeLapse] = useState(false);
  const [lfsWarning, setLfsWarning] = useState<string | null>(null);
  const [lfsLockCount, setLfsLockCount] = useState(0);
  const [worktreeCount, setWorktreeCount] = useState(0);
  const [showPluginModal, setShowPluginModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [autoFetchSettings, setAutoFetchSettings] = useState<AutoFetchSettings>(loadAutoFetchSettings);
  // Easy mode is a per-repo setting, keyed by repo path.
  const [easyModeMap, setEasyModeMap] = useState<EasyModeMap>(loadEasyModeMap);
  const handleEasyModeChange = useCallback(async (repoPath: string, on: boolean) => {
    // Easy mode has no staging, so it cannot be entered while files are
    // staged. Leaving Easy mode is always allowed.
    if (on) {
      let staged: string[];
      try {
        staged = (await getGitStatus(repoPath)).staged.map((f) => f.filename);
      } catch (e) {
        await message(`Could not check the repository status.\n\n${String(e)}`, {
          title: "Cannot enter Easy mode",
          kind: "error",
        });
        return;
      }
      if (staged.length > 0) {
        const MAX_LISTED = 10;
        const listed = staged.slice(0, MAX_LISTED).join("\n");
        const more = staged.length > MAX_LISTED ? `\n... and ${staged.length - MAX_LISTED} more` : "";
        const count = staged.length === 1 ? "There is 1 staged file." : `There are ${staged.length} staged files.`;
        await message(
          `${count} Easy mode cannot be entered while files are staged.\n\nCommit or unstage them in Normal mode first.\n\n${listed}${more}`,
          { title: "Cannot enter Easy mode", kind: "warning" },
        );
        return;
      }
    }
    setEasyModeMap((prev) => {
      const next = { ...prev };
      if (on) next[repoPath] = true;
      else delete next[repoPath];
      saveEasyModeMap(next);
      return next;
    });
  }, []);
  const [lfsUnlockConfirm, setLfsUnlockConfirm] = useState<{
    repoPath: string;
    locks: LfsLock[];
    stagedSet: Set<string>;
    modifiedSet: Set<string>;
  } | null>(null);
  const [activeMergeFile, setActiveMergeFile] = useState<FileStatus | null>(null);
  const [conflictCount, setConflictCount] = useState(0);
  const [branchDiffOpen, setBranchDiffOpen] = useState(false);
  const [branchFileDiff, setBranchFileDiff] = useState<BranchFileDiffInfo | null>(null);
  // AI review / commit-message tabs shown in the left sidebar.
  const [aiTabs, setAiTabs] = useState<AiTabState[]>([]);
  // Mirror for the repo-switch effect, which must abort in-flight requests.
  const aiTabsRef = useRef(aiTabs);
  useEffect(() => {
    aiTabsRef.current = aiTabs;
  }, [aiTabs]);

  // A "loading" update opens a new tab; later updates only replace a tab
  // that is still open, so results of closed tabs are dropped.
  const handleAiTabChange = useCallback((tab: AiTabState) => {
    setAiTabs((prev) =>
      tab.status === "loading"
        ? [...prev, tab]
        : prev.map((t) => (t.id === tab.id ? tab : t))
    );
  }, []);

  const handleAiTabClose = useCallback((id: string) => {
    aiTabsRef.current.find((t) => t.id === id)?.abort?.();
    setAiTabs((prev) => prev.filter((t) => t.id !== id));
  }, []);
  const [branchDiffInitialBase, setBranchDiffInitialBase] = useState<string | undefined>();
  const [branchDiffInitialCompare, setBranchDiffInitialCompare] = useState<string | undefined>();

  // Set window title (visible in taskbar)
  useEffect(() => {
    getCurrentWindow().setTitle(APP_NAME).catch(() => { });
  }, []);

  // Validate the repo restored as active on startup (tabs/activeRepoId
  // themselves come from the lazy useState initializers above).
  useEffect(() => {
    const stored = loadStoredTabs();
    if (stored.length === 0) return;
    const lastActive = localStorage.getItem("activeRepoId");
    const firstId = stored.find((s) => s.id === lastActive)?.id ?? stored[0].id;
    const activeTab = stored.find((s) => s.id === firstId);
    if (!activeTab) return;

    isGitRepository(activeTab.repoPath).then((ok) => {
      if (!ok) {
        setRepoTabs((prev) => {
          const next = prev.filter((t) => t.id !== firstId);
          saveStoredTabs(next);
          // Keep a selection made meanwhile (e.g. the startup directory argument).
          setActiveRepoId((prevActive) => {
            if (prevActive !== firstId) return prevActive;
            const newActive = next[0]?.id ?? "";
            localStorage.setItem("activeRepoId", newActive);
            return newActive;
          });
          return next;
        });
      }
    }).catch(() => {
      // ignore validation errors on startup
    });
  }, []);

  const activeRepo = repoTabs.find((t) => t.id === activeRepoId) ?? null;

  // HEAD and repo state (rebase/merge/...) of the active repo, loaded once per
  // refresh and shared by the header, the state banner and the tabs so git is
  // queried only once. Keyed by repoPath so a result from a previously active
  // repo is never shown.
  const [head, setHead] = useState<{ repoPath: string; state: HeadState; repoState: RepoState | null } | null>(null);
  const headRepoPath = activeRepo?.repoPath ?? "";
  // Not reloaded on silent refresh: that only follows auto fetch, which
  // updates remote-tracking refs and never moves HEAD or the repo state.
  const headRefreshKey = activeRepo?.refreshKey ?? 0;
  useEffect(() => {
    if (!headRepoPath) return;
    let cancelled = false;
    getHeadAndRepoState(headRepoPath)
      .then(({ head: state, repoState }) => {
        if (!cancelled) setHead({ repoPath: headRepoPath, state, repoState });
      })
      .catch(console.error);
    return () => { cancelled = true; };
  }, [headRepoPath, headRefreshKey]);
  const headCurrent = head && head.repoPath === headRepoPath ? head : null;
  const headState = headCurrent?.state ?? null;
  const repoState = headCurrent?.repoState ?? null;

  // Long-running git operations (e.g. commit) per repo. While one runs, that
  // repo's area is covered by BusyOverlay; other repo tabs stay usable.
  // A multi-step operation (Easy Commit) also passes `steps`; its updates
  // keep the start time, so the elapsed time covers the whole operation.
  const [busyByRepo, setBusyByRepo] = useState<
    Record<string, { label: string; at: number; steps?: BusyStep[] }>
  >({});
  const setRepoBusy = useCallback((repoPath: string, label: string | null, steps?: BusyStep[]) => {
    setBusyByRepo((prev) => {
      const next = { ...prev };
      if (label === null) delete next[repoPath];
      else {
        const at = steps && prev[repoPath]?.steps ? prev[repoPath].at : Date.now();
        next[repoPath] = { label, at, steps };
      }
      return next;
    });
  }, []);
  const activeBusy = activeRepo ? busyByRepo[activeRepo.repoPath] ?? null : null;
  const isActiveBusy = activeBusy !== null;

  const updateActiveRepo = useCallback(
    (updater: (tab: RepoTabState) => Partial<RepoTabState>) => {
      setRepoTabs((prev) => {
        const next = prev.map((t) =>
          t.id === activeRepoId ? { ...t, ...updater(t) } : t
        );
        saveStoredTabs(next);
        return next;
      });
    },
    [activeRepoId]
  );

  const handleRefresh = useCallback(() => {
    updateActiveRepo((t) => ({ refreshKey: t.refreshKey + 1 }));
  }, [updateActiveRepo]);

  // Refreshes a repo by path, active or not: an operation started in one repo
  // tab may finish after the user switched to another.
  const handleRefreshRepo = useCallback((repoPath: string) => {
    setRepoTabs((prev) => {
      const next = prev.map((t) =>
        t.repoPath === repoPath ? { ...t, refreshKey: t.refreshKey + 1 } : t
      );
      saveStoredTabs(next);
      return next;
    });
  }, []);

  const handleSilentRefresh = useCallback(() => {
    setRepoTabs((prev) =>
      prev.map((t) =>
        t.id === activeRepoId ? { ...t, silentRefreshKey: t.silentRefreshKey + 1 } : t
      )
    );
  }, [activeRepoId]);

  const handleAfterPush = useCallback(async (repoPath: string) => {
    try {
      const myLocks = await getLfsLocalLocks(repoPath);
      if (myLocks.length === 0) return;
      const status = await getGitStatus(repoPath);
      const stagedSet = new Set(status.staged.map((f) => f.filename));
      const modifiedSet = new Set(status.modified.map((f) => f.filename));
      setLfsUnlockConfirm({ repoPath, locks: myLocks, stagedSet, modifiedSet });
    } catch {
      // LFS not available or network error — silently skip
    }
  }, []);

  const handleAutoFetchSettingsChange = useCallback((settings: AutoFetchSettings) => {
    saveAutoFetchSettings(settings);
    setAutoFetchSettings(settings);
  }, []);

  const handleLfsUnlockConfirm = useCallback(async () => {
    if (!lfsUnlockConfirm) return;
    const { repoPath, locks } = lfsUnlockConfirm;
    setLfsUnlockConfirm(null);
    for (const lock of locks) {
      try { await lfsUnlockFile(repoPath, lock.filename); } catch { /* ignore individual failures */ }
    }
    handleRefresh();
  }, [lfsUnlockConfirm, handleRefresh]);

  // F5 키를 앱 전체 새로고침 대신 현재 repo Refresh로 동작하게 변경
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "F5") {
        e.preventDefault();
        // Refreshing mid-operation would race with it; the operation
        // refreshes by itself when it finishes.
        if (isActiveBusy) return;
        handleRefresh();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleRefresh, isActiveBusy]);

  const handleTabChange = useCallback(
    (tabId: string) => {
      updateActiveRepo(() => ({ activeTab: tabId }));
    },
    [updateActiveRepo]
  );

  const handleSelectRepo = useCallback((id: string) => {
    setActiveRepoId(id);
    localStorage.setItem("activeRepoId", id);

    // Validate and refresh repo when activated
    const tab = repoTabs.find((t) => t.id === id);
    if (tab) {
      isGitRepository(tab.repoPath).then((ok) => {
        if (!ok) {
          setRepoTabs((prev) => {
            const next = prev.filter((t) => t.id !== id);
            saveStoredTabs(next);
            return next;
          });
          setActiveRepoId((prev) => {
            if (prev !== id) return prev;
            const remaining = repoTabs.filter((t) => t.id !== id);
            const newId = remaining[remaining.length - 1]?.id ?? "";
            localStorage.setItem("activeRepoId", newId);
            return newId;
          });
        } else {
          // Trigger refresh to load latest repo info
          setRepoTabs((prev) =>
            prev.map((t) =>
              t.id === id ? { ...t, refreshKey: t.refreshKey + 1 } : t
            )
          );
        }
      }).catch(() => {
        // ignore validation errors
      });
    }
  }, [repoTabs]);

  const handleCloseRepo = useCallback(
    (id: string) => {
      setRepoTabs((prev) => {
        const next = prev.filter((t) => t.id !== id);
        saveStoredTabs(next);
        return next;
      });
      setActiveRepoId((prev) => {
        if (prev !== id) return prev;
        const remaining = repoTabs.filter((t) => t.id !== id);
        const newId = remaining[remaining.length - 1]?.id ?? "";
        localStorage.setItem("activeRepoId", newId);
        return newId;
      });
    },
    [repoTabs]
  );

  const handleOpenRepo = useCallback(
    async (pathOverride?: string) => {
      setOpenError(null);
      try {
        let selectedPath = pathOverride;
        if (!selectedPath) {
          const picked = await open({
            directory: true,
            multiple: false,
            title: "Select Git Repository",
          });
          if (!picked || typeof picked !== "string") return;
          selectedPath = picked;
        }

        const isRepo = await isGitRepository(selectedPath);
        if (!isRepo) {
          setOpenError("Selected folder is not a git repository");
          return;
        }

        const root = await getRepositoryRoot(selectedPath);

        // If already open, just switch to it
        const existing = repoTabs.find((t) => isSamePath(t.repoPath, root));
        if (existing) {
          handleSelectRepo(existing.id);
          return;
        }

        const newTab: RepoTabState = {
          id: makeId(),
          repoPath: root,
          repoName: repoNameFromPath(root),
          activeTab: "pending",
          refreshKey: 0,
          silentRefreshKey: 0,
        };

        setRepoTabs((prev) => {
          const next = [...prev, newTab];
          saveStoredTabs(next);
          return next;
        });
        setActiveRepoId(newTab.id);
        localStorage.setItem("activeRepoId", newTab.id);
      } catch (e) {
        setOpenError(String(e));
      }
    },
    [repoTabs, handleSelectRepo]
  );

  // `wimygit <dir>`: switch to the tab for that repo if already open, otherwise open it.
  const startupDirHandledRef = useRef(false);
  useEffect(() => {
    if (startupDirHandledRef.current) return;
    startupDirHandledRef.current = true;
    getStartupDir()
      .then((dir) => {
        if (dir) handleOpenRepo(dir);
      })
      .catch((e) => {
        // Not a directory: tell the user, then continue with the restored tabs.
        message(String(e), { title: APP_NAME, kind: "error", okLabel: "OK" }).catch(() => { });
      });
  }, [handleOpenRepo]);

  // Clear file selections when switching repos. Intentionally synchronous:
  // this resets ~10 independent UI-only state slots together when the
  // activeRepoId prop changes; splitting it into per-field derived state
  // would be a much larger, riskier refactor for no behavior change.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectedDiff(null);
    setPendingFilePreview(null);
    setSelectedFilePath(null);
    setShowTimeLapse(false);
    setLfsWarning(null);
    setLfsLockCount(0);
    setActiveMergeFile(null);
    setConflictCount(0);
    setBranchDiffOpen(false);
    setBranchFileDiff(null);
    aiTabsRef.current.forEach((t) => t.abort?.());
    setAiTabs([]);
    setBranchDiffInitialBase(undefined);
    setBranchDiffInitialCompare(undefined);
  }, [activeRepoId]);

  // LFS 설치 여부 확인 (레포 변경 시)
  useEffect(() => {
    if (!activeRepo?.repoPath) return;
    const repoPath = activeRepo.repoPath;
    (async () => {
      try {
        const hasAttr = await hasLfsAttributes(repoPath);
        if (!hasAttr) { setLfsWarning(null); return; }
        const installed = await checkLfsInstalled(repoPath);
        setLfsWarning(
          installed
            ? null
            : "Git LFS is not installed, but this repository uses LFS attributes."
        );
      } catch {
        setLfsWarning(null);
      }
    })();
  }, [activeRepo?.repoPath]);

  // Load plugins whenever active repo changes
  const reloadPlugins = useCallback(async () => {
    try {
      const dir = await getPluginDir();
      const list = await loadPlugins(dir);
      setPlugins(list.filter((p) => !p.load_error));
    } catch {
      // plugins are optional
    }
  }, []);

  useEffect(() => {
    // Re-run the action (not deriving state from props) whenever the active repo changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    reloadPlugins();
  }, [activeRepoId, reloadPlugins]);

  // No repos open
  if (repoTabs.length === 0 || !activeRepo) {
    return (
      <div className="flex flex-col min-h-screen bg-gray-50 dark:bg-gray-900">
        {/* Titlebar for empty state */}
        <div
          data-tauri-drag-region
          className="flex items-center justify-end h-11 bg-gray-100 dark:bg-gray-950 border-b border-gray-200 dark:border-gray-800 shrink-0 select-none"
        >
          <button
            onClick={() => getCurrentWindow().minimize()}
            className="w-11 h-11 flex items-center justify-center text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-800 transition-colors"
          >
            <svg width="10" height="1" viewBox="0 0 10 1" fill="currentColor"><rect width="10" height="1" /></svg>
          </button>
          <button
            onClick={() => getCurrentWindow().toggleMaximize()}
            className="w-11 h-11 flex items-center justify-center text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-800 transition-colors"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1"><rect x="0.5" y="0.5" width="9" height="9" rx="0.5" /></svg>
          </button>
          <button
            onClick={() => getCurrentWindow().close()}
            className="w-11 h-11 flex items-center justify-center text-gray-500 dark:text-gray-400 hover:bg-red-500 hover:text-white transition-colors"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2"><path d="M1 1l8 8M9 1l-8 8" /></svg>
          </button>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center">
          <div className="text-center">
            <h1 className="text-4xl font-bold text-gray-900 dark:text-white mb-4">{APP_NAME}</h1>
            <p className="text-gray-600 dark:text-gray-400 mb-8">Cross-platform Git GUI Client</p>
            {openError && (
              <div className="mb-4 p-3 bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 rounded max-w-md">
                {openError}
              </div>
            )}
            <button
              onClick={() => handleOpenRepo()}
              className="px-6 py-3 text-lg bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
            >
              Open Repository
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen overflow-hidden">
      {/* Top: repository tabs */}
      <RepoTabBar
        tabs={repoTabs}
        activeId={activeRepoId}
        onSelect={handleSelectRepo}
        onClose={handleCloseRepo}
        onAdd={() => handleOpenRepo()}
        onPluginClick={() => setShowPluginModal(true)}
        onSettingsClick={() => setShowSettingsModal(true)}
      />

      {/* LFS 경고 배너 */}
      {lfsWarning && (
        <div className="px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 border-b border-amber-200 dark:border-amber-700 flex justify-between shrink-0">
          <span>⚠ {lfsWarning}</span>
          <button onClick={() => setLfsWarning(null)} className="ml-2 text-amber-500 hover:text-amber-700">✕</button>
        </div>
      )}

      {/* Per-repo area: covered by BusyOverlay while an operation runs */}
      <div className="flex-1 flex flex-col overflow-hidden relative">
      {/* Per-repo header */}
      {/* Keyed by repo so one repo's push/pull progress and errors never
          show in another repo's header. */}
      <Header
        key={activeRepo.repoPath}
        repoPath={activeRepo.repoPath}
        refreshKey={activeRepo.refreshKey}
        headState={headState}
        onRefresh={handleRefresh}
        onPushSuccess={() => handleAfterPush(activeRepo.repoPath)}
        plugins={plugins}
        selectedFilePath={selectedFilePath}
        onTimeLapse={() => setShowTimeLapse(true)}
        autoFetchSettings={autoFetchSettings}
        onAutoFetchSettingsChange={handleAutoFetchSettingsChange}
        onSilentRefresh={handleSilentRefresh}
        onBusyChange={setRepoBusy}
        easyMode={!!easyModeMap[activeRepo.repoPath]}
        onEasyModeChange={(on) => handleEasyModeChange(activeRepo.repoPath, on)}
      />

      {/* Body: left sidebar + main content */}
      <div className="flex flex-1 overflow-hidden">
        {/* Left sidebar: Workspace tree + Quick Diff */}
        <LeftSidebar
          repoPath={activeRepo.repoPath}
          refreshKey={activeRepo.refreshKey}
          selectedDiff={selectedDiff}
          pendingFilePreview={pendingFilePreview}
          branchFileDiff={branchFileDiff}
          onFileSelect={setSelectedFilePath}
          onRefresh={handleRefresh}
          highlightPath={workspaceHighlight}
          aiTabs={aiTabs}
          onAiTabClose={handleAiTabClose}
          onUseCommitMessage={(text) => {
            handleTabChange("pending");
            window.dispatchEvent(new CustomEvent(AI_USE_COMMIT_MESSAGE_EVENT, { detail: text }));
          }}
          onAiReviewFileClick={(filename, kind, isUntracked) => {
            setSelectedDiff(null);
            setPendingFilePreview({ filename, staged: kind === "staged", isUntracked });
          }}
        />

        {/* Right panel: tab bar + tab content */}
        <main style={{ minWidth: 200 }} className="flex-1 flex flex-col overflow-hidden bg-white dark:bg-gray-900 relative">
          <RepoStateBanner
            repoPath={activeRepo.repoPath}
            repoState={repoState}
            onRefresh={handleRefresh}
            conflictCount={conflictCount}
          />
          {activeMergeFile ? (
            <MergeEditor
              repoPath={activeRepo.repoPath}
              file={activeMergeFile}
              onResolved={() => { setActiveMergeFile(null); handleRefresh(); }}
              onClose={() => setActiveMergeFile(null)}
            />
          ) : (
            <>
          <TabBar
            tabs={[
              ...BASE_INNER_TABS.map((tab) => {
                if (tab.id === "pending" && lfsLockCount > 0)
                  return { ...tab, label: `Pending Changes [${lfsLockCount} Locked]` };
                if (tab.id === "worktrees" && worktreeCount >= 2)
                  return { ...tab, label: `Worktrees [+${worktreeCount}]` };
                return tab;
              }),
              ...(branchDiffOpen
                ? [{ id: "branch-diff", label: "⇄ Compare", closeable: true }]
                : []),
            ]}
            activeTab={activeRepo.activeTab}
            onTabChange={handleTabChange}
            onTabClose={(tabId) => {
              if (tabId === "branch-diff") {
                setBranchDiffOpen(false);
                setBranchFileDiff(null);
                if (activeRepo.activeTab === "branch-diff") {
                  handleTabChange("branches");
                }
              }
            }}
          />
          <div className={activeRepo.activeTab === "pending" ? "contents" : "hidden"}>
            <PendingTab
              repoPath={activeRepo.repoPath}
              refreshKey={activeRepo.refreshKey}
              silentRefreshKey={activeRepo.silentRefreshKey}
              headState={headState}
              onCommitted={handleRefreshRepo}
              easyMode={!!easyModeMap[activeRepo.repoPath]}
              onPushed={handleAfterPush}
              onBusyChange={setRepoBusy}
              onFilePreview={(filename, staged, isUntracked, isConflict) => { setSelectedDiff(null); setPendingFilePreview({ filename, staged, isUntracked, isConflict }); }}
              onLfsLockCountChange={setLfsLockCount}
              onOpenMergeEditor={setActiveMergeFile}
              onConflictCountChange={setConflictCount}
              onAiTabChange={handleAiTabChange}
              onOpenSettings={() => setShowSettingsModal(true)}
              onShowInWorkspaceFile={(absolutePath) => {
                (async () => {
                  const fileExists = await exists(absolutePath);
                  if (!fileExists) {
                    alert("The file does not exist in the current workspace.");
                    return;
                  }
                  setWorkspaceHighlight(prev => ({ path: absolutePath, triggerCount: (prev?.triggerCount ?? 0) + 1 }));
                })();
              }}
              onShowInHistoryFile={(absolutePath) => {
                setSelectedFilePath(absolutePath);
                handleTabChange("history");
              }}
            />
          </div>
          {/* Keyed by repo: when two repos show the same tab, switching repos
              must not reuse the instance, or an operation still running in the
              previous repo would write its results and progress into this one. */}
          <Suspense fallback={null}>
            {activeRepo.activeTab === "history" && (
              <HistoryTab
                key={activeRepo.repoPath}
                repoPath={activeRepo.repoPath}
                filePath={selectedFilePath}
                refreshKey={activeRepo.refreshKey}
                silentRefreshKey={activeRepo.silentRefreshKey}
                headState={headState}
                onRefresh={handleRefresh}
                onFileSelect={setSelectedDiff}
                onClearPath={() => setSelectedFilePath(null)}
                onShowInWorkspace={() => selectedFilePath && setWorkspaceHighlight(prev => ({ path: selectedFilePath, triggerCount: (prev?.triggerCount ?? 0) + 1 }))}
                onShowInWorkspaceFile={(absolutePath) => {
                  (async () => {
                    const fileExists = await exists(absolutePath);
                    if (!fileExists) {
                      alert("The file does not exist in the current workspace.");
                      return;
                    }
                    setWorkspaceHighlight(prev => ({ path: absolutePath, triggerCount: (prev?.triggerCount ?? 0) + 1 }));
                  })();
                }}
                onShowInHistoryFile={(absolutePath) => setSelectedFilePath(absolutePath)}
                onShowPending={() => handleTabChange("pending")}
                onOpenCompare={(base, compare) => {
                  setBranchDiffInitialBase(base || undefined);
                  setBranchDiffInitialCompare(compare || undefined);
                  setBranchDiffOpen(true);
                  handleTabChange("branch-diff");
                }}
              />
            )}
            {activeRepo.activeTab === "branches" && (
              <BranchTab
                key={activeRepo.repoPath}
                repoPath={activeRepo.repoPath}
                refreshKey={activeRepo.refreshKey}
                silentRefreshKey={activeRepo.silentRefreshKey}
                onRefresh={handleRefresh}
                onOpenCompare={(base, compare) => {
                  setBranchDiffInitialBase(base || undefined);
                  setBranchDiffInitialCompare(compare || undefined);
                  setBranchDiffOpen(true);
                  handleTabChange("branch-diff");
                }}
              />
            )}
            {activeRepo.activeTab === "branch-diff" && branchDiffOpen && (
              <BranchDiffTab
                key={activeRepo.repoPath}
                repoPath={activeRepo.repoPath}
                refreshKey={activeRepo.refreshKey}
                initialBase={branchDiffInitialBase}
                initialCompare={branchDiffInitialCompare}
                onFileSelect={(diff, filename) => {
                  setSelectedDiff(null);
                  setPendingFilePreview(null);
                  setBranchFileDiff({ diff, filename });
                }}
              />
            )}
            {activeRepo.activeTab === "remotes" && (
              <RemoteTab
                key={activeRepo.repoPath}
                repoPath={activeRepo.repoPath}
                refreshKey={activeRepo.refreshKey}
                onRefresh={handleRefresh}
                onPushSuccess={() => handleAfterPush(activeRepo.repoPath)}
                onBusyChange={setRepoBusy}
              />
            )}
            {activeRepo.activeTab === "tags" && (
              <TagTab
                key={activeRepo.repoPath}
                repoPath={activeRepo.repoPath}
                refreshKey={activeRepo.refreshKey}
                onRefresh={handleRefresh}
              />
            )}
            {activeRepo.activeTab === "worktrees" && (
              <WorktreeTab
                key={activeRepo.repoPath}
                repoPath={activeRepo.repoPath}
                refreshKey={activeRepo.refreshKey}
                onRefresh={handleRefresh}
                onOpenRepo={(path) => handleOpenRepo(path)}
                onWorktreeCountChange={setWorktreeCount}
                onCloseRepoByPath={(path) => {
                  const tab = repoTabs.find((t) => t.repoPath.replace(/\\/g, "/") === path.replace(/\\/g, "/"));
                  if (tab) handleCloseRepo(tab.id);
                }}
              />
            )}
            {activeRepo.activeTab === "stash" && (
              <StashTab
                key={activeRepo.repoPath}
                repoPath={activeRepo.repoPath}
                refreshKey={activeRepo.refreshKey}
                onRefresh={handleRefresh}
              />
            )}
          </Suspense>
            </>
          )}
          {/* TimeLapse overlay */}
          {showTimeLapse && selectedFilePath && (
            <Suspense fallback={null}>
              <div className="absolute inset-0 z-40">
                <TimeLapsePanel
                  repoPath={activeRepo.repoPath}
                  filePath={selectedFilePath}
                  onClose={() => setShowTimeLapse(false)}
                />
              </div>
            </Suspense>
          )}
        </main>
      </div>
      {activeBusy && (
        // Prefixed key: the Header above is a sibling keyed by the bare path.
        <BusyOverlay key={`busy:${activeRepo.repoPath}`} label={activeBusy.label} at={activeBusy.at} steps={activeBusy.steps} />
      )}
      </div>

      <GitLogPanel />



      {/* LFS unlock confirmation modal */}
      {lfsUnlockConfirm && (
        <LfsUnlockModal
          locks={lfsUnlockConfirm.locks}
          stagedSet={lfsUnlockConfirm.stagedSet}
          modifiedSet={lfsUnlockConfirm.modifiedSet}
          onConfirm={handleLfsUnlockConfirm}
          onCancel={() => setLfsUnlockConfirm(null)}
        />
      )}

      {/* Plugin modal overlay */}
      {showPluginModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="relative w-[90vw] h-[85vh] bg-white dark:bg-gray-900 rounded-lg shadow-xl flex flex-col overflow-hidden">
            <div className="flex items-center justify-between px-4 py-2 border-b border-gray-200 dark:border-gray-700 shrink-0">
              <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-200">Plugins</h2>
              <button
                onClick={() => setShowPluginModal(false)}
                className="w-6 h-6 flex items-center justify-center rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-500 hover:text-gray-800 dark:hover:text-gray-200"
                title="Close"
              >
                ✕
              </button>
            </div>
            <div className="flex-1 overflow-hidden">
              <Suspense fallback={null}>
                <PluginTab
                  repoPath={activeRepo.repoPath}
                  onRefresh={() => {
                    handleRefresh();
                    reloadPlugins();
                  }}
                  onPluginChanged={reloadPlugins}
                />
              </Suspense>
            </div>
          </div>
        </div>
      )}

      {/* Settings modal */}
      {showSettingsModal && (
        <SettingsModal onClose={() => setShowSettingsModal(false)} />
      )}
    </div>
  );
}

export default App;
