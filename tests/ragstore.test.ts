import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import {
  initDb, assertEmbedDim, sql,
  upsertSource, getSource, getSourceUrls, listSources, setSourceStatus, deleteSource,
  insertChunks, replaceChunks, getContextChunks, toPgVector,
  upsertPage, getPagesForSource, countPages,
  EMBED_DIM,
  type NewChunk,
} from "../db";

// Exercises the T31/T32 pgvector data layer against the live DATABASE_URL (the Docker
// pgvector container). Skipped when no DB is configured.
const HAS_DB = !!process.env.DATABASE_URL;
const d = HAS_DB ? describe : describe.skip;

const SRC = "__test_ragstore__";

const vec = (pattern: (i: number) => number): number[] =>
  Array.from({ length: EMBED_DIM }, (_, i) => pattern(i));
const vecA = vec((i) => (i % 3 === 0 ? 1 : 0)); // non-overlapping with vecB -> orthogonal
const vecB = vec((i) => (i % 3 === 1 ? 1 : 0));

d("db: pgvector RAG store (T31/T32)", () => {
  beforeAll(async () => {
    await initDb();          // idempotent — creates the extension + rag tables + HNSW index
    await deleteSource(SRC); // clean slate from any prior run
  });
  afterAll(async () => {
    await deleteSource(SRC); // leave no test rows behind (don't sql.end — shared across files)
  });

  test("toPgVector builds a bracketed literal", () => {
    expect(toPgVector([0.5, 1, 2])).toBe("[0.5,1,2]");
  });

  test("upsertSource + getSource round-trips urls/config/status", async () => {
    await upsertSource({
      name: SRC,
      label: "Test Source",
      urls: ["https://example.com/a", "https://example.com/b"],
      config: { playground: { enabled: true, head: "<x>" }, suggestions: [{ label: "L", prompt: "P" }] },
      status: "ready",
    });
    const s = await getSource(SRC);
    expect(s).not.toBeNull();
    expect(s!.label).toBe("Test Source");
    expect(s!.urls).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(s!.config.playground?.enabled).toBe(true);
    expect(s!.config.suggestions?.[0].prompt).toBe("P");
    expect(await getSourceUrls(SRC)).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect((await listSources()).some((x) => x.name === SRC)).toBe(true);
  });

  test("setSourceStatus updates status and chunk_count", async () => {
    await setSourceStatus(SRC, "ingesting");
    expect((await getSource(SRC))!.status).toBe("ingesting");
    await setSourceStatus(SRC, "ready", 2);
    const s = await getSource(SRC);
    expect(s!.status).toBe("ready");
    expect(s!.chunkCount).toBe(2);
  });

  test("insertChunks + getContextChunks ranks the nearest chunk first", async () => {
    const chunks: NewChunk[] = [
      { url: "u/a", chunkIndex: 0, text: "alpha", embedding: vecA },
      { url: "u/b", chunkIndex: 1, text: "bravo", embedding: vecB },
    ];
    expect(await insertChunks(SRC, chunks)).toBe(2);

    const res = await getContextChunks(SRC, vecA, 2);
    expect(res.map((r) => r.text)).toEqual(["alpha", "bravo"]);
    expect(res[0].distance).toBeLessThan(0.01);            // identical direction -> ~0
    expect(res[1].distance).toBeGreaterThan(res[0].distance); // orthogonal -> larger
  });

  test("a small source still fills the limit when another source dominates the index", async () => {
    const BIG = "__test_ragstore_big__", SMALL = "__test_ragstore_small__";
    try {
      await upsertSource({ name: BIG });
      await upsertSource({ name: SMALL });
      const near = (n: number) => vecA.map((v, i) => v + (i === n ? 0.5 : 0));
      const far = (n: number) => vecB.map((v, i) => v + (i === n ? 0.5 : 0));
      await insertChunks(BIG, Array.from({ length: 300 }, (_, n) => ({ url: null, chunkIndex: n, text: `big${n}`, embedding: near(n) })));
      await insertChunks(SMALL, Array.from({ length: 5 }, (_, n) => ({ url: null, chunkIndex: n, text: `small${n}`, embedding: far(n) })));
      const hits = await getContextChunks(SMALL, vecA, 5);
      expect(hits.map((h) => h.text).sort()).toEqual(["small0", "small1", "small2", "small3", "small4"]);
    } finally {
      await deleteSource(BIG);
      await deleteSource(SMALL);
    }
  });

  test("assertEmbedDim accepts the real column size and rejects a mismatch", async () => {
    await assertEmbedDim();
    await expect(assertEmbedDim(EMBED_DIM + 1)).rejects.toThrow("EMBED_DIM");
  });

  test("replaceChunks swaps chunks atomically and updates chunk_count", async () => {
    const fresh: NewChunk[] = [{ url: "u/c", chunkIndex: 0, text: "charlie", embedding: vecB }];
    expect(await replaceChunks(SRC, fresh)).toBe(1);

    expect((await getContextChunks(SRC, vecB, 5)).map((r) => r.text)).toEqual(["charlie"]);
    expect((await getSource(SRC))!.chunkCount).toBe(1);
  });

  test("upsertPage stores raw pages and re-scraping overwrites in place", async () => {
    await upsertPage(SRC, "https://example.com/p1", "<h1>v1</h1>", "html");
    await upsertPage(SRC, "https://example.com/p2", "# md", "md");
    expect(await countPages(SRC)).toBe(2);

    // Re-scrape p1 -> upsert (no duplicate row), raw replaced.
    await upsertPage(SRC, "https://example.com/p1", "<h1>v2</h1>", "html");
    expect(await countPages(SRC)).toBe(2);

    const pages = await getPagesForSource(SRC);
    expect(pages.map((p) => p.url)).toEqual([
      "https://example.com/p1",
      "https://example.com/p2",
    ]);
    expect(pages[0].raw).toBe("<h1>v2</h1>");
    expect(pages[1].contentType).toBe("md");
  });

  test("deleteSource cascades to chunks AND pages", async () => {
    expect(await deleteSource(SRC)).toBe(true);
    expect(await getSource(SRC)).toBeNull();
    const chunkRows = await sql!`SELECT count(*)::int AS n FROM rag_chunks WHERE source = ${SRC}`;
    expect(chunkRows[0].n).toBe(0);
    expect(await countPages(SRC)).toBe(0); // pages cascaded too
    expect((await listSources()).some((x) => x.name === SRC)).toBe(false);
  });
});
