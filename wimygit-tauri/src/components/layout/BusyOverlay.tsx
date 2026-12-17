import { useEffect, useState } from "react";
import { AiElapsed } from "./AiElapsed";

// Fast operations finish well under this, so the overlay never flashes for them.
const SHOW_DELAY_MS = 300;

/** One line of a multi-step operation shown in the overlay. */
export interface BusyStep {
  /** Text to show, e.g. "Fetching..." while running, "Fetch" otherwise. */
  text: string;
  state: "pending" | "running" | "done" | "failed";
}

function StepIcon({ state }: { state: BusyStep["state"] }) {
  if (state === "running") {
    return <span className="w-3.5 h-3.5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />;
  }
  if (state === "done") {
    return <span className="w-3.5 text-center font-bold text-green-600 dark:text-green-400">✓</span>;
  }
  if (state === "failed") {
    return <span className="w-3.5 text-center font-bold text-red-600 dark:text-red-400">✗</span>;
  }
  return <span className="w-3.5 h-3.5 rounded-full border border-gray-300 dark:border-gray-600" />;
}

// Covers a repo's area while a long git operation (e.g. commit) runs.
// It blocks mouse input immediately but only becomes visible after a short
// delay; keyboard shortcuts are guarded by the handlers themselves.
// With `steps`, it lists them under the label, one line per step.
export function BusyOverlay({ label, at, steps }: { label: string; at: number; steps?: BusyStep[] }) {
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
      {visible && !steps && (
        <div className="px-5 py-3 rounded-lg shadow-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 flex items-center gap-3 text-sm text-gray-800 dark:text-gray-200">
          <span className="w-4 h-4 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
          <span className="font-medium">{label}</span>
          <span className="text-gray-500 dark:text-gray-400 tabular-nums">
            <AiElapsed at={at} />
          </span>
        </div>
      )}
      {visible && steps && (
        <div className="min-w-[14rem] px-5 py-3 rounded-lg shadow-lg bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 flex flex-col gap-2 text-sm text-gray-800 dark:text-gray-200">
          <div className="flex items-center justify-between gap-4">
            <span className="font-medium">{label}</span>
            <span className="text-gray-500 dark:text-gray-400 tabular-nums">
              <AiElapsed at={at} />
            </span>
          </div>
          {steps.map((s, i) => (
            <div
              key={i}
              className={`flex items-center gap-2 ${
                s.state === "pending"
                  ? "text-gray-400 dark:text-gray-500"
                  : s.state === "failed"
                    ? "text-red-600 dark:text-red-400"
                    : ""
              }`}
            >
              <StepIcon state={s.state} />
              <span>{s.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
