// log.ts — structured logging + small request/usage helpers (T69).
//
// Emits one JSON object per line (machine-parseable for log shippers); set LOG_PRETTY=1 — the
// default when stdout is a TTY — for a human-readable line in dev. LOG_LEVEL (debug|info|warn|
// error, default info) gates output. Warnings/errors go to stderr, everything else to stdout.

export type LogLevel = "debug" | "info" | "warn" | "error";

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const envLevel = process.env.LOG_LEVEL as LogLevel | undefined;
const MIN_RANK = RANK[envLevel && envLevel in RANK ? envLevel : "info"];

const PRETTY = process.env.LOG_PRETTY === "1"
  || (process.env.LOG_PRETTY !== "0" && !!process.stdout?.isTTY);

export interface LogFields { [key: string]: unknown }

export function formatLine(level: LogLevel, msg: string, fields?: LogFields, pretty = PRETTY): string {
  if (pretty) {
    const extra = fields && Object.keys(fields).length
      ? " " + Object.entries(fields).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ")
      : "";
    return `${level.toUpperCase().padEnd(5)} ${msg}${extra}`;
  }
  return JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields });
}

function emit(level: LogLevel, msg: string, fields?: LogFields): void {
  if (RANK[level] < MIN_RANK) return;
  const line = formatLine(level, msg, fields);
  if (level === "warn" || level === "error") console.error(line);
  else console.log(line);
}

export const log = {
  debug: (msg: string, fields?: LogFields) => emit("debug", msg, fields),
  info: (msg: string, fields?: LogFields) => emit("info", msg, fields),
  warn: (msg: string, fields?: LogFields) => emit("warn", msg, fields),
  error: (msg: string, fields?: LogFields) => emit("error", msg, fields),
};

// Short correlation id to thread through the logs of a single multi-step operation (a request,
// an ingest job) so they can be grouped after the fact.
export function newRequestId(): string {
  return crypto.randomUUID().slice(0, 8);
}

// --- OpenAI usage + cost (T69) ---
// USD per 1M tokens. Best-effort and override-friendly; an unknown model logs token counts with
// cost_usd=null rather than a fabricated number. `out` is omitted for embedding models (no
// completion tokens). gpt-5.x pricing isn't baked in — set it here if/when it's known.
const PRICES: Record<string, { in: number; out?: number }> = {
  "gpt-4o-mini": { in: 0.15, out: 0.6 },
  "text-embedding-3-small": { in: 0.02 },
  "text-embedding-3-large": { in: 0.13 },
};

export function estimateCostUsd(model: string, promptTokens: number, completionTokens = 0): number | null {
  const p = PRICES[model];
  if (!p) return null;
  const cost = (promptTokens / 1e6) * p.in + (completionTokens / 1e6) * (p.out ?? 0);
  return Math.round(cost * 1e6) / 1e6; // round to the nearest micro-dollar
}

export interface OpenAIUsage { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }

// Log one OpenAI call's token usage + estimated cost. `usage` may be undefined (e.g. a test fake
// or a stream without include_usage) — token fields then log as null.
export function logOpenAIUsage(op: string, model: string, usage?: OpenAIUsage, extra?: LogFields): void {
  const prompt = usage?.prompt_tokens ?? null;
  const completion = usage?.completion_tokens ?? null;
  const total = usage?.total_tokens ?? (prompt != null ? prompt + (completion ?? 0) : null);
  log.info(`openai.${op}`, {
    model,
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    cost_usd: estimateCostUsd(model, prompt ?? 0, completion ?? 0),
    ...extra,
  });
}
