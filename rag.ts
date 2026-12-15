// rag.ts — OpenAI client (lazy) + retrieval: embed the query, fetch nearest pgvector chunks,
// and report calibrated relevance. Also lists available sources for the picker.
import OpenAI from "openai";
import { normalizeRagName } from "./rag-config";
import { isRelevantDistance } from "./relevance";
import { getContextChunks, listSources, EMBED_MODEL, EMBED_DIM, type ContextChunk } from "./db";
import { log, logOpenAIUsage } from "./log";

let openaiClient: OpenAI | null = null;
let openaiTestClient: any = null;

// Lazily construct the OpenAI client on first use (T54): the server boots without paying for
// (or requiring) it — handy for auth/admin-only work and CI — and it sidesteps the browser-env
// detection that makes `new OpenAI()` throw when a DOM is registered in-process (the blocker
// hit in T27).
export function getOpenAI(): OpenAI {
  if (openaiTestClient) return openaiTestClient;
  return (openaiClient ??= new OpenAI());
}

// Test seam: swap the OpenAI client for a fake so /ask, /generate-title, getContext and the
// suggestion route can be covered without real API calls or cost (T27). Mirrors ingest.ts's
// setEmbedderForTests.
export function setOpenAIForTests(fake: any): void {
  openaiTestClient = fake ?? null;
}

// Turn an OpenAI failure into something the person running the app can act on. The raw error goes
// to the server log only.
export function describeAIError(err: unknown): string {
  const status = (err as { status?: number } | null)?.status;
  if (status === 401) return "OpenAI rejected the API key. Check OPENAI_API_KEY in .env, then restart the app.";
  if (status === 429) return "OpenAI refused the request: the account is out of credit or over its rate limit.";
  if (status === 403 || status === 404) return "This OpenAI account doesn't have access to the required model.";
  return "Couldn't get an answer right now. Please try again.";
}

// Parse a model's JSON reply, tolerating the ```json fence it often adds despite being told not to.
export function parseModelJson(raw: string | null | undefined): unknown {
  return JSON.parse((raw ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
}

export interface ContextResult {
  context: string;
  avgDistance: number;
  bestDistance: number;
  isRelevant: boolean;
  sources: string[]; // unique page URLs, numbered from 1 in `context`; empty when not relevant
}

// Label each chunk with the number of the page it came from, so the model can cite [n] and the
// client can link it. Chunks from the same page share a number.
export function buildCitedContext(chunks: Pick<ContextChunk, "url" | "text">[]): { context: string; sources: string[] } {
  const sources: string[] = [];
  const context = chunks.map(({ url, text }) => {
    if (!url) return text;
    if (!sources.includes(url)) sources.push(url);
    return `[${sources.indexOf(url) + 1}] ${url}\n${text}`;
  }).join("\n\n");
  return { context, sources };
}

// Resolve which source to use: the requested one, else the first configured source, else ""
// (no sources exist). Replaces the old hardcoded "tailwind" default, left over from the seeded
// sources removed in the pgvector pivot (T67).
export async function resolveRagName(rag?: string): Promise<string> {
  if (rag && rag.trim()) return rag.trim();
  return (await listSources())[0]?.name ?? "";
}

export async function getContext(question: string, ragName: string): Promise<ContextResult> {
  const source = normalizeRagName(ragName);

  try {
    const emb = await getOpenAI().embeddings.create({
      model: EMBED_MODEL,
      dimensions: EMBED_DIM,
      input: question
    });
    logOpenAIUsage("embedding", EMBED_MODEL, emb.usage, { source });

    // Top-5 nearest chunks by pgvector cosine distance (`<=>`).
    const chunks = await getContextChunks(source, emb.data[0].embedding, 5);

    const distances = chunks.map((c) => c.distance);
    const avgDistance = distances.length > 0
      ? distances.reduce((sum, d) => sum + d, 0) / distances.length
      : Infinity;
    // Best (minimum) hit drives confidence — the strongest matching chunk is the real
    // signal; averaging the weaker tail (#4/#5) only depresses the score.
    const bestDistance = distances.length > 0 ? Math.min(...distances) : Infinity;

    // Don't offer citations for pages that don't actually match the question.
    const isRelevant = isRelevantDistance(bestDistance);
    const { context, sources } = isRelevant
      ? buildCitedContext(chunks)
      : { context: chunks.map((c) => c.text).join("\n\n"), sources: [] };

    return { context, avgDistance, bestDistance, isRelevant, sources };
  } catch (err) {
    // Rethrow: answering without the docs would look like a normal answer but be ungrounded.
    log.error("rag.query_failed", { source, err: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

// Get list of available RAGs (from rag_sources) — purely DB-driven. Playground/suggestions
// come only from the source's own config (set via the admin Configure editor); no hardcoded
// per-name defaults. Label falls back to the capitalized source name.
export async function getAvailableRags() {
  const sources = await listSources();
  return sources.map((s) => ({
    name: s.name,
    label: s.label || (s.name.charAt(0).toUpperCase() + s.name.slice(1)),
    playground: s.config?.playground ?? { enabled: false },
    suggestions: s.config?.suggestions ?? [],
  }));
}
