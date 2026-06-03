// ingest-jobs.ts — run an ingest/refresh as a DETACHED background job (survives client
// disconnect / page refresh) and stream throttled progress into rag_sources.progress, which the
// admin UI polls via GET /admin/sources.
import { setSourceProgress, setSourceStatus } from "./db";
import { log } from "./log";
import type { ProgressCallback } from "./ingest";

// Throttled progress writer → rag_sources.progress. Terminal stages always flush.
export function dbProgress(source: string): ProgressCallback {
  let last = 0;
  return (stage, message, progress) => {
    log.debug("ingest.progress", { source, stage, message: message || undefined, pct: progress != null ? Math.round(progress * 100) : undefined });
    const terminal = stage === "DONE" || stage === "ERROR" || stage === "COMPLETE";
    const now = Date.now();
    if (!terminal && now - last < 800) return;
    last = now;
    setSourceProgress(source, { stage, message, pct: progress ?? null }).catch(() => {});
  };
}

export function startIngestJob(
  source: string,
  run: (onProgress: ProgressCallback) => Promise<{ success: boolean; chunks: number; error?: string }>,
): void {
  const onProgress = dbProgress(source);
  void (async () => {
    try {
      const r = await run(onProgress);
      if (!r.success) await setSourceStatus(source, "error");
      await setSourceProgress(source, r.success
        ? { stage: "DONE", message: `Embedded ${r.chunks} chunks`, pct: 1 }
        : { stage: "ERROR", message: r.error || "Failed", pct: null });
    } catch (err) {
      try {
        await setSourceStatus(source, "error");
        await setSourceProgress(source, { stage: "ERROR", message: err instanceof Error ? err.message : "Failed", pct: null });
      } catch { /* progress write is best-effort */ }
    }
  })();
}
