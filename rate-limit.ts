// rate-limit.ts — in-memory fixed-window rate limiter (T2/T46). Single-process server, so a Map
// is enough (no external store). The req→key mapping (client IP, auth dimensions) lives in
// server.ts since it needs the Bun server instance; this module owns only the window bookkeeping.

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

// Returns null when allowed, otherwise the Retry-After seconds to surface to the client.
export function rateLimit(key: string, limit: number, windowMs: number): number | null {
  const now = Date.now();
  // Lazy sweep so a flood of unique IPs can't grow the map without bound.
  if (rateBuckets.size > 5000) {
    for (const [k, e] of rateBuckets) if (e.resetAt <= now) rateBuckets.delete(k);
  }
  const entry = rateBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return null;
  }
  if (entry.count >= limit) return Math.ceil((entry.resetAt - now) / 1000);
  entry.count++;
  return null;
}

// Like rateLimit but does NOT consume — reports whether a key is already over its limit.
// Lets auth routes check a lockout up front and only spend budget on actual failures.
export function rateLimitPeek(key: string, limit: number): number | null {
  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || entry.resetAt <= now) return null;
  if (entry.count >= limit) return Math.ceil((entry.resetAt - now) / 1000);
  return null;
}

// Clear a key's window (e.g. a successful login wipes its failed-attempt count).
export function rateLimitReset(key: string): void {
  rateBuckets.delete(key);
}
