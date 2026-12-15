import { useEffect, useState } from "react";
import { AiElapsed } from "./AiElapsed";

// Fast operations finish well under this, so the overlay never flashes for them.
const SHOW_DELAY_MS = 300;

// Covers a repo's area while a long git operation (e.g. commit) runs.
// It blocks mouse input immediately but only becomes visible after a short
// delay; keyboard shortcuts are guarded by the handlers themselves.
export function BusyOverlay({ label, at }: { label: string; at: number }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    // Drop focus so typing cannot reach an input under the overlay
    // (e.g. editing the commit message that is about to be cleared).
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    const id = window.setTimeout(() => setVisible(true), SHOW_DELAY_MS);
    return () => window.clearTimeout(id);
  }, []);

  return (
    <div
      className={`absolute inset-0 z-50 flex items-center justify-center cursor-wait transition-opacity duration-150 ${
        visible ? "opacity-100 bg-white/60 dark:bg-gray-900/60" : "opacity-0"
      }`}
      aria-busy="true"
      role="status"
    >
      {visible && (
        <div className="px-5 py-3 rounded-lg shadow-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 flex items-center gap-3 text-sm text-gray-800 dark:text-gray-200">
          <span className="w-4 h-4 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
          <span className="font-medium">{label}</span>
          <span className="text-gray-500 dark:text-gray-400 tabular-nums">
            <AiElapsed at={at} />
          </span>
        </div>
      )}
    </div>
  );
}
