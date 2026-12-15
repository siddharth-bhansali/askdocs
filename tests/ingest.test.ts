import { describe, expect, test, afterAll } from "bun:test";
import {
  handleCrawlRequest, refreshRag, unionUrls, extractText, chunkText,
  ingestPipeline, setEmbedderForTests, setBrowserLauncherForTests,
} from "../ingest";
import {
  upsertSource, upsertPage, getSource, getContextChunks, deleteSource,
  countPages, getPagesForSource, EMBED_DIM,
} from "../db";

const HAS_DB = !!process.env.DATABASE_URL;
const d = HAS_DB ? describe : describe.skip;

describe("ingest: unionUrls (append-ingest grows the refresh set)", () => {
  test("de-dupes and preserves first-seen order", () => {
    expect(unionUrls(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
  });
  test("handles missing sides", () => {
    expect(unionUrls(undefined, ["a"])).toEqual(["a"]);
    expect(unionUrls(["a"], [])).toEqual(["a"]);
    expect(unionUrls(undefined, undefined)).toEqual([]);
  });
});

describe("ingest: extractText (pure)", () => {
  test("HTML: drops script/style/nav/footer and collapses whitespace", () => {
    const html = `<html><head><style>.x{}</style></head><body><nav>menu</nav>` +
      `<main>Hello   world<script>bad()</script></main><footer>foot</footer></body></html>`;
    const t = extractText(html, "html");
    expect(t).toContain("Hello world");
    expect(t).not.toContain("bad()");
    expect(t).not.toContain("menu");
    expect(t).not.toContain("foot");
  });

  test("Markdown/MDX (T18): strips frontmatter, import/export, and JSX tags", () => {
    const mdx = `---\ntitle: Hi\nslug: x\n---\nimport Foo from './foo'\nexport const y = 1\n\n` +
      `# Heading\n\n<Callout type="info">Note</Callout>\n\nReal content here.`;
    const t = extractText(mdx, "mdx");
    expect(t).not.toContain("title: Hi");
    expect(t).not.toContain("import Foo");
    expect(t).not.toContain("export const");
    expect(t).not.toContain("<Callout");
    expect(t).toContain("Heading");
    expect(t).toContain("Real content here.");
  });

  test("Markdown/MDX: keeps code generics + prose starting with import/export (review fix)", () => {
    const mdx = "Intro.\n\n```ts\nconst m = new Map<string, number>();\nfunction id<T>(x: T) {}\n```\n\n" +
      "import statements are common in ES modules.\nexport your data regularly.";
    const t = extractText(mdx, "mdx");
    expect(t).toContain("Map<string, number>"); // generic inside a code fence survives
    expect(t).toContain("id<T>");                // generic inside a code fence survives
    expect(t).toContain("import statements are common"); // prose line kept (not an ESM import)
    expect(t).toContain("export your data regularly");   // prose line kept (not an ESM export)
  });
});

describe("ingest: chunkText (pure)", () => {
  test("splits into overlapping chunks, dropping tiny tails", () => {
    const chunks = chunkText("x".repeat(3000), 1200, 150);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].length).toBe(1200);
    expect(chunks.every((c) => c.length >= 300)).toBe(true);
  });
  test("short text yields no chunks", () => {
    expect(chunkText("short", 1200, 150)).toEqual([]);
  });
});

describe("ingest: handleCrawlRequest", () => {
  const run = async (url: string, type = "document") => {
    let outcome = "";
    await handleCrawlRequest({
      url: () => url,
      resourceType: () => type as any,
      abort: async () => { outcome = "abort"; },
      continue: async () => { outcome = "continue"; },
    }, async (u) => (u.includes("internal") ? "blocked" : null));
    return outcome;
  };
  test("aborts internal addresses and heavy assets, continues the rest", async () => {
    expect(await run("https://docs.test/")).toBe("continue");
    expect(await run("http://internal/")).toBe("abort");
    expect(await run("http://internal/api", "xhr")).toBe("abort");
    expect(await run("https://docs.test/a.png", "image")).toBe("abort");
  });
});

describe("ingest: refreshRag guard", () => {
  test("fails fast when a source has no stored URLs (no scrape/embed)", async () => {
    const r = await refreshRag("__no_such_source__");
    expect(r.success).toBe(false);
    expect(r.chunks).toBe(0);
    expect(r.error).toContain("No stored URLs");
  });
});

d("ingest: ingestPipeline re-extract path (scrape skipped, embedder mocked)", () => {
  const SRC = "__test_ingest_pipeline__";

  afterAll(async () => {
    setEmbedderForTests(null);
    await deleteSource(SRC);
  });

  test("rebuilds rag_chunks from stored pages without scraping or real embeddings", async () => {
    // Deterministic fake embedder: text i -> vector v[j] = ((i+j) % 5) / 5.
    setEmbedderForTests(async (texts: string[]) =>
      texts.map((_t, i) => Array.from({ length: EMBED_DIM }, (_v, j) => ((i + j) % 5) / 5)),
    );

    await upsertSource({ name: SRC, label: "Test", status: "empty" });
    await upsertPage(SRC, "https://x/a", "<main>" + "alpha ".repeat(80) + "</main>", "html");
    await upsertPage(SRC, "https://x/b", "<main>" + "bravo ".repeat(80) + "</main>", "html");

    // No urls -> skip scrape; re-extract from the two stored pages.
    const res = await ingestPipeline({ name: SRC, onProgress: () => {} });
    expect(res.success).toBe(true);
    expect(res.chunks).toBeGreaterThanOrEqual(2);

    const src = await getSource(SRC);
    expect(src!.status).toBe("ready");
    expect(src!.chunkCount).toBe(res.chunks);

    // The chunk matching the query vector (i=0 pattern) comes back nearest.
    const hits = await getContextChunks(SRC, Array.from({ length: EMBED_DIM }, (_v, j) => (j % 5) / 5), 3);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].distance).toBeLessThan(0.01);
  });
});

d("ingest: ingestPipeline scrape path (fake browser + embedder)", () => {
  const SRC = "__test_ingest_scrape__";
  const SRC_CAP = "__test_ingest_cap__";

  // A tiny two-page in-scope site plus one off-domain link that must NOT be followed.
  const PAGES: Record<string, { html: string; links: string[] }> = {
    "https://docs.test/guide": {
      html: "<html><body><nav>nav</nav><main>" + "Alpha content about widgets. ".repeat(20) + "</main></body></html>",
      links: ["https://docs.test/guide/intro", "https://elsewhere.com/off"],
    },
    "https://docs.test/guide/intro": {
      html: "<html><body><main>" + "Bravo intro to widgets. ".repeat(24) + "</main></body></html>",
      links: ["https://docs.test/guide"], // back-link (already visited)
    },
  };
  const fakeBrowser = {
    newPage: async () => {
      let cur = "";
      return {
        setDefaultNavigationTimeout: () => {},
        setRequestInterception: async () => {},
        on: () => {},
        goto: async (u: string) => { cur = u; },
        waitForSelector: async () => {},
        content: async () => PAGES[cur]?.html ?? "<html><body></body></html>",
        evaluate: async () => PAGES[cur]?.links ?? [],
        close: async () => {},
      };
    },
    close: async () => {},
  };
  const fakeEmbedder = async (texts: string[]) =>
    texts.map((_t, i) => Array.from({ length: EMBED_DIM }, (_v, j) => ((i + j) % 5) / 5));

  afterAll(async () => {
    setBrowserLauncherForTests(null);
    setEmbedderForTests(null);
    await deleteSource(SRC);
    await deleteSource(SRC_CAP);
  });

  test("crawls in-scope pages, skips off-domain, stores them, and builds chunks", async () => {
    setBrowserLauncherForTests(() => Promise.resolve(fakeBrowser as any));
    setEmbedderForTests(fakeEmbedder);

    const res = await ingestPipeline({ name: SRC, urls: ["https://docs.test/guide"], onProgress: () => {} });
    expect(res.success).toBe(true);
    expect(res.chunks).toBeGreaterThanOrEqual(2);

    // Both in-scope pages crawled; the elsewhere.com link was filtered out by scope.
    expect(await countPages(SRC)).toBe(2);
    expect((await getPagesForSource(SRC)).map((p) => p.url).sort()).toEqual([
      "https://docs.test/guide",
      "https://docs.test/guide/intro",
    ]);
    expect((await getSource(SRC))!.status).toBe("ready");
  });

  test("maxPages cap stops the crawl early", async () => {
    setBrowserLauncherForTests(() => Promise.resolve(fakeBrowser as any));
    setEmbedderForTests(fakeEmbedder);

    await ingestPipeline({ name: SRC_CAP, urls: ["https://docs.test/guide"], maxPages: 1, forceReplace: true, onProgress: () => {} });
    expect(await countPages(SRC_CAP)).toBe(1);
  });
});
