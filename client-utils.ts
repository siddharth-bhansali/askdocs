// client-utils.ts — pure, DOM-free frontend helpers extracted from main.ts so they can be
// unit-tested (T27). Nothing here may touch `window`/`document` or module state; keep it that
// way so `tests/client-utils.test.ts` can import it directly under Bun.

// Escape a string for safe interpolation into HTML (T4/T42).
export function htmlEscape(s: unknown): string {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string)
  );
}

// Shared SSE reader: streams the decoder + buffers partial lines across reads (fixes T11),
// invoking onEvent for each parsed `data:` frame. Stops at `[DONE]`.
//
// Resolves true only if the stream ended with [DONE]; false means it was cut off early.
export async function readSSE(res: Response, onEvent: (data: any) => void): Promise<boolean> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trimEnd();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data: ")) continue;
      const raw = line.slice(6);
      if (raw === "[DONE]") return true;
      try { onEvent(JSON.parse(raw)); } catch { /* skip malformed frame */ }
    }
  }
  return false;
}

// Parse a date to ms, treating null/missing/invalid as 0 — so comparators never return NaN
// (which corrupts Array.sort ordering). A pinned chat can have a null pinnedAt. (T13)
export function dateMs(d: string | null | undefined): number {
  const t = d ? new Date(d).getTime() : 0;
  return Number.isNaN(t) ? 0 : t;
}

// Wrap occurrences of `query` in <mark> for search-result highlighting (case-insensitive).
// The output is written to innerHTML, so `text` is HTML-escaped FIRST (a chat title is
// user-controlled — e.g. a renamed chat could carry markup); the only HTML in the result is
// the <mark> wrapper this adds (T28). The query is escaped the same way so matching stays
// consistent against the escaped text, then regex-escaped for the literal match.
export function highlightMatch(text: string, query: string): string {
  const safe = htmlEscape(text);
  if (!query) return safe;
  const q = htmlEscape(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return safe.replace(new RegExp(`(${q})`, "gi"), "<mark>$1</mark>");
}

// Parse the admin "suggestions" textarea (one `label | prompt` per line) into chip objects.
// Lines without a `|` or with an empty label/prompt are dropped.
export function parseSuggestions(text: string): { label: string; prompt: string }[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean)
    .map((l) => { const i = l.indexOf("|"); return { label: (i < 0 ? l : l.slice(0, i)).trim(), prompt: i < 0 ? "" : l.slice(i + 1).trim() }; })
    .filter((x) => x.label && x.prompt);
}

// Human-friendly message timestamp (locale-aware).
export function formatMessageTime(timestamp: string): string {
  const date = new Date(timestamp);
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

// Only http(s) links are ever rendered as sources; anything else is dropped to "".
function sourceLabel(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/$/, "");
  } catch { return ""; }
}

// Build the numbered "Sources" list shown under an answer. Lists only the pages the answer cites
// (retrieval also returns near misses), keeping their original numbers so they match the [n] markers.
export function buildSources(sources: string[] | undefined, answer: string): string {
  const prose = answer.replace(/```[\s\S]*?(```|$)|`[^`\n]*`/g, ""); // arr[1] in code isn't a citation
  const cited = new Set(splitCitations(prose, sources ?? []));
  const items = (sources ?? []).flatMap((url, i) => {
    const label = cited.has(i + 1) ? sourceLabel(url) : "";
    return label ? [`<li value="${i + 1}"><a href="${htmlEscape(url)}" target="_blank" rel="noopener noreferrer">${htmlEscape(label)}</a></li>`] : [];
  });
  return items.length ? `<div class="sources"><div class="sources-title">Sources</div><ol>${items.join("")}</ol></div>` : "";
}

// Split text on [n] markers that point at a real source: strings stay text, numbers are citations.
export function splitCitations(text: string, sources: string[]): (string | number)[] {
  return text.split(/(\[\d+\])/).filter(Boolean).map((part) => {
    const n = Number(part.match(/^\[(\d+)\]$/)?.[1]);
    return n >= 1 && n <= sources.length && sourceLabel(sources[n - 1]!) ? n : part;
  });
}

// Build the confidence badge HTML from a 0-100 score (>=70 High, >=40 Medium, else Low).
export function buildConfidenceIndicator(confidence: number): string {
  let level: string;
  let color: string;

  if (confidence >= 70) {
    level = "High";
    color = "high";
  } else if (confidence >= 40) {
    level = "Medium";
    color = "medium";
  } else {
    level = "Low";
    color = "low";
  }

  return `<div class="confidence-indicator ${color}">
    <span class="confidence-dot"></span>
    <span class="confidence-text">${level} relevance (${confidence}%)</span>
  </div>`;
}
