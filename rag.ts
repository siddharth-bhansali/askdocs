// rag.ts — OpenAI client (lazy) + retrieval: embed the query, fetch nearest pgvector chunks,
// and report calibrated relevance. Also lists available sources for the picker.
import OpenAI from "openai";
import { normalizeRagName } from "./rag-config";
import { isRelevantDistance } from "./relevance";
import { getContextChunks, listSources, EMBED_MODEL, EMBED_DIM } from "./db";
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

export interface ContextResult {
  context: string;
  avgDistance: number;
  bestDistance: number;
  isRelevant: boolean;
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

    const context = chunks.map((c) => c.text).join("\n\n");
    const distances = chunks.map((c) => c.distance);
    const avgDistance = distances.length > 0
      ? distances.reduce((sum, d) => sum + d, 0) / distances.length
      : Infinity;
    // Best (minimum) hit drives confidence — the strongest matching chunk is the real
    // signal; averaging the weaker tail (#4/#5) only depresses the score.
    const bestDistance = distances.length > 0 ? Math.min(...distances) : Infinity;

    return {
      context,
      avgDistance,
      bestDistance,
      isRelevant: isRelevantDistance(bestDistance)
    };
  } catch (err) {
    log.error("rag.query_failed", { source, err: err instanceof Error ? err.message : String(err) });
    return { context: "", avgDistance: Infinity, bestDistance: Infinity, isRelevant: false };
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
