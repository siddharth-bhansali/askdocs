import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { dbReady, upsertSource, getSource, deleteSource, type RagSource } from "../db";
import { startIngestJob, dbProgress } from "../ingest-jobs";

// Exercises the detached background-job runner against the live DB (it writes progress/status to
// rag_sources). Skipped when no DB is configured.
const d = dbReady ? describe : describe.skip;

const SRC = "__test_ingest_jobs__";

// Poll until the source satisfies `pred` (or time out and return the last snapshot).
async function waitFor(pred: (s: RagSource | null) => boolean, ms = 2000): Promise<RagSource | null> {
  const deadline = Date.now() + ms;
  let s = await getSource(SRC);
  while (Date.now() < deadline && !pred(s)) {
    await Bun.sleep(20);
    s = await getSource(SRC);
  }
  return s;
}

d("ingest-jobs: background runner (T39)", () => {
  beforeAll(async () => {
    await upsertSource({ name: SRC, label: "Test", urls: [], status: "ingesting" });
  });
  afterAll(async () => {
    await deleteSource(SRC);
  });

  test("dbProgress flushes terminal stages to rag_sources.progress", async () => {
    dbProgress(SRC)("DONE", "all done", 1);
    const s = await waitFor((s) => s?.progress?.message === "all done");
    expect(s?.progress?.stage).toBe("DONE");
  });

  test("a successful job records DONE + chunk count", async () => {
    startIngestJob(SRC, async (onProgress) => {
      onProgress("EMBED", "embedding", 0.5);
      return { success: true, chunks: 7 };
    });
    const s = await waitFor((s) => (s?.progress?.message ?? "").includes("7"));
    expect(s?.progress?.stage).toBe("DONE");
  });

  test("a job that resolves unsuccessfully marks the source errored", async () => {
    startIngestJob(SRC, async () => ({ success: false, chunks: 0, error: "scrape failed" }));
    const s = await waitFor((s) => s?.status === "error");
    expect(s?.status).toBe("error");
    expect(s?.progress?.message).toContain("scrape failed");
  });

  test("a job whose runner throws is caught and marks the source errored", async () => {
    await upsertSource({ name: SRC, label: "Test", urls: [], status: "ingesting" });
    startIngestJob(SRC, async () => { throw new Error("boom"); });
    const s = await waitFor((s) => s?.status === "error" && (s?.progress?.message ?? "").includes("boom"));
    expect(s?.status).toBe("error");
    expect(s?.progress?.message).toContain("boom");
  });
});
