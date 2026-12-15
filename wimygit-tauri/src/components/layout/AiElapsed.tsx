import { useEffect, useState } from "react";

// "3s", "1m 2s"
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

// Shows "(3s…)" ticking every second while the request runs,
// then "(1m 5s)" once it has finished.
export function AiElapsed({ at, finishedAt }: { at: number; finishedAt?: number }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (finishedAt !== undefined) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [finishedAt]);

  return finishedAt !== undefined ? (
    <>({formatDuration(finishedAt - at)})</>
  ) : (
    <>({formatDuration(now - at)}…)</>
  );
}
