import { useState, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { remove } from "@tauri-apps/plugin-fs";
import { resolve } from "@tauri-apps/api/path";
import { confirm as tauriConfirm, message as tauriMessage } from "@tauri-apps/plugin-dialog";
import {
    getGitStatus,
    gitStage,
    gitStageAll,
    getUnmergedPaths,
    gitUnstage,
    gitDiscard,
    gitCommit,
    getLastCommitMessage,
    getPreparedCommitMessage,
    setCommitMessageDraft,
    gitDiff,
    getHistory,
    runDifftool,
    runMergetool,
    openInFileManager,
    getMergeInfo,
    resolveConflictUsing,
    type GitStatus,
    type FileStatus,
    type MergeInfo,
    getLfsLocks,
    getLfsLockableExtensions,
    easyCommit,
    EASY_COMMIT_STEP_LABELS,
    lfsUnlockFile,
    readTextFile,
    writeTextFile,
    runGit,
    runGitSimple,
    type LfsLock,
    generateAiCommitCandidates,
    pickCommitExamples,
    COMMIT_EXAMPLE_COUNT,
    generateAiReview,
    aiReviewDiffLimit,
    type AiReviewKind,
    type AiTabState,
    type AiConfig,
    loadAiConfig,
    aiProviderName,
    aiEffectiveModel,
    aiIsConfigured,
} from "../../lib";
import { SyncStatusBar } from "./SyncStatusBar";
import { getSyncStatus, type SyncStatus, type HeadState } from "../../lib";
import {
    AI_SETTINGS_CHANGED_EVENT,
    AI_USE_COMMIT_MESSAGE_EVENT,
} from "../../constants";

const UNTRACKED_REVIEW_MAX_CHARS = 50_000;
const UNTRACKED_REVIEW_CONCURRENCY = 4;

interface CommitDraft {
    message: string;
    amend: boolean;
}
const EMPTY_COMMIT_DRAFT: CommitDraft = { message: "", amend: false };

interface PendingTabProps {
    repoPath: string;
    refreshKey: number;
    silentRefreshKey?: number;
    /** HEAD of the repo, loaded by App; null until loaded. */
    headState: HeadState | null;
    /** Called after a successful commit, with the repo it was made in (not
     *  necessarily the active one), so app-wide state (e.g. the
     *  revert/merge banner, history) of that repo can refresh. */
    onCommitted?: (repoPath: string) => void;
    // Marks a long-running operation on a repo (label) or its end (null),
    // so the app can cover that repo while it runs.
    onBusyChange?: (repoPath: string, label: string | null) => void;
    onFilePreview?: (
        filename: string,
        staged: boolean,
        isUntracked?: boolean,
        isConflict?: boolean,
    ) => void;
    onLfsLockCountChange?: (count: number) => void;
    onShowInWorkspaceFile?: (absolutePath: string) => void;
    onShowInHistoryFile?: (absolutePath: string) => void;
    onOpenMergeEditor?: (file: FileStatus) => void;
    onConflictCountChange?: (count: number) => void;
    onAiTabChange?: (tab: AiTabState) => void;
    /** Opens the Settings modal (e.g. when no AI API key is set). */
    onOpenSettings?: () => void;
    /** Easy mode: hides staging and replaces Commit with Easy Commit
     *  (commit the selected files and push in one step). */
    easyMode?: boolean;
    /** Called after Easy Commit pushed, with the repo it pushed. */
    onPushed?: (repoPath: string) => void;
}

// A file can differ on both sides (e.g. "AM": added in the index, then
// modified in the working tree), so each list shows its own side's status.
function statusIcon(
    file: FileStatus,
    side: "staged" | "unstaged",
): { icon: string; cls: string } {
    if (file.is_unmerged) return { icon: "!", cls: "text-yellow-500" };
    const s = side === "staged" ? file.staged_status : file.unstaged_status;
    if (s === "Added" || s === "Untracked")
        return { icon: "+", cls: "text-green-600 dark:text-green-400" };
    if (s === "Deleted")
        return { icon: "−", cls: "text-red-600 dark:text-red-400" };
    if (s === "Renamed")
        return { icon: "→", cls: "text-blue-600 dark:text-blue-400" };
    return { icon: "M", cls: "text-yellow-600 dark:text-yellow-400" };
}

// ─── File row ─────────────────────────────────────────────────────────────────

interface FileRowProps {
    file: FileStatus;
    /** Which list the row is in; picks the status shown in its icon. */
    side: "staged" | "unstaged";
    isSelected: boolean;
    isCheckSelected?: boolean;
    isLocked?: boolean;
    onClick: (e: React.MouseEvent) => void;
    onContextMenu?: (e: React.MouseEvent) => void;
    actions: React.ReactNode;
}

function FileRow({
    file,
    side,
    isSelected,
    isCheckSelected,
    isLocked,
    onClick,
    onContextMenu,
    actions,
}: FileRowProps) {
    const { icon, cls } = statusIcon(file, side);
    const highlight = isSelected || isCheckSelected;
    return (
        <div
            onClick={onClick}
            onContextMenu={onContextMenu}
            className={`flex items-center gap-1.5 px-3 py-0.5 text-xs cursor-pointer border-b border-gray-50 dark:border-gray-800 select-none ${
                highlight
                    ? "bg-blue-50 dark:bg-blue-900/30 text-blue-800 dark:text-blue-200"
                    : "hover:bg-gray-50 dark:hover:bg-gray-800 text-gray-700 dark:text-gray-300"
            }`}
        >
            <span className={`font-mono font-bold w-3.5 shrink-0 ${cls}`}>
                {icon}
            </span>
            {isLocked && (
                <span
                    title="LFS Locked"
                    className="text-amber-500 shrink-0 text-xs"
                >
                    🔒
                </span>
            )}
            <span className="flex-1 truncate" title={file.filename}>
                {file.filename}
            </span>
            <div
                className="flex gap-1 shrink-0 opacity-0 group-hover:opacity-100"
                onClick={(e) => e.stopPropagation()}
            >
                {actions}
            </div>
        </div>
    );
}

// ─── Only-Locked file row (파일이 잠겨있지만 수정되지 않은 경우) ──────────────

interface LockedOnlyRowProps {
    lock: LfsLock;
    onContextMenu?: (e: React.MouseEvent) => void;
}

function LockedOnlyRow({ lock, onContextMenu }: LockedOnlyRowProps) {
    return (
        <div
            onContextMenu={onContextMenu}
            className="flex items-center gap-1.5 px-3 py-0.5 text-xs cursor-default border-b border-gray-50 dark:border-gray-800 select-none hover:bg-gray-50 dark:hover:bg-gray-800 text-gray-500 dark:text-gray-400"
        >
            <span className="font-mono font-bold w-3.5 shrink-0 text-amber-500">
                🔒
            </span>
            <span className="flex-1 truncate" title={lock.filename}>
                {lock.filename}
            </span>
            <span className="text-gray-400 shrink-0">Locked</span>
        </div>
    );
}

// ─── Context Menu ─────────────────────────────────────────────────────────────

interface UnstagedCtxMenuProps {
    x: number;
    y: number;
    repoPath: string;
    files: string[];
    hasUntracked: boolean;
    hasUnmerged: boolean;
    isLocked: boolean;
    isModified: boolean;
    onClose: () => void;
    onStage: (files: string[]) => void;
    onRevert: (files: string[]) => void;
    onRefresh: () => void;
    onDiff: (filename: string) => void;
    onDeleteFiles: (files: string[]) => void;
    onUnlockLfs: () => void;
    onShowInWorkspaceFile?: (absolutePath: string) => void;
    onShowInHistoryFile?: (absolutePath: string) => void;
    onResolveMerge?: () => void;
}

function UnstagedCtxMenu({
    x,
    y,
    repoPath,
    files,
    hasUntracked,
    hasUnmerged,
    isLocked,
    isModified,
    onClose,
    onStage,
    onRevert,
    onRefresh,
    onDiff,
    onDeleteFiles,
    onUnlockLfs,
    onShowInWorkspaceFile,
    onShowInHistoryFile,
    onResolveMerge,
}: UnstagedCtxMenuProps) {
    const menuRef = useRef<HTMLDivElement>(null);

    // 메뉴가 화면 밖으로 나가지 않도록 위치 조정
    const [pos, setPos] = useState({ top: y, left: x });
    // useLayoutEffect: measure + adjust position before paint, avoiding a
    // 1-frame flash at the original (possibly off-screen) coordinates.
    useLayoutEffect(() => {
        if (menuRef.current) {
            const rect = menuRef.current.getBoundingClientRect();
            let newTop = y;
            let newLeft = x;
            if (y + rect.height > window.innerHeight)
                newTop = window.innerHeight - rect.height - 4;
            if (x + rect.width > window.innerWidth)
                newLeft = window.innerWidth - rect.width - 4;
            if (newTop !== y || newLeft !== x)
                setPos({ top: newTop, left: newLeft });
        }
    }, [x, y]);

    const isSingle = files.length === 1;
    const firstFile = files[0];

    // .gitignore에 추가할 폴더 경로 후보 목록 계산
    const folderCandidates = isSingle
        ? firstFile
              .split("/")
              .slice(0, -1)
              .reduce<string[]>((acc, part) => {
                  acc.push(
                      acc.length > 0 ? `${acc[acc.length - 1]}/${part}` : part,
                  );
                  return acc;
              }, [])
        : [];

    const [showGitignoreSub, setShowGitignoreSub] = useState(false);

    const btnClass =
        "w-full text-left px-4 py-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center justify-between";
    const dangerClass =
        "w-full text-left px-4 py-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 text-red-600 dark:text-red-400 flex items-center justify-between";
    const kbdClass = "ml-4 text-[11px] text-gray-400 dark:text-gray-500";
    const sep = (
        <div className="border-t border-gray-200 dark:border-gray-700 my-1" />
    );

    const handleAddToGitignore = async (pattern: string) => {
        try {
            const sep = navigator.platform.startsWith("Win") ? "\\" : "/";
            const gitignorePath = `${repoPath}${sep}.gitignore`;
            // 디스크의 현재 .gitignore 읽기 (없으면 빈 문자열)
            const currentContent = await readTextFile(gitignorePath).catch(
                () => "",
            );
            const newContent =
                currentContent.endsWith("\n") || currentContent === ""
                    ? `${currentContent}${pattern}\n`
                    : `${currentContent}\n${pattern}\n`;
            await writeTextFile(gitignorePath, newContent);
            onClose();
            onRefresh();
        } catch (e) {
            alert(`Failed to update .gitignore: ${e}`);
            onClose();
        }
    };

    return createPortal(
        <>
            {/* 투명 오버레이: 바깥 클릭 시 닫기 */}
            <div
                style={{ position: "fixed", inset: 0, zIndex: 9998 }}
                onClick={onClose}
                onContextMenu={(e) => {
                    e.preventDefault();
                    onClose();
                }}
            />
            <div
                ref={menuRef}
                style={{
                    position: "fixed",
                    top: pos.top,
                    left: pos.left,
                    zIndex: 9999,
                }}
                className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded shadow-lg py-1 text-sm min-w-[200px]"
            >
                {/* Resolve / MergeTool — unmerged 파일, Stage 보다 먼저 표시 */}
                {hasUnmerged && isSingle && (
                    <>
                        {onResolveMerge && (
                            <button
                                className={btnClass}
                                onClick={() => {
                                    onResolveMerge();
                                    onClose();
                                }}
                            >
                                <span>Resolve</span>
                            </button>
                        )}
                        <button
                            className={btnClass}
                            onClick={async () => {
                                try {
                                    await runMergetool(repoPath, [firstFile]);
                                } catch {
                                    /* ignore */
                                }
                                onClose();
                                onRefresh();
                            }}
                        >
                            <span>MergeTool</span>
                        </button>
                        {sep}
                    </>
                )}

                {/* Stage */}
                <button
                    className={btnClass}
                    onClick={() => {
                        onStage(files);
                        onClose();
                    }}
                >
                    <span>
                        Stage{!isSingle ? ` (${files.length} files)` : ""}
                    </span>
                </button>

                {/* Diff — 단일 파일, untracked 아닌 경우만 */}
                {isSingle && !hasUntracked && (
                    <button
                        className={btnClass}
                        onClick={() => {
                            onDiff(firstFile);
                            onClose();
                        }}
                    >
                        <span>Diff</span>
                        <span className={kbdClass}>Ctrl+D</span>
                    </button>
                )}

                {/* Revert — untracked 아닌 경우만 */}
                {!hasUntracked && (
                    <button
                        className={dangerClass}
                        onClick={() => {
                            onRevert(files);
                            onClose();
                        }}
                    >
                        <span>
                            Revert{!isSingle ? ` (${files.length} files)` : ""}
                        </span>
                        <span className={kbdClass}>Ctrl+R</span>
                    </button>
                )}

                {sep}

                {/* Refresh */}
                <button
                    className={btnClass}
                    onClick={() => {
                        onRefresh();
                        onClose();
                    }}
                >
                    <span>Refresh</span>
                    <span className={kbdClass}>F5</span>
                </button>

                {/* Open Explorer — 단일 파일만 */}
                {isSingle && (
                    <button
                        className={btnClass}
                        onClick={async () => {
                            try {
                                const sep = navigator.platform.startsWith("Win")
                                    ? "\\"
                                    : "/";
                                const dir =
                                    firstFile.includes("/") ||
                                    firstFile.includes("\\")
                                        ? `${repoPath}${sep}${firstFile.substring(0, firstFile.lastIndexOf(firstFile.includes("/") ? "/" : "\\"))}`
                                        : repoPath;
                                await openInFileManager(dir);
                            } catch {
                                /* ignore */
                            }
                            onClose();
                        }}
                    >
                        <span>Open Explorer</span>
                        <span className={kbdClass}>Ctrl+Shift+S</span>
                    </button>
                )}

                {/* Show in workspace — 단일 파일만 */}
                {isSingle && onShowInWorkspaceFile && (
                    <button
                        className={btnClass}
                        onClick={() => {
                            const sep = navigator.platform.startsWith("Win")
                                ? "\\"
                                : "/";
                            const fullPath = `${repoPath}${sep}${firstFile.replace(/\//g, sep)}`;
                            onShowInWorkspaceFile(fullPath);
                            onClose();
                        }}
                    >
                        <span>Show in Workspace</span>
                    </button>
                )}

                {/* Show in History — 단일 파일만 */}
                {isSingle && onShowInHistoryFile && (
                    <button
                        className={btnClass}
                        onClick={() => {
                            const sep = navigator.platform.startsWith("Win")
                                ? "\\"
                                : "/";
                            const fullPath = `${repoPath}${sep}${firstFile.replace(/\//g, sep)}`;
                            onShowInHistoryFile(fullPath);
                            onClose();
                        }}
                    >
                        <span>Show in History</span>
                    </button>
                )}

                {sep}

                {/* Delete Local File */}
                <button
                    className={dangerClass}
                    onClick={async () => {
                        await onDeleteFiles(files);
                        onClose();
                    }}
                >
                    <span>
                        Delete Local File
                        {!isSingle ? ` (${files.length} files)` : ""}
                    </span>
                </button>

                {/* Add to .gitignore — 단일 파일인 경우 */}
                {isSingle && (
                    <div
                        className="relative"
                        onMouseEnter={() => setShowGitignoreSub(true)}
                        onMouseLeave={() => setShowGitignoreSub(false)}
                    >
                        <button className={btnClass}>
                            <span>Add to .gitignore</span>
                            <span className="ml-2 text-gray-400">▸</span>
                        </button>
                        {showGitignoreSub && (
                            <div
                                style={{
                                    position: "absolute",
                                    top: 0,
                                    left: "100%",
                                    zIndex: 10000,
                                }}
                                className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded shadow-lg py-1 text-sm min-w-[160px]"
                            >
                                {/* 파일 자체를 .gitignore에 추가 */}
                                <button
                                    className={btnClass}
                                    onClick={() =>
                                        handleAddToGitignore(firstFile)
                                    }
                                >
                                    {firstFile}
                                </button>
                                {/* 폴더 경로 후보 */}
                                {folderCandidates.map((folder) => (
                                    <button
                                        key={folder}
                                        className={btnClass}
                                        onClick={() =>
                                            handleAddToGitignore(folder + "/")
                                        }
                                    >
                                        {folder}/
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                )}

                {/* LFS Unlock — LFS 잠긴 파일만 */}
                {isLocked && (
                    <>
                        {sep}
                        <button
                            className="w-full text-left px-4 py-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 text-amber-600 dark:text-amber-400"
                            onClick={() => {
                                if (isModified) {
                                    alert(
                                        "Cannot unlock a modified file. Revert changes first.",
                                    );
                                    onClose();
                                    return;
                                }
                                onUnlockLfs();
                                onClose();
                            }}
                        >
                            Unlock (LFS)
                        </button>
                    </>
                )}
            </div>
        </>,
        document.body,
    );
}

// ─── Conflict Context Menu ────────────────────────────────────────────────────

interface ConflictCtxMenuProps {
    x: number;
    y: number;
    files: string[];
    singleFile?: FileStatus;
    onClose: () => void;
    onResolveOurs: (files: string[]) => void;
    onResolveTheirs: (files: string[]) => void;
    onMarkResolved: (files: string[]) => void;
    onOpenMergeEditor?: () => void;
    onMergetool?: () => void;
}

function ConflictCtxMenu({
    x,
    y,
    files,
    onClose,
    onResolveOurs,
    onResolveTheirs,
    onMarkResolved,
    onOpenMergeEditor,
    onMergetool,
}: ConflictCtxMenuProps) {
    const menuRef = useRef<HTMLDivElement>(null);
    const [pos, setPos] = useState({ top: y, left: x });
    // useLayoutEffect: measure + adjust position before paint, avoiding a
    // 1-frame flash at the original (possibly off-screen) coordinates.
    useLayoutEffect(() => {
        if (menuRef.current) {
            const rect = menuRef.current.getBoundingClientRect();
            let newTop = y;
            let newLeft = x;
            if (y + rect.height > window.innerHeight)
                newTop = window.innerHeight - rect.height - 4;
            if (x + rect.width > window.innerWidth)
                newLeft = window.innerWidth - rect.width - 4;
            if (newTop !== y || newLeft !== x)
                setPos({ top: newTop, left: newLeft });
        }
    }, [x, y]);

    const isSingle = files.length === 1;
    const btnClass =
        "w-full text-left px-4 py-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center justify-between";
    const sep = (
        <div className="border-t border-gray-200 dark:border-gray-700 my-1" />
    );
    const label = isSingle ? "" : ` (${files.length} files)`;

    return createPortal(
        <>
            <div
                style={{ position: "fixed", inset: 0, zIndex: 9998 }}
                onClick={onClose}
                onContextMenu={(e) => {
                    e.preventDefault();
                    onClose();
                }}
            />
            <div
                ref={menuRef}
                style={{
                    position: "fixed",
                    top: pos.top,
                    left: pos.left,
                    zIndex: 9999,
                }}
                className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded shadow-lg py-1 text-sm min-w-[220px]"
            >
                {isSingle && onOpenMergeEditor && (
                    <>
                        <button
                            className={btnClass}
                            onClick={() => {
                                onOpenMergeEditor();
                                onClose();
                            }}
                        >
                            <span>Open Merge Editor</span>
                        </button>
                        {onMergetool && (
                            <button
                                className={btnClass}
                                onClick={() => {
                                    onMergetool();
                                    onClose();
                                }}
                            >
                                <span>Open External Merge Tool</span>
                            </button>
                        )}
                        <button
                            className={btnClass}
                            onClick={() => {
                                onMarkResolved(files);
                                onClose();
                            }}
                        >
                            <span>Mark as Resolved</span>
                        </button>
                        {sep}
                    </>
                )}
                {!isSingle && (
                    <>
                        <button
                            className={btnClass}
                            onClick={() => {
                                onMarkResolved(files);
                                onClose();
                            }}
                        >
                            <span>Mark as Resolved{label}</span>
                        </button>
                        {sep}
                    </>
                )}
                <button
                    className={btnClass}
                    onClick={() => {
                        onResolveOurs(files);
                        onClose();
                    }}
                >
                    <span className="text-blue-600 dark:text-blue-400">
                        Accept Ours{label}
                    </span>
                </button>
                <button
                    className={btnClass}
                    onClick={() => {
                        onResolveTheirs(files);
                        onClose();
                    }}
                >
                    <span className="text-orange-600 dark:text-orange-400">
                        Accept Theirs{label}
                    </span>
                </button>
            </div>
        </>,
        document.body,
    );
}

// ─── Staged Context Menu ──────────────────────────────────────────────────────

interface StagedCtxMenuProps {
    x: number;
    y: number;
    repoPath: string;
    files: string[];
    onClose: () => void;
    onUnstage: (files: string[]) => void;
    onDiff: (filename: string) => void;
    onRefresh: () => void;
    onShowInWorkspaceFile?: (absolutePath: string) => void;
    onShowInHistoryFile?: (absolutePath: string) => void;
}

function StagedCtxMenu({
    x,
    y,
    repoPath,
    files,
    onClose,
    onUnstage,
    onDiff,
    onRefresh,
    onShowInWorkspaceFile,
    onShowInHistoryFile,
}: StagedCtxMenuProps) {
    const menuRef = useRef<HTMLDivElement>(null);

    const [pos, setPos] = useState({ top: y, left: x });
    // useLayoutEffect: measure + adjust position before paint, avoiding a
    // 1-frame flash at the original (possibly off-screen) coordinates.
    useLayoutEffect(() => {
        if (menuRef.current) {
            const rect = menuRef.current.getBoundingClientRect();
            let newTop = y;
            let newLeft = x;
            if (y + rect.height > window.innerHeight)
                newTop = window.innerHeight - rect.height - 4;
            if (x + rect.width > window.innerWidth)
                newLeft = window.innerWidth - rect.width - 4;
            if (newTop !== y || newLeft !== x)
                setPos({ top: newTop, left: newLeft });
        }
    }, [x, y]);

    const isSingle = files.length === 1;
    const firstFile = files[0];
    const btnClass =
        "w-full text-left px-4 py-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 flex items-center justify-between";
    const kbdClass = "ml-4 text-[11px] text-gray-400 dark:text-gray-500";

    return createPortal(
        <>
            <div
                style={{ position: "fixed", inset: 0, zIndex: 9998 }}
                onClick={onClose}
                onContextMenu={(e) => {
                    e.preventDefault();
                    onClose();
                }}
            />
            <div
                ref={menuRef}
                style={{
                    position: "fixed",
                    top: pos.top,
                    left: pos.left,
                    zIndex: 9999,
                }}
                className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded shadow-lg py-1 text-sm min-w-[200px]"
            >
                <button
                    className={btnClass}
                    onClick={() => {
                        onUnstage(files);
                        onClose();
                    }}
                >
                    <span>
                        Unstage{!isSingle ? ` (${files.length} files)` : ""}
                    </span>
                </button>

                {isSingle && (
                    <button
                        className={btnClass}
                        onClick={() => {
                            onDiff(firstFile);
                            onClose();
                        }}
                    >
                        <span>Diff</span>
                        <span className={kbdClass}>Ctrl+D</span>
                    </button>
                )}

                <div className="border-t border-gray-200 dark:border-gray-700 my-1" />

                <button
                    className={btnClass}
                    onClick={() => {
                        onRefresh();
                        onClose();
                    }}
                >
                    <span>Refresh</span>
                </button>

                {isSingle && (
                    <button
                        className={btnClass}
                        onClick={async () => {
                            try {
                                const sep = navigator.platform.startsWith("Win")
                                    ? "\\"
                                    : "/";
                                const dir =
                                    firstFile.includes("/") ||
                                    firstFile.includes("\\")
                                        ? `${repoPath}${sep}${firstFile.substring(0, firstFile.lastIndexOf(firstFile.includes("/") ? "/" : "\\"))}`
                                        : repoPath;
                                await openInFileManager(dir);
                            } catch {
                                /* ignore */
                            }
                            onClose();
                        }}
                    >
                        <span>Open Explorer</span>
                        <span className={kbdClass}>Ctrl+Shift+S</span>
                    </button>
                )}

                {isSingle && onShowInWorkspaceFile && (
                    <button
                        className={btnClass}
                        onClick={() => {
                            const sep = navigator.platform.startsWith("Win")
                                ? "\\"
                                : "/";
                            const fullPath = `${repoPath}${sep}${firstFile.replace(/\//g, sep)}`;
                            onShowInWorkspaceFile(fullPath);
                            onClose();
                        }}
                    >
                        <span>Show in Workspace</span>
                    </button>
                )}

                {isSingle && onShowInHistoryFile && (
                    <button
                        className={btnClass}
                        onClick={() => {
                            const sep = navigator.platform.startsWith("Win")
                                ? "\\"
                                : "/";
                            const fullPath = `${repoPath}${sep}${firstFile.replace(/\//g, sep)}`;
                            onShowInHistoryFile(fullPath);
                            onClose();
                        }}
                    >
                        <span>Show in History</span>
                    </button>
                )}
            </div>
        </>,
        document.body,
    );
}

// ─── Section header ───────────────────────────────────────────────────────────

interface SectionHeaderProps {
    label: string;
    count: number;
    action?: { label: string; onClick: () => void };
    icon?: string;
    iconClass?: string;
    extra?: React.ReactNode;
    aiReview?: { onClick: () => void; disabled: boolean; title: string; label: string };
}

function SectionHeader({
    label,
    count,
    action,
    icon,
    iconClass,
    extra,
    aiReview,
}: SectionHeaderProps) {
    return (
        <div className="shrink-0 flex items-center justify-between px-3 py-1 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
            <span className="text-xs font-medium text-gray-600 dark:text-gray-300 flex items-center gap-1 flex-1 min-w-0">
                {icon && <span className={iconClass}>{icon}</span>}
                {label} <span className="text-gray-400">({count})</span>
                {extra}
            </span>
            {aiReview && (
                <button
                    tabIndex={-1}
                    onClick={aiReview.onClick}
                    disabled={aiReview.disabled}
                    title={aiReview.title}
                    className="text-xs text-purple-600 dark:text-purple-400 hover:underline disabled:opacity-40 disabled:no-underline shrink-0 mr-3"
                >
                    ✦ {aiReview.label}
                </button>
            )}
            {action && (
                <button
                    onClick={action.onClick}
                    className="text-xs text-blue-600 dark:text-blue-400 hover:underline shrink-0"
                >
                    {action.label}
                </button>
            )}
        </div>
    );
}

// ─── Main component ───────────────────────────────────────────────────────────

export function PendingTab({
    repoPath,
    refreshKey,
    silentRefreshKey,
    headState,
    onCommitted,
    onBusyChange,
    onFilePreview,
    onLfsLockCountChange,
    onShowInWorkspaceFile,
    onShowInHistoryFile,
    onOpenMergeEditor,
    onConflictCountChange,
    onAiTabChange,
    onOpenSettings,
    easyMode = false,
    onPushed,
}: PendingTabProps) {
    const [status, setStatus] = useState<GitStatus | null>(null);
    const [mergeInfo, setMergeInfo] = useState<MergeInfo | null>(null);
    const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
    const [loading, setLoading] = useState(true);
    // Commit message and Amend are kept per repo: this tab is shared by all
    // repo tabs, and a commit may finish after the user switched repos.
    const [commitDrafts, setCommitDrafts] = useState<
        Record<string, CommitDraft>
    >({});
    const commitMessage = commitDrafts[repoPath]?.message ?? "";
    const amend = commitDrafts[repoPath]?.amend ?? false;
    const updateCommitDraft = useCallback(
        (repo: string, patch: (d: CommitDraft) => Partial<CommitDraft>) => {
            setCommitDrafts((prev) => {
                const cur = prev[repo] ?? EMPTY_COMMIT_DRAFT;
                return { ...prev, [repo]: { ...cur, ...patch(cur) } };
            });
        },
        [],
    );
    // Latest repoPath for async handlers and long-lived listeners.
    const repoPathRef = useRef(repoPath);
    useEffect(() => {
        repoPathRef.current = repoPath;
    }, [repoPath]);
    // Edits the message of the repo shown now.
    const setCommitMessage = useCallback(
        (value: string | ((prev: string) => string)) => {
            updateCommitDraft(repoPathRef.current, (d) => ({
                message: typeof value === "function" ? value(d.message) : value,
            }));
        },
        [updateCommitDraft],
    );
    const [aiConfig, setAiConfig] = useState<AiConfig>(loadAiConfig);
    const aiEnabled = aiConfig.provider !== "none";
    const aiName = aiProviderName(aiConfig.provider);
    // Name the provider on AI buttons once it is ready to use, e.g. " by Gemini".
    const aiBy = aiIsConfigured(aiConfig) ? ` by ${aiName}` : "";

    // Keep aiConfig in sync when the Settings modal saves while this tab
    // stays mounted (same-tab localStorage writes don't emit "storage").
    useEffect(() => {
        const handleAiSettingsChanged = (e: Event) => {
            setAiConfig((e as CustomEvent<AiConfig>).detail);
        };
        window.addEventListener(AI_SETTINGS_CHANGED_EVENT, handleAiSettingsChanged);
        return () => window.removeEventListener(AI_SETTINGS_CHANGED_EVENT, handleAiSettingsChanged);
    }, []);

    // An AI commit-message candidate picked in the sidebar. If the box already
    // has text, ask whether to replace it or append to it.
    const commitMessageRef = useRef(commitMessage);
    useEffect(() => {
        commitMessageRef.current = commitMessage;
    }, [commitMessage]);
    // Publish the draft so other tabs (History's Revert) can see it.
    useEffect(() => {
        setCommitMessageDraft(repoPath, commitMessage.trim() ? commitMessage : "");
    }, [repoPath, commitMessage]);
    useEffect(() => {
        const handleUseCommitMessage = async (e: Event) => {
            const text = (e as CustomEvent<string>).detail ?? "";
            if (!text) return;
            if (!commitMessageRef.current.trim()) {
                setCommitMessage(text);
                return;
            }
            const choice = await tauriMessage(
                "The commit message box already has text.\nReplace it with the selected message, or append the selected message to it?",
                {
                    title: "Use AI commit message",
                    kind: "info",
                    buttons: { yes: "Replace", no: "Append", cancel: "Cancel" },
                },
            );
            // Some platforms report the default labels instead of custom ones.
            if (choice === "Replace" || choice === "Yes") {
                setCommitMessage(text);
            } else if (choice === "Append" || choice === "No") {
                setCommitMessage((prev) => `${prev.trimEnd()}\n\n${text}`);
            }
        };
        window.addEventListener(AI_USE_COMMIT_MESSAGE_EVENT, handleUseCommitMessage);
        return () => window.removeEventListener(AI_USE_COMMIT_MESSAGE_EVENT, handleUseCommitMessage);
    }, [setCommitMessage]);
    // Last message auto-filled from .git/MERGE_MSG, per repo (like the
    // drafts). Remembered so that a message the user cleared on purpose is
    // not filled in again on refresh, nor appended twice after switching
    // repos and back.
    const lastPreparedMessageRef = useRef<Map<string, string>>(new Map());
    const [error, setError] = useState<string | null>(null);
    const [previewKey, setPreviewKey] = useState<string | null>(null);
    const [selectedUnstaged, setSelectedUnstaged] = useState<Set<string>>(
        new Set(),
    );
    const lastClickedUnstagedRef = useRef<string | null>(null);
    const [selectedConflicts, setSelectedConflicts] = useState<Set<string>>(
        new Set(),
    );
    const lastClickedConflictRef = useRef<string | null>(null);

    // LFS state
    const [lfsLocks, setLfsLocks] = useState<LfsLock[]>([]);
    const [hasLfsLockable, setHasLfsLockable] = useState(false);
    const [showLocksModal, setShowLocksModal] = useState<{
        locks: LfsLock[];
        loading: boolean;
    } | null>(null);
    const [ctxMenu, setCtxMenu] = useState<{
        x: number;
        y: number;
        files: string[];
        isLocked: boolean;
        isModified: boolean;
        hasUntracked: boolean;
        hasUnmerged: boolean;
        unmergedFile?: FileStatus;
    } | null>(null);
    const [stagedCtxMenu, setStagedCtxMenu] = useState<{
        x: number;
        y: number;
        files: string[];
    } | null>(null);
    const [conflictCtxMenu, setConflictCtxMenu] = useState<{
        x: number;
        y: number;
        files: string[];
        singleFile?: FileStatus;
    } | null>(null);

    const fetchGenRef = useRef(0);

    const fetchStatus = useCallback(async () => {
        if (!repoPath) return;
        const gen = ++fetchGenRef.current;
        setLoading(true);
        try {
            const [result, lockableExts, sync] = await Promise.all([
                getGitStatus(repoPath),
                getLfsLockableExtensions(repoPath).catch(() => [] as string[]),
                getSyncStatus(repoPath),
            ]);
            if (gen !== fetchGenRef.current) return;
            const hasLockable = lockableExts.length > 0;
            const locks = hasLockable
                ? await getLfsLocks(repoPath).catch(() => [] as LfsLock[])
                : [];
            if (gen !== fetchGenRef.current) return;
            setStatus(result);
            setSyncStatus(sync);
            setLfsLocks(locks);
            setHasLfsLockable(hasLockable);
            onLfsLockCountChange?.(locks.length);
            onConflictCountChange?.(result.unmerged.length);
            if (result.unmerged.length > 0) {
                getMergeInfo(repoPath)
                    .then(setMergeInfo)
                    .catch(() => setMergeInfo(null));
            } else {
                setMergeInfo(null);
            }
            // Pre-fill the message git prepared for an in-progress revert,
            // cherry-pick or merge (e.g. "Revert ..." after --no-commit).
            getPreparedCommitMessage(repoPath)
                .then((prepared) => {
                    if (gen !== fetchGenRef.current) return;
                    const lastPrepared = lastPreparedMessageRef.current;
                    if (prepared === null) {
                        lastPrepared.delete(repoPath);
                        return;
                    }
                    if (prepared === lastPrepared.get(repoPath)) return;
                    lastPrepared.set(repoPath, prepared);
                    // Keep any message the user already typed and append the
                    // prepared one after it (History's Revert warns about this).
                    updateCommitDraft(repoPath, (d) => ({
                        message: d.message.trim()
                            ? `${d.message.trimEnd()}\n\n${prepared}`
                            : prepared,
                    }));
                })
                .catch(() => { /* optional convenience; ignore failures */ });
            setError(null);
        } catch (e) {
            if (gen === fetchGenRef.current) setError(String(e));
        } finally {
            if (gen === fetchGenRef.current) setLoading(false);
        }
    }, [repoPath, onLfsLockCountChange, onConflictCountChange, updateCommitDraft]);

    useEffect(() => {
        fetchStatus();
        setPreviewKey(null);
        setSelectedUnstaged(new Set());
        setSelectedConflicts(new Set());
        // gen is bumped on cleanup to invalidate any in-flight fetch from this
        // effect run; always read live, not a snapshot.
        return () => {
            // eslint-disable-next-line react-hooks/exhaustive-deps
            fetchGenRef.current++;
        };
    }, [fetchStatus, refreshKey]);

    const silentFetchGenRef = useRef(0);

    useEffect(() => {
        if (!silentRefreshKey || !repoPath) return;
        const gen = ++silentFetchGenRef.current;
        (async () => {
            try {
                const [result, lockableExts, sync] = await Promise.all([
                    getGitStatus(repoPath),
                    getLfsLockableExtensions(repoPath).catch(
                        () => [] as string[],
                    ),
                    getSyncStatus(repoPath),
                ]);
                if (gen !== silentFetchGenRef.current) return;
                const hasLockable = lockableExts.length > 0;
                const locks = hasLockable
                    ? await getLfsLocks(repoPath).catch(() => [] as LfsLock[])
                    : [];
                if (gen !== silentFetchGenRef.current) return;
                setStatus(result);
                setSyncStatus(sync);
                setLfsLocks(locks);
                setHasLfsLockable(hasLockable);
                onLfsLockCountChange?.(locks.length);
            } catch {
                // silent refresh errors are ignored to avoid disrupting the user
            }
        })();
    }, [repoPath, silentRefreshKey, onLfsLockCountChange]);

    // ── File actions ──────────────────────────────────────────────────────────

    const handleFileClick = (filename: string, staged: boolean) => {
        setPreviewKey(`${staged ? "s" : "u"}:${filename}`);
        onFilePreview?.(filename, staged);
    };

    const handleUnstagedClick = (
        filename: string,
        ctrlKey: boolean,
        shiftKey: boolean,
    ) => {
        const allUnstagedNames = [
            ...(status?.modified ?? []),
            ...(status?.untracked ?? []),
        ].map((f) => f.filename);

        const isUntracked =
            status?.untracked?.some((f) => f.filename === filename) ?? false;

        if (shiftKey && lastClickedUnstagedRef.current) {
            // Shift+Click: 범위 선택
            const anchorIdx = allUnstagedNames.indexOf(
                lastClickedUnstagedRef.current,
            );
            const currentIdx = allUnstagedNames.indexOf(filename);
            if (anchorIdx !== -1 && currentIdx !== -1) {
                const start = Math.min(anchorIdx, currentIdx);
                const end = Math.max(anchorIdx, currentIdx);
                const rangeFiles = allUnstagedNames.slice(start, end + 1);
                setSelectedUnstaged((prev) => {
                    const next = ctrlKey ? new Set(prev) : new Set<string>();
                    for (const f of rangeFiles) next.add(f);
                    return next;
                });
                setPreviewKey(`u:${filename}`);
                onFilePreview?.(filename, false, isUntracked);
            }
        } else if (ctrlKey) {
            // Ctrl+Click: 개별 토글
            setSelectedUnstaged((prev) => {
                const next = new Set(prev);
                if (next.has(filename)) {
                    next.delete(filename);
                } else {
                    next.add(filename);
                    setPreviewKey(`u:${filename}`);
                    onFilePreview?.(filename, false, isUntracked);
                }
                return next;
            });
            lastClickedUnstagedRef.current = filename;
        } else {
            // 일반 클릭: 단일 선택
            setSelectedUnstaged(new Set([filename]));
            setPreviewKey(`u:${filename}`);
            onFilePreview?.(filename, false, isUntracked);
            lastClickedUnstagedRef.current = filename;
        }
    };

    // Runs a git operation on the shown repo under the repo overlay, then
    // refreshes this tab. `op` may return a message to show afterwards.
    // If the user switched repos meanwhile, the tab is not refreshed (it
    // shows another repo now; switching back refreshes the original).
    const runRepoOp = async (
        label: string,
        op: (repo: string) => Promise<string | void>,
    ) => {
        const repo = repoPath;
        onBusyChange?.(repo, label);
        try {
            let message: string | null = null;
            try {
                message = (await op(repo)) || null;
            } catch (e) {
                message = String(e);
            }
            if (repoPathRef.current === repo) {
                // fetchStatus clears the error, so show the message after it.
                await fetchStatus();
                if (message) setError(message);
            } else if (message) {
                setError(`${repo}: ${message}`);
            }
        } finally {
            onBusyChange?.(repo, null);
        }
    };

    const handleStage = (files: string[]) =>
        runRepoOp("Staging...", async (repo) => {
            await gitStage(repo, files);
        });

    const handleStageSelected = async () => {
        if (selectedUnstaged.size === 0) return;
        const files = [...selectedUnstaged];
        setSelectedUnstaged(new Set());
        await handleStage(files);
    };

    const handleUnstage = (files: string[]) =>
        runRepoOp("Unstaging...", async (repo) => {
            await gitUnstage(repo, files);
        });

    const buildRevertMessage = async (files: string[], rp: string) => {
        const MAX = 20;
        const shown = files.length <= MAX ? files : files.slice(0, MAX);
        const lines = await Promise.all(shown.map((f) => resolve(rp, f)));
        if (files.length > MAX) lines.push("...");
        return `Revert changes to ${files.length} file(s)?\n\n${lines.join("\n")}`;
    };

    const handleDiscard = async (files: string[]) => {
        const ok = await tauriConfirm(
            await buildRevertMessage(files, repoPath),
            { title: "Revert", kind: "warning" },
        );
        if (!ok) return;
        try {
            await gitDiscard(repoPath, files);
            await fetchStatus();
        } catch (e) {
            setError(String(e));
        }
    };

    // Ctrl+R: 선택된 unstaged 파일 중 untracked 제외하고 revert
    const ctrlRStateRef = useRef({ selectedUnstaged, status, repoPath });
    // Repos with a commit in flight. A ref (not state) so a second click
    // that lands before the next render is still rejected.
    const committingRef = useRef<Set<string>>(new Set());
    // Keep the latest values for the keydown listener; assigned after render,
    // not during it.
    useEffect(() => {
        ctrlRStateRef.current = { selectedUnstaged, status, repoPath };
    }, [selectedUnstaged, status, repoPath]);
    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.ctrlKey && e.key === "r") {
                e.preventDefault();
                e.stopPropagation();
                const {
                    selectedUnstaged: sel,
                    status: st,
                    repoPath: rp,
                } = ctrlRStateRef.current;
                // Never discard while a commit is running on this repo.
                if (committingRef.current.has(rp)) return;
                if (sel.size === 0) return;
                const untrackedNames = new Set(
                    (st?.untracked ?? []).map((f) => f.filename),
                );
                const revertable = [...sel].filter(
                    (f) => !untrackedNames.has(f),
                );
                if (revertable.length === 0) return;
                buildRevertMessage(revertable, rp)
                    .then((msg) =>
                        tauriConfirm(msg, { title: "Revert", kind: "warning" }),
                    )
                    .then((ok) => {
                        if (ok)
                            gitDiscard(rp, revertable)
                                .then(() => fetchStatus())
                                .catch((e) => setError(String(e)));
                    })
                    .catch(() => {});
            }
        };
        window.addEventListener("keydown", onKeyDown, { capture: true });
        return () =>
            window.removeEventListener("keydown", onKeyDown, { capture: true });
    }, [fetchStatus]);

    const handleDeleteFiles = async (files: string[]) => {
        const absolutePaths = await Promise.all(
            files.map((f) => resolve(repoPath, f)),
        );
        const ok = await tauriConfirm(
            `Delete ${files.length} file(s) permanently?\n\n${absolutePaths.join("\n")}`,
            { title: "Delete Local File", kind: "warning" },
        );
        if (!ok) return;
        try {
            for (const p of absolutePaths) {
                await remove(p);
            }
            await fetchStatus();
        } catch (e) {
            setError(String(e));
        }
    };

    const handleDifftool = async (filename: string) => {
        try {
            await runDifftool(repoPath, [filename]);
        } catch (e) {
            setError(String(e));
        }
    };

    const handleStagedDifftool = async (filename: string) => {
        try {
            await runDifftool(repoPath, ["--cached", filename]);
        } catch (e) {
            setError(String(e));
        }
    };

    const handleUnstagedContextMenu = (
        e: React.MouseEvent,
        filename: string,
        file: FileStatus,
        isLocked: boolean,
    ) => {
        e.preventDefault();
        e.stopPropagation();

        // 우클릭한 파일이 선택에 포함되지 않으면 해당 파일만 선택
        let targetFiles: string[];
        if (selectedUnstaged.has(filename)) {
            targetFiles = [...selectedUnstaged];
        } else {
            setSelectedUnstaged(new Set([filename]));
            targetFiles = [filename];
        }

        const hasUntracked = targetFiles.some((f) => {
            const found = [...(status?.untracked ?? [])].find(
                (u) => u.filename === f,
            );
            return !!found;
        });
        const unmergedFile =
            targetFiles.length === 1
                ? (status?.unmerged ?? []).find(
                      (u) => u.filename === targetFiles[0],
                  )
                : undefined;
        const hasUnmerged = targetFiles.some((f) => {
            const found = [...(status?.unmerged ?? [])].find(
                (u) => u.filename === f,
            );
            return !!found;
        });

        setCtxMenu({
            x: e.clientX,
            y: e.clientY,
            files: targetFiles,
            isLocked,
            isModified: file.unstaged_status === "Modified",
            hasUntracked,
            hasUnmerged,
            unmergedFile,
        });
    };

    const handleStagedContextMenu = (e: React.MouseEvent, filename: string) => {
        e.preventDefault();
        e.stopPropagation();
        setStagedCtxMenu({ x: e.clientX, y: e.clientY, files: [filename] });
    };

    const handleConflictClick = (
        filename: string,
        ctrlKey: boolean,
        shiftKey: boolean,
    ) => {
        const allNames = (status?.unmerged ?? []).map((f) => f.filename);
        if (shiftKey && lastClickedConflictRef.current) {
            const anchorIdx = allNames.indexOf(lastClickedConflictRef.current);
            const currentIdx = allNames.indexOf(filename);
            if (anchorIdx !== -1 && currentIdx !== -1) {
                const start = Math.min(anchorIdx, currentIdx);
                const end = Math.max(anchorIdx, currentIdx);
                const range = allNames.slice(start, end + 1);
                setSelectedConflicts((prev) => {
                    const next = ctrlKey ? new Set(prev) : new Set<string>();
                    for (const f of range) next.add(f);
                    return next;
                });
            }
        } else if (ctrlKey) {
            setSelectedConflicts((prev) => {
                const next = new Set(prev);
                if (next.has(filename)) next.delete(filename);
                else next.add(filename);
                return next;
            });
            lastClickedConflictRef.current = filename;
        } else {
            setSelectedConflicts(new Set([filename]));
            lastClickedConflictRef.current = filename;
        }
        setPreviewKey(`u:${filename}`);
        onFilePreview?.(filename, false, false, true);
    };

    const handleConflictContextMenu = (
        e: React.MouseEvent,
        filename: string,
        file: FileStatus,
    ) => {
        e.preventDefault();
        e.stopPropagation();
        let targetFiles: string[];
        if (selectedConflicts.has(filename)) {
            targetFiles = [...selectedConflicts];
        } else {
            setSelectedConflicts(new Set([filename]));
            targetFiles = [filename];
        }
        lastClickedConflictRef.current = filename;
        setConflictCtxMenu({
            x: e.clientX,
            y: e.clientY,
            files: targetFiles,
            singleFile: targetFiles.length === 1 ? file : undefined,
        });
    };

    const handleResolveUsing = async (
        side: "ours" | "theirs",
        files: string[],
    ) => {
        try {
            await resolveConflictUsing(repoPath, side, files);
            setSelectedConflicts(new Set());
            await fetchStatus();
        } catch (e) {
            setError(String(e));
        }
    };

    const handleStageAll = () =>
        runRepoOp("Staging...", async (repo) => {
            // Ask git, not the shown status: conflicts may have appeared since
            // the last refresh (e.g. a merge run outside the app).
            const unmerged = await getUnmergedPaths(repo);
            if (unmerged.size === 0) {
                // One `git add -A`, which also avoids the command-line length
                // limit that a long file list can hit on Windows.
                await gitStageAll(repo);
                return;
            }
            if ((status?.unmerged.length ?? 0) === 0) {
                // The shown list predates these conflicts; it is refreshed
                // instead of staging files from it.
                return "Conflicts were found, so nothing was staged. The file list has been refreshed; check it and try again.";
            }
            // `git add -A` would mark conflicted files as resolved, so list
            // the files and leave the conflicted ones out.
            const files = [
                ...(status?.modified || []).map((f) => f.filename),
                ...(status?.untracked || []).map((f) => f.filename),
            ].filter((f) => !unmerged.has(f));
            if (files.length > 0) await gitStage(repo, files);
        });

    const handleUnstageAll = () => {
        const files = (status?.staged || []).map((f) => f.filename);
        if (files.length > 0) handleUnstage(files);
    };

    // ── LFS actions ───────────────────────────────────────────────────────────

    const handleUnlockLfs = async (filename: string) => {
        try {
            await lfsUnlockFile(repoPath, filename);
            await fetchStatus();
        } catch (e) {
            setError(String(e));
        }
    };

    const handleShowLocks = async () => {
        if (!hasLfsLockable) return;
        setShowLocksModal({ locks: [], loading: true });
        try {
            const locks = await getLfsLocks(repoPath);
            setShowLocksModal({ locks, loading: false });
        } catch (e) {
            setShowLocksModal({ locks: [], loading: false });
            setError(String(e));
        }
    };

    // ── Commit ────────────────────────────────────────────────────────────────

    const handleAmendToggle = async (checked: boolean) => {
        const repo = repoPath;
        updateCommitDraft(repo, () => ({ amend: checked }));
        if (checked && !commitMessage) {
            try {
                const msg = await getLastCommitMessage(repo);
                // Fill only the repo it was read from, and only if still empty.
                updateCommitDraft(repo, (d) =>
                    d.message ? {} : { message: msg.trim() },
                );
            } catch {
                /* ignore */
            }
        }
    };

    const handleCommit = async () => {
        if (!commitMessage.trim()) {
            setError("Commit message is required");
            return;
        }
        const committing = committingRef.current;
        if (committing.has(repoPath)) return;
        // Capture the repo: the user may switch repo tabs while this runs.
        const commitRepo = repoPath;
        committing.add(commitRepo);
        onBusyChange?.(commitRepo, amend ? "Amending..." : "Committing...");
        try {
            await gitCommit(commitRepo, commitMessage, amend);
            // Clear the committed repo's draft, not the one shown now.
            updateCommitDraft(commitRepo, () => ({ message: "", amend: false }));
            // A commit can finish an in-progress revert/merge/cherry-pick, so
            // refresh app-wide state too (this also re-fetches this tab).
            if (onCommitted) onCommitted(commitRepo);
            else if (repoPathRef.current === commitRepo) await fetchStatus();
        } catch (e) {
            // Name the repo when the user has moved to another one meanwhile.
            setError(
                repoPathRef.current === commitRepo
                    ? String(e)
                    : `Commit failed in ${commitRepo}: ${String(e)}`,
            );
        } finally {
            committing.delete(commitRepo);
            onBusyChange?.(commitRepo, null);
        }
    };

    // Easy mode: commits only the selected unstaged files and pushes them.
    // On any problem a popup explains it and the repo is left as it was.
    const handleEasyCommit = async () => {
        if (!commitMessage.trim()) {
            setError("Commit message is required");
            return;
        }
        if (selectedUnstaged.size === 0) {
            setError("Select the files to commit");
            return;
        }
        const committing = committingRef.current;
        if (committing.has(repoPath)) return;
        const commitRepo = repoPath;
        const files = [...selectedUnstaged];
        const untracked = new Set(
            (status?.untracked ?? []).map((f) => f.filename),
        );
        const localChanges = [
            ...(status?.staged ?? []),
            ...(status?.modified ?? []),
            ...(status?.untracked ?? []),
        ].map((f) => f.filename);
        committing.add(commitRepo);
        onBusyChange?.(commitRepo, "Easy Commit...");
        let result;
        try {
            result = await easyCommit({
                cwd: commitRepo,
                files,
                untracked,
                message: commitMessage,
                localChanges,
                checkLfsLocks: hasLfsLockable,
                onStep: (step) =>
                    onBusyChange?.(commitRepo, EASY_COMMIT_STEP_LABELS[step]),
            });
        } catch (e) {
            result = {
                status: "failed" as const,
                title: "Easy Commit failed",
                message: String(e),
            };
        } finally {
            committing.delete(commitRepo);
            onBusyChange?.(commitRepo, null);
        }
        if (result.status === "ok") {
            updateCommitDraft(commitRepo, () => ({ message: "", amend: false }));
            if (repoPathRef.current === commitRepo) {
                setSelectedUnstaged(new Set());
            }
            if (onCommitted) onCommitted(commitRepo);
            else if (repoPathRef.current === commitRepo) await fetchStatus();
            onPushed?.(commitRepo);
            return;
        }
        if (repoPathRef.current === commitRepo) await fetchStatus();
        const body =
            result.status === "blocked" && result.files?.length
                ? `${result.message}\n\n${result.files.join("\n")}`
                : result.message;
        await tauriMessage(body, {
            title: result.title,
            kind: result.status === "blocked" ? "warning" : "error",
        });
    };

    // Opens an "AI Commit Message" sidebar tab with a few candidates; picking
    // one there sends AI_USE_COMMIT_MESSAGE_EVENT back to this tab.
    const handleAiCommitMessage = async () => {
        if (!aiIsConfigured(aiConfig)) {
            onOpenSettings?.();
            return;
        }
        const controller = new AbortController();
        const base = {
            id: crypto.randomUUID(),
            type: "commit" as const,
            fileCount: status?.staged.length ?? 0,
            at: Date.now(),
            providerName: aiName,
            modelName: aiEffectiveModel(aiConfig),
        };
        const report = (t: AiTabState) => {
            if (!controller.signal.aborted) onAiTabChange?.(t);
        };
        setError(null);
        report({
            ...base,
            status: "loading",
            abort: () => controller.abort(),
        });
        try {
            const stagedDiff = await gitDiff(repoPath, undefined, true);
            if (!stagedDiff.trim()) {
                throw new Error("No staged changes to generate message from");
            }
            // Examples are best-effort: a repo without commits has no history.
            // Fetch extra since merge/fixup commits are dropped; subjects are cheap.
            const history = await getHistory(
                repoPath, "", 0, COMMIT_EXAMPLE_COUNT * 5, false,
            ).catch(() => []);
            const { candidates, respondedModel } = await generateAiCommitCandidates(
                stagedDiff,
                pickCommitExamples(history),
                aiConfig,
                controller.signal,
            );
            report({ ...base, status: "done", candidates, respondedModel, finishedAt: Date.now() });
        } catch (e) {
            report({ ...base, status: "error", error: String(e), finishedAt: Date.now() });
        }
    };

    // Untracked files are invisible to `git diff`; build a new-file diff for
    // each one. `--no-index` exits with 1 when the files differ. Runs a few
    // git processes at a time and stops once `budget` chars are collected,
    // since the review only sends the first aiReviewDiffLimit() chars anyway.
    const buildUntrackedDiff = async (
        files: string[],
        budget: number,
        signal: AbortSignal,
    ) => {
        const parts: string[] = [];
        let total = 0;
        let next = 0;
        const worker = async () => {
            while (next < files.length && total < budget && !signal.aborted) {
                const f = files[next++];
                const r = await runGit(
                    [
                        "-c",
                        "core.quotePath=false",
                        "diff",
                        "--no-index",
                        "--",
                        "/dev/null",
                        f,
                    ],
                    repoPath,
                );
                if (r.exit_code > 1) continue;
                if (/^Binary files /m.test(r.stdout)) continue;
                if (r.stdout.length > UNTRACKED_REVIEW_MAX_CHARS) continue;
                parts.push(r.stdout);
                total += r.stdout.length;
            }
        };
        await Promise.all(
            Array.from({ length: UNTRACKED_REVIEW_CONCURRENCY }, worker),
        );
        return parts.join("\n");
    };

    // Every click starts an independent review (its own sidebar tab). Closing
    // that tab calls `abort`; the owner ignores updates for closed reviews.
    const handleAiReview = async (kind: AiReviewKind) => {
        if (!aiIsConfigured(aiConfig)) {
            onOpenSettings?.();
            return;
        }
        const untracked =
            kind === "unstaged"
                ? (status?.untracked ?? []).map((f) => f.filename)
                : [];
        const controller = new AbortController();
        const base = {
            id: crypto.randomUUID(),
            type: "review" as const,
            kind,
            fileCount:
                kind === "staged"
                    ? (status?.staged.length ?? 0)
                    : (status?.modified.length ?? 0) + untracked.length,
            untrackedFiles: untracked,
            at: Date.now(),
            providerName: aiName,
            modelName: aiEffectiveModel(aiConfig),
        };
        const report = (r: AiTabState) => {
            if (!controller.signal.aborted) onAiTabChange?.(r);
        };
        setError(null);
        report({
            ...base,
            status: "loading",
            abort: () => controller.abort(),
        });
        try {
            // quotePath=false keeps non-ASCII paths unescaped, so the model
            // reports them the same way they appear in `status`.
            let diff = await runGitSimple(
                [
                    "-c",
                    "core.quotePath=false",
                    "diff",
                    ...(kind === "staged" ? ["--cached"] : []),
                ],
                repoPath,
            );
            if (untracked.length > 0) {
                diff +=
                    "\n" +
                    (await buildUntrackedDiff(
                        untracked,
                        aiReviewDiffLimit(aiConfig) - diff.length,
                        controller.signal,
                    ));
            }
            if (!diff.trim()) {
                throw new Error(`No ${kind} changes to review`);
            }
            const files =
                kind === "staged"
                    ? (status?.staged ?? []).map((f) => f.filename)
                    : [
                          ...(status?.modified ?? []).map((f) => f.filename),
                          ...untracked,
                      ];
            const { result, respondedModel } = await generateAiReview(
                diff,
                kind,
                files,
                aiConfig,
                controller.signal,
            );
            report({ ...base, status: "done", result, respondedModel, finishedAt: Date.now() });
        } catch (e) {
            report({ ...base, status: "error", error: String(e), finishedAt: Date.now() });
        }
    };

    const aiReviewTitle = (kind: AiReviewKind) =>
        aiIsConfigured(aiConfig)
            ? `Review all ${kind} changes with AI (${aiName})`
            : `Set ${aiName} API key in Settings`;

    // ── Render ────────────────────────────────────────────────────────────────

    if (loading) {
        return (
            <div className="flex items-center justify-center h-64 text-gray-500 text-sm">
                Loading...
            </div>
        );
    }

    const stagedFiles = status?.staged ?? [];
    const modifiedFiles = status?.modified ?? [];
    const untrackedFiles = status?.untracked ?? [];
    const unmergedFiles = status?.unmerged ?? [];
    const unstagedFiles = [...modifiedFiles, ...untrackedFiles];

    // LFS 계산
    const lockedSet = new Set(lfsLocks.map((l) => l.filename));

    return (
        <div className="flex flex-col h-full overflow-hidden">
            {/* ── Detached HEAD warning / rebase notice ── */}
            {headState?.kind === "detached" && (
                <div className="shrink-0 px-3 py-1.5 text-xs font-medium bg-orange-400 text-orange-950 border-b border-orange-500">
                    You are currently working on a detached HEAD.
                </div>
            )}
            {headState?.kind === "rebasing" && (
                <div className="shrink-0 px-3 py-1.5 text-xs font-medium bg-violet-300 text-violet-950 border-b border-violet-400">
                    {headState.detail ?? "Rebasing"}
                </div>
            )}

            {/* ── Sync Status (ahead/behind) ── */}
            {syncStatus && <SyncStatusBar syncStatus={syncStatus} />}

            {/* ── Error bar ── */}
            {error && (
                <div className="shrink-0 px-3 py-1.5 text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 border-b border-red-200 dark:border-red-800 flex justify-between">
                    <span>{error}</span>
                    <button
                        onClick={() => setError(null)}
                        className="ml-2 text-red-400 hover:text-red-600"
                    >
                        ✕
                    </button>
                </div>
            )}

            {/* ── Commit Message ── */}
            <div className="shrink-0 px-3 pt-2 pb-2 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 flex flex-col gap-1.5">
                <div className="text-xs font-medium text-gray-500 dark:text-gray-400">
                    Commit message
                </div>
                <textarea
                    value={commitMessage}
                    onChange={(e) => setCommitMessage(e.target.value)}
                    placeholder="Enter commit message..."
                    rows={3}
                    className="w-full px-2 py-1.5 text-xs border border-gray-300 dark:border-gray-600 rounded bg-white dark:bg-gray-850 resize-none focus:outline-none focus:ring-1 focus:ring-blue-500 dark:text-gray-200"
                />
                <div className="flex items-center justify-between gap-2">
                    {easyMode ? (
                        <span />
                    ) : (
                        <label className="flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-400 cursor-pointer select-none">
                        <input
                            type="checkbox"
                            tabIndex={-1}
                            checked={amend}
                            onChange={(e) =>
                                handleAmendToggle(e.target.checked)
                            }
                            className="w-3 h-3 accent-blue-600"
                        />
                        Amend Commit
                    </label>
                    )}
                    <div className="flex items-center gap-1.5">
                        {aiEnabled && (
                            <button
                                tabIndex={-1}
                                onClick={handleAiCommitMessage}
                                disabled={stagedFiles.length === 0}
                                title={
                                    aiIsConfigured(aiConfig)
                                        ? `Suggest commit messages with AI (${aiName})`
                                        : `Set ${aiName} API key in Settings`
                                }
                                className="px-2 py-1 text-xs border border-gray-300 dark:border-gray-600 rounded hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-40 whitespace-nowrap flex items-center gap-1"
                            >
                                <span>✦</span>
                                <span>AI commit message{aiBy}</span>
                            </button>
                        )}
                        {easyMode ? (
                            <button
                                onClick={handleEasyCommit}
                                disabled={
                                    selectedUnstaged.size === 0 ||
                                    !commitMessage.trim()
                                }
                                title="Fetch, commit the selected files and push"
                                className="min-w-[8rem] px-3 py-1 text-xs font-medium text-white bg-green-600 rounded hover:bg-green-700 disabled:opacity-40 whitespace-nowrap"
                            >
                                Easy Commit
                                {selectedUnstaged.size > 0
                                    ? ` (${selectedUnstaged.size})`
                                    : ""}
                            </button>
                        ) : (
                            <button
                            onClick={handleCommit}
                            disabled={
                                (stagedFiles.length === 0 && !amend) ||
                                !commitMessage.trim()
                            }
                            className="min-w-[8rem] px-3 py-1 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700 disabled:opacity-40 whitespace-nowrap"
                        >
                            {amend ? "Amend" : "Commit"}
                        </button>
                        )}
                    </div>
                </div>
            </div>

            {/* Easy mode hides staging: no staged list, no stage bar. */}
            {!easyMode && (
            <>
            {/* ── Staged files ── */}
            <div
                className="flex flex-col border-b border-gray-200 dark:border-gray-700 overflow-hidden"
                style={{ maxHeight: "40%" }}
            >
                <SectionHeader
                    label="Staged files"
                    count={stagedFiles.length}
                    aiReview={
                        aiEnabled
                            ? {
                                  onClick: () => handleAiReview("staged"),
                                  disabled: stagedFiles.length === 0,
                                  title: aiReviewTitle("staged"),
                                  label: `AI Review${aiBy}`,
                              }
                            : undefined
                    }
                />
                <div className="overflow-y-auto min-h-[2.5rem]">
                    {stagedFiles.length === 0 ? (
                        <div className="px-3 py-1.5 text-xs text-gray-400 italic">
                            No staged files
                        </div>
                    ) : (
                        stagedFiles.map((file) => (
                            <div key={file.filename} className="group">
                                <FileRow
                                    file={file}
                                    side="staged"
                                    isSelected={
                                        previewKey === `s:${file.filename}`
                                    }
                                    isLocked={lockedSet.has(file.filename)}
                                    onClick={() =>
                                        handleFileClick(file.filename, true)
                                    }
                                    onContextMenu={(e) =>
                                        handleStagedContextMenu(
                                            e,
                                            file.filename,
                                        )
                                    }
                                    actions={
                                        <button
                                            onClick={() =>
                                                handleUnstage([file.filename])
                                            }
                                            title="Unstage"
                                            className="px-1 text-gray-400 hover:text-red-500 dark:hover:text-red-400 text-xs font-bold"
                                        >
                                            −
                                        </button>
                                    }
                                />
                            </div>
                        ))
                    )}
                </div>
                <div className="h-2.5 shrink-0" />
            </div>

            {/* ── Stage bar: moves files between the lists around it (↑ stage
                 into the staged list above, ⇊ unstage into the list below) ── */}
            <div className="shrink-0 flex items-center justify-center gap-2 px-3 py-1 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800">
                <button
                    onClick={handleStageSelected}
                    disabled={selectedUnstaged.size === 0}
                    title={
                        selectedUnstaged.size > 0
                            ? `Stage ${selectedUnstaged.size} selected file(s)`
                            : "Select files below to stage"
                    }
                    className="px-6 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-600 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                    ↑ Stage Selected
                    {selectedUnstaged.size > 0
                        ? ` (${selectedUnstaged.size})`
                        : ""}
                </button>
                <button
                    onClick={handleStageAll}
                    disabled={unstagedFiles.length === 0}
                    title={
                        unstagedFiles.length > 0
                            ? `Stage all ${unstagedFiles.length} unstaged file(s)`
                            : "No unstaged changes"
                    }
                    className="px-6 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-600 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                    ⇈ Stage All
                    {unstagedFiles.length > 0
                        ? ` (${unstagedFiles.length})`
                        : ""}
                </button>
                {/* Divider, with extra space so Stage All and Unstage All are not mistaken */}
                <div className="w-px h-4 mx-4 bg-gray-300 dark:bg-gray-600" />
                <button
                    onClick={handleUnstageAll}
                    disabled={stagedFiles.length === 0}
                    title={
                        stagedFiles.length > 0
                            ? `Unstage all ${stagedFiles.length} staged file(s)`
                            : "No staged changes"
                    }
                    className="px-6 py-1 text-xs rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-600 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                    ⇊ Unstage All
                    {stagedFiles.length > 0
                        ? ` (${stagedFiles.length})`
                        : ""}
                </button>
            </div>

            </>
            )}

            {/* ── Unstaged files + Locked files ── */}
            <div className="flex-1 flex flex-col overflow-hidden">
                {/* ── Conflicts ── */}
                {unmergedFiles.length > 0 && (
                    <div
                        className="flex flex-col border-b border-gray-200 dark:border-gray-700 overflow-hidden"
                        style={{ maxHeight: "35%" }}
                    >
                        <SectionHeader
                            label="Conflicts"
                            count={unmergedFiles.length}
                            icon="⚠"
                            iconClass="text-amber-500"
                            extra={
                                mergeInfo && (
                                    <span className="ml-1 flex items-center gap-0.5 font-normal truncate">
                                        <span className="text-blue-500">
                                            OURS
                                        </span>
                                        <span className="text-gray-400">
                                            ({mergeInfo.ours})
                                        </span>
                                        <span className="text-gray-400 mx-0.5">
                                            /
                                        </span>
                                        <span className="text-gray-500">
                                            BASE
                                        </span>
                                        <span className="text-gray-400">
                                            ({mergeInfo.base})
                                        </span>
                                        <span className="text-gray-400 mx-0.5">
                                            /
                                        </span>
                                        <span className="text-orange-500">
                                            THEIRS
                                        </span>
                                        <span className="text-gray-400">
                                            ({mergeInfo.theirs})
                                        </span>
                                    </span>
                                )
                            }
                        />
                        <div className="overflow-y-auto min-h-[2.5rem]">
                            {unmergedFiles.map((file) => (
                                <div key={file.filename} className="group">
                                    <FileRow
                                        file={file}
                                        side="unstaged"
                                        isSelected={selectedConflicts.has(
                                            file.filename,
                                        )}
                                        onClick={(e) =>
                                            handleConflictClick(
                                                file.filename,
                                                e.ctrlKey || e.metaKey,
                                                e.shiftKey,
                                            )
                                        }
                                        onContextMenu={(e) =>
                                            handleConflictContextMenu(
                                                e,
                                                file.filename,
                                                file,
                                            )
                                        }
                                        actions={
                                            <>
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        onOpenMergeEditor?.(
                                                            file,
                                                        );
                                                    }}
                                                    title="Resolve conflict"
                                                    className="px-1.5 text-xs text-indigo-600 dark:text-indigo-400 hover:underline"
                                                >
                                                    Resolve
                                                </button>
                                                <button
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        runMergetool(repoPath, [
                                                            file.filename,
                                                        ]);
                                                    }}
                                                    title="Open in external merge tool"
                                                    className="px-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 text-xs"
                                                >
                                                    Ext.
                                                </button>
                                            </>
                                        }
                                    />
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                {/* ── Unstaged files ── */}
                <div
                    className={`flex flex-col overflow-hidden${hasLfsLockable && lfsLocks.length > 0 ? "" : " flex-1"}`}
                    style={
                        hasLfsLockable && lfsLocks.length > 0
                            ? { maxHeight: "60%" }
                            : undefined
                    }
                >
                    <SectionHeader
                        label="Unstaged files"
                        count={unstagedFiles.length}
                        aiReview={
                            aiEnabled
                                ? {
                                      onClick: () => handleAiReview("unstaged"),
                                      disabled: unstagedFiles.length === 0,
                                      title: aiReviewTitle("unstaged"),
                                      label: `AI Review${aiBy}`,
                                  }
                                : undefined
                        }
                    />

                    <div className="flex-1 overflow-y-auto min-h-[2.5rem]">
                        {unstagedFiles.length === 0 ? (
                            <div className="px-3 py-1.5 text-xs text-gray-400 italic">
                                No unstaged changes
                            </div>
                        ) : (
                            unstagedFiles.map((file) => {
                                const isLocked = lockedSet.has(file.filename);
                                return (
                                    <div key={file.filename} className="group">
                                        <FileRow
                                            file={file}
                                            side="unstaged"
                                            isSelected={selectedUnstaged.has(
                                                file.filename,
                                            )}
                                            isLocked={isLocked}
                                            onClick={(e) =>
                                                handleUnstagedClick(
                                                    file.filename,
                                                    e.ctrlKey || e.metaKey,
                                                    e.shiftKey,
                                                )
                                            }
                                            onContextMenu={(e) =>
                                                handleUnstagedContextMenu(
                                                    e,
                                                    file.filename,
                                                    file,
                                                    isLocked,
                                                )
                                            }
                                            actions={
                                                <>
                                                    {!easyMode && (
<button
                                                        onClick={() =>
                                                            handleStage([
                                                                file.filename,
                                                            ])
                                                        }
                                                        title="Stage"
                                                        className="px-1 text-gray-400 hover:text-green-600 dark:hover:text-green-400 text-xs font-bold"
                                                    >
                                                        +
                                                    </button>
)}
                                                    {file.unstaged_status !==
                                                        "Untracked" && (
                                                        <button
                                                            onClick={() =>
                                                                handleDiscard([
                                                                    file.filename,
                                                                ])
                                                            }
                                                            title="Discard"
                                                            className="px-1 text-gray-400 hover:text-red-500 dark:hover:text-red-400 text-xs"
                                                        >
                                                            ✕
                                                        </button>
                                                    )}
                                                </>
                                            }
                                        />
                                    </div>
                                );
                            })
                        )}
                    </div>
                </div>
                <div className="h-2.5 shrink-0" />

                {/* ── Locked files (LFS) ── */}
                {hasLfsLockable && lfsLocks.length > 0 && (
                    <div
                        className="flex flex-col overflow-hidden"
                        style={{ maxHeight: "40%" }}
                    >
                        <SectionHeader
                            label="Locked files"
                            count={lfsLocks.length}
                            action={{
                                label: "Show Locks",
                                onClick: handleShowLocks,
                            }}
                        />
                        <div className="overflow-y-auto min-h-[2.5rem]">
                            {lfsLocks.map((lock) => (
                                <div
                                    key={`locked:${lock.filename}`}
                                    className="group"
                                >
                                    <LockedOnlyRow
                                        lock={lock}
                                        onContextMenu={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            setCtxMenu({
                                                x: e.clientX,
                                                y: e.clientY,
                                                files: [lock.filename],
                                                isLocked: true,
                                                isModified: false,
                                                hasUntracked: false,
                                                hasUnmerged: false,
                                            });
                                        }}
                                    />
                                </div>
                            ))}
                        </div>
                    </div>
                )}
            </div>

            {/* ── Conflict Context Menu ── */}
            {conflictCtxMenu && (
                <ConflictCtxMenu
                    x={conflictCtxMenu.x}
                    y={conflictCtxMenu.y}
                    files={conflictCtxMenu.files}
                    singleFile={conflictCtxMenu.singleFile}
                    onClose={() => setConflictCtxMenu(null)}
                    onResolveOurs={(files) => handleResolveUsing("ours", files)}
                    onResolveTheirs={(files) =>
                        handleResolveUsing("theirs", files)
                    }
                    onMarkResolved={handleStage}
                    onOpenMergeEditor={
                        conflictCtxMenu.singleFile
                            ? () =>
                                  onOpenMergeEditor?.(
                                      conflictCtxMenu.singleFile!,
                                  )
                            : undefined
                    }
                    onMergetool={
                        conflictCtxMenu.singleFile
                            ? () =>
                                  runMergetool(repoPath, [
                                      conflictCtxMenu.singleFile!.filename,
                                  ])
                            : undefined
                    }
                />
            )}

            {/* ── Staged Context Menu ── */}
            {stagedCtxMenu && (
                <StagedCtxMenu
                    x={stagedCtxMenu.x}
                    y={stagedCtxMenu.y}
                    repoPath={repoPath}
                    files={stagedCtxMenu.files}
                    onClose={() => setStagedCtxMenu(null)}
                    onUnstage={handleUnstage}
                    onDiff={handleStagedDifftool}
                    onRefresh={fetchStatus}
                    onShowInWorkspaceFile={onShowInWorkspaceFile}
                    onShowInHistoryFile={onShowInHistoryFile}
                />
            )}

            {/* ── Context Menu ── */}
            {ctxMenu && (
                <UnstagedCtxMenu
                    x={ctxMenu.x}
                    y={ctxMenu.y}
                    repoPath={repoPath}
                    files={ctxMenu.files}
                    hasUntracked={ctxMenu.hasUntracked}
                    hasUnmerged={ctxMenu.hasUnmerged}
                    isLocked={ctxMenu.isLocked}
                    isModified={ctxMenu.isModified}
                    onClose={() => setCtxMenu(null)}
                    onStage={handleStage}
                    onRevert={handleDiscard}
                    onRefresh={fetchStatus}
                    onDiff={handleDifftool}
                    onDeleteFiles={handleDeleteFiles}
                    onUnlockLfs={() => handleUnlockLfs(ctxMenu.files[0])}
                    onShowInWorkspaceFile={onShowInWorkspaceFile}
                    onShowInHistoryFile={onShowInHistoryFile}
                    onResolveMerge={
                        ctxMenu.unmergedFile
                            ? () => onOpenMergeEditor?.(ctxMenu.unmergedFile!)
                            : undefined
                    }
                />
            )}

            {/* ── LFS Locks Modal ── */}
            {showLocksModal &&
                createPortal(
                    <>
                        <div
                            style={{
                                position: "fixed",
                                inset: 0,
                                zIndex: 9998,
                                background: "rgba(0,0,0,0.4)",
                            }}
                            onClick={() => setShowLocksModal(null)}
                        />
                        <div
                            style={{
                                position: "fixed",
                                top: "50%",
                                left: "50%",
                                transform: "translate(-50%, -50%)",
                                zIndex: 9999,
                                minWidth: 360,
                                maxWidth: 600,
                                maxHeight: "70vh",
                            }}
                            className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-xl flex flex-col"
                        >
                            <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 dark:border-gray-700">
                                <span className="text-sm font-semibold text-gray-700 dark:text-gray-200">
                                    LFS Locks
                                </span>
                                <button
                                    onClick={() => setShowLocksModal(null)}
                                    className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 text-lg leading-none"
                                >
                                    ×
                                </button>
                            </div>
                            <div className="overflow-y-auto p-4 flex-1">
                                {showLocksModal.loading ? (
                                    <p className="text-sm text-gray-500 dark:text-gray-400">
                                        Loading...
                                    </p>
                                ) : showLocksModal.locks.length === 0 ? (
                                    <p className="text-sm text-gray-500 dark:text-gray-400">
                                        No LFS locks found.
                                    </p>
                                ) : (
                                    <ul className="space-y-1">
                                        {showLocksModal.locks.map((l) => (
                                            <li
                                                key={l.lock_id || l.filename}
                                                className="text-xs font-mono text-gray-700 dark:text-gray-300 py-1 border-b border-gray-100 dark:border-gray-700 last:border-0"
                                            >
                                                <span className="font-medium">
                                                    {l.filename}
                                                </span>
                                                {l.owner && (
                                                    <span className="ml-2 text-gray-400">
                                                        (owner: {l.owner})
                                                    </span>
                                                )}
                                                {l.lock_id && (
                                                    <span className="ml-2 text-gray-400">
                                                        ID: {l.lock_id}
                                                    </span>
                                                )}
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </div>
                        </div>
                    </>,
                    document.body,
                )}
        </div>
    );
}
