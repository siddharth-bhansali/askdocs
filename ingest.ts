// ingest.ts — Scrape (Puppeteer) → rag_pages → extract → chunk → embed → rag_chunks.
// All RAG data lives in Postgres/pgvector (no folders, no LanceDB). Raw scraped pages are
// kept in rag_pages so extraction/chunking can be re-run without re-crawling.
import "dotenv/config";
import { load } from "cheerio";
import OpenAI from "openai";
import puppeteer, { type Browser, type HTTPRequest } from "puppeteer";
import { normalizeRagName } from "./rag-config";
import { createRequestGuard } from "./ssrf";
import {
  getSource, upsertSource, setSourceStatus, deleteSource, getSourceUrls,
  upsertPage, getPagesForSource, deletePagesForSource,
  replaceChunks, pruneAllRagData,
  EMBED_MODEL, EMBED_DIM,
  type NewChunk,
} from "./db";
import { log } from "./log";

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const BATCH_SIZE = 500;        // chunks per OpenAI embedding call
const CONCURRENCY = 10;        // parallel browser pages
const MIN_DOC_CHARS = 200;     // skip pages shorter than this
const MIN_CHUNK_CHARS = 300;
const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 150;
const DEFAULT_MAX_PAGES = 500; // crawl safety cap (T17) — prevents runaway crawls

export type ProgressCallback = (stage: string, message: string, progress?: number) => void;

let lastWasProgress = false;
const consoleProgress: ProgressCallback = (stage, message, progress) => {
  if (progress !== undefined) {
    const barWidth = 30;
    const filled = Math.round(progress * barWidth);
    const bar = "█".repeat(filled) + "░".repeat(barWidth - filled);
    process.stdout.write(`\r[${stage}] ${bar} ${(progress * 100).toFixed(1)}% - ${message}`);
    lastWasProgress = true;
  } else {
    if (lastWasProgress) { console.log(); lastWasProgress = false; }
    console.log(`[${stage}] ${message}`);
  }
};

// De-duplicated union of two URL lists, preserving first-seen order.
export function unionUrls(existing: string[] = [], incoming: string[] = []): string[] {
  return Array.from(new Set([...existing, ...incoming]));
}

/* -------------------------------------------------------
 * Extract — pure: raw page content -> plain text
 * ------------------------------------------------------- */

// Strip MDX/Markdown noise that pollutes retrieval: YAML frontmatter, real ESM import/export
// statements, and JSX tags (T18). Code (fenced + inline) is left untouched so generics/
// operators/code samples (e.g. Array<string>, a<b) survive into the embeddings.
export function extractMarkdown(raw: string): string {
  const stripProse = (t: string): string =>
    t
      .replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n/, "")                              // YAML frontmatter
      .replace(/^[ \t]*import\s+[^\n]*\bfrom\b\s*['"][^'"]*['"];?[ \t]*$/gm, "")          // import … from '…'
      .replace(/^[ \t]*export\s+(?:default|const|let|var|function|class|async|\{|\*)[^\n]*$/gm, "") // export decls
      .replace(/<\/?[A-Za-z][^>]*>/g, " ");                                              // JSX/HTML tags

  // Split into prose (even indices) and code (odd indices); only strip prose.
  const parts = raw.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  const out = parts.map((seg, i) => (i % 2 === 1 ? seg : stripProse(seg))).join("");
  return out.replace(/\s+/g, " ").trim();
}

export function extractHtml(raw: string): string {
  const $ = load(raw);
  $("script, style, nav, footer, header, aside").remove();
  return $("main, article, body").text().replace(/\s+/g, " ").trim();
}

export function extractText(raw: string, contentType = "html"): string {
  return contentType === "md" || contentType === "mdx" ? extractMarkdown(raw) : extractHtml(raw);
}

/* -------------------------------------------------------
 * Chunk — pure: text -> overlapping chunks
 * ------------------------------------------------------- */
export function chunkText(text: string, chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  const chunks: string[] = [];
  const step = Math.max(1, chunkSize - overlap);
  for (let j = 0; j < text.length; j += step) {
    const chunk = text.slice(j, j + chunkSize);
    if (chunk.length < MIN_CHUNK_CHARS) continue;
    chunks.push(chunk);
  }
  return chunks;
}

/* -------------------------------------------------------
 * Scrape with Puppeteer — crawl within scope, upsert each page into rag_pages
 * ------------------------------------------------------- */
const defaultLaunchBrowser = (): Promise<Browser> =>
  puppeteer.launch({ headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
let launchBrowser = defaultLaunchBrowser;
// Test seam: inject a fake browser launcher (pass null to restore the real one).
export function setBrowserLauncherForTests(fn: (() => Promise<Browser>) | null): void {
  launchBrowser = fn ?? defaultLaunchBrowser;
}

// Decide one intercepted browser request: drop heavy assets, refuse internal addresses (SSRF),
// allow the rest. Puppeteer re-emits each redirect hop as a new request, so a public page that
// redirects to an internal address is stopped here.
export async function handleCrawlRequest(
  req: Pick<HTTPRequest, "url" | "resourceType" | "abort" | "continue">,
  guard: (url: string) => Promise<string | null>,
): Promise<void> {
  try {
    if (["image", "font", "media"].includes(req.resourceType())) return await req.abort();
    const reason = await guard(req.url());
    if (reason) {
      log.warn("ingest.request_blocked", { url: req.url(), reason });
      return await req.abort("blockedbyclient");
    }
    await req.continue();
  } catch { /* page closed while we were deciding */ }
}

export async function scrapeWithPuppeteer(
  url: string,
  source: string,
  onProgress: ProgressCallback = consoleProgress,
  maxPages: number = DEFAULT_MAX_PAGES,
): Promise<number> {
  onProgress("SCRAPE", `Starting Puppeteer for ${url} (max ${maxPages} pages)`);

  const baseUrl = new URL(url);
  const domain = baseUrl.hostname;
  const basePath = baseUrl.pathname;
  const scopePrefix = basePath.split("/").slice(0, 3).join("/");

  const guard = createRequestGuard();
  const visited = new Set<string>();
  const norm = (u: URL) => `${u.origin}${u.pathname.replace(/\/+$/, "") || "/"}`;

  const toVisit: string[] = [norm(baseUrl)];
  let savedCount = 0;

  let browser: Browser | undefined;
  try {
    browser = await launchBrowser();
    onProgress("SCRAPE", "Browser launched, starting crawl...");

    while (toVisit.length > 0 && savedCount < maxPages) {
      const batch = toVisit.splice(0, CONCURRENCY);

      await Promise.all(batch.map(async (pageUrl) => {
        if (visited.has(pageUrl) || savedCount >= maxPages) return;
        visited.add(pageUrl);

        const page = await browser!.newPage();
        try {
          await page.setDefaultNavigationTimeout(30000);
          await page.setRequestInterception(true);
          page.on("request", (req) => void handleCrawlRequest(req, guard));

          await page.goto(pageUrl, { waitUntil: "networkidle2" });
          await page.waitForSelector("body", { timeout: 5000 }).catch(() => {});

          const html = await page.content();
          await upsertPage(source, pageUrl, html, "html");
          savedCount++;

          const links: string[] = await page.evaluate(() =>
            Array.from(document.querySelectorAll("a[href]"))
              .map((a) => (a as HTMLAnchorElement).href)
              .filter((href) => href.startsWith("http")),
          );

          for (const link of links) {
            try {
              const linkUrl = new URL(link);
              linkUrl.hash = "";
              const normalized = norm(linkUrl);
              if (
                linkUrl.hostname === domain &&
                linkUrl.pathname.startsWith(scopePrefix) &&
                !visited.has(normalized) &&
                !toVisit.includes(normalized)
              ) {
                toVisit.push(normalized);
              }
            } catch { /* invalid URL */ }
          }
        } catch { /* page load error — skip */ } finally {
          await page.close();
        }
      }));

      onProgress("SCRAPE", `Scraped ${savedCount} pages, ${toVisit.length} in queue`);
    }

    if (savedCount >= maxPages) onProgress("SCRAPE", `Reached max-pages cap (${maxPages}); stopping crawl.`);
    onProgress("SCRAPE", `Puppeteer completed: ${savedCount} pages saved`);
    return savedCount;
  } catch (err) {
    onProgress("SCRAPE", `Puppeteer error: ${err instanceof Error ? err.message : "Unknown error"}`);
    return savedCount;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

/* -------------------------------------------------------
 * Embed — batch texts through OpenAI (overridable for tests)
 * ------------------------------------------------------- */
async function defaultEmbedTexts(texts: string[], onProgress: ProgressCallback): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const emb = await client.embeddings.create({ model: EMBED_MODEL, dimensions: EMBED_DIM, input: batch });
    for (const d of emb.data) out.push(d.embedding as number[]);
    const done = Math.min(i + batch.length, texts.length);
    onProgress("EMBED", `Embedded ${done}/${texts.length}`, done / texts.length);
  }
  return out;
}
let embedTexts = defaultEmbedTexts;
// Test seam: inject a fake embedder (pass null to restore the real one).
export function setEmbedderForTests(fn: typeof defaultEmbedTexts | null): void {
  embedTexts = fn ?? defaultEmbedTexts;
}

/* -------------------------------------------------------
 * Full pipeline
 * ------------------------------------------------------- */
export interface IngestOptions {
  urls?: string[];        // if provided, (re-)scrape these into rag_pages first
  name: string;           // RAG source name
  forceReplace?: boolean; // if true, wipe the source's pages first for a clean re-crawl
  maxPages?: number;      // crawl cap per URL (defaults to DEFAULT_MAX_PAGES)
  onProgress?: ProgressCallback;
}

export async function ingestPipeline(options: IngestOptions): Promise<{
  success: boolean;
  chunks: number;
  error?: string;
}> {
  const { urls, name, forceReplace = false, maxPages = DEFAULT_MAX_PAGES, onProgress = consoleProgress } = options;
  const source = normalizeRagName(name);
  const startedAt = Date.now();

  try {
    onProgress("INIT", `Starting ingest for: ${name}`);
    log.info("ingest.start", { source, urls: urls?.length ?? 0, forceReplace });

    // Ensure the source row exists; merge URLs (or replace on forceReplace); mark ingesting.
    const existing = await getSource(source);
    const mergedUrls = forceReplace ? (urls ?? existing?.urls ?? []) : unionUrls(existing?.urls, urls);
    await upsertSource({
      name: source,
      label: existing?.label || name,
      urls: mergedUrls,
      config: existing?.config,
      status: "ingesting",
      chunkCount: existing?.chunkCount ?? 0,
    });

    if (forceReplace) await deletePagesForSource(source);

    // 1. Scrape → rag_pages (skip if no URLs — re-extract from stored pages instead).
    if (urls && urls.length > 0) {
      for (let i = 0; i < urls.length; i++) {
        onProgress("INIT", `URL ${i + 1}/${urls.length}: ${urls[i]}`);
        await scrapeWithPuppeteer(urls[i], source, onProgress, maxPages);
      }
    } else {
      onProgress("SCRAPE", "No URLs provided — re-extracting from stored pages.");
    }

    // 2. Load all current pages for the source.
    const pages = await getPagesForSource(source);
    if (pages.length === 0) {
      await setSourceStatus(source, "error");
      return { success: false, chunks: 0, error: `No pages for "${source}" — scraping produced nothing (provide URLs).` };
    }

    // 3. Extract + 4. Chunk (in memory). Full rebuild from the current page set.
    onProgress("EXTRACT", `Extracting + chunking ${pages.length} pages...`);
    const pending: { url: string; chunkIndex: number; text: string }[] = [];
    for (const p of pages) {
      const text = extractText(p.raw, p.contentType);
      if (text.length < MIN_DOC_CHARS) continue;
      chunkText(text).forEach((t, idx) => pending.push({ url: p.url, chunkIndex: idx, text: t }));
    }
    if (pending.length === 0) {
      await setSourceStatus(source, "error");
      return { success: false, chunks: 0, error: "No chunks produced (pages too short after extraction)." };
    }

    // 5. Embed.
    onProgress("EMBED", `Embedding ${pending.length} chunks...`);
    const embeddings = await embedTexts(pending.map((p) => p.text), onProgress);
    const chunks: NewChunk[] = pending.map((p, i) => ({
      url: p.url, chunkIndex: p.chunkIndex, text: p.text, embedding: embeddings[i],
    }));

    // 6. Store atomically (replaceChunks sets chunk_count + status='ready').
    const n = await replaceChunks(source, chunks);
    const ms = Date.now() - startedAt;
    onProgress("DONE", `✔ Ingest complete! ${n} chunks for "${source}".`);
    log.info("ingest.complete", { source, pages: pages.length, chunks: n, ms });
    return { success: true, chunks: n };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    onProgress("ERROR", message);
    log.error("ingest.failed", { source, ms: Date.now() - startedAt, err: message });
    await setSourceStatus(source, "error").catch(() => {});
    return { success: false, chunks: 0, error: message };
  }
}

/* -------------------------------------------------------
 * Remove a RAG (CASCADE wipes its pages + chunks)
 * ------------------------------------------------------- */
export async function removeRag(name: string): Promise<boolean> {
  const source = normalizeRagName(name);
  const ok = await deleteSource(source);
  log.info("rag.removed", { source, found: ok });
  return ok;
}

/* -------------------------------------------------------
 * Refresh a RAG by full replace (re-scrape from stored URLs)
 * ------------------------------------------------------- */
export async function refreshRag(
  name: string,
  providedUrls?: string[],
  onProgress: ProgressCallback = consoleProgress,
): Promise<{ success: boolean; chunks: number; error?: string }> {
  const source = normalizeRagName(name);
  const stored = await getSourceUrls(source);
  const urls = providedUrls && providedUrls.length > 0 ? providedUrls : stored;

  if (!urls || urls.length === 0) {
    const msg = `No stored URLs for "${name}". Add the source with at least one URL from the admin panel before refreshing.`;
    onProgress("ERROR", msg);
    return { success: false, chunks: 0, error: msg };
  }

  onProgress("INIT", `Refreshing "${name}" from ${urls.length} URL(s): ${urls.join(", ")}`);
  return ingestPipeline({ name, urls, forceReplace: true, onProgress });
}

/* -------------------------------------------------------
 * Prune ALL RAGs — TRUNCATE every source + its pages + chunks
 * ------------------------------------------------------- */
export async function pruneAllRags(): Promise<{ sources: number }> {
  const n = await pruneAllRagData();
  log.info("rag.pruned_all", { sources: n });
  return { sources: n };
}
