// request.ts — request-scoped rate-limiting glue. The fixed-window bookkeeping lives in
// rate-limit.ts; this layer maps a request to its keys (client IP, auth dimensions), which needs
// the Bun server instance (passed as the 2nd arg to every route handler) to read the socket IP.
import { rateLimit, rateLimitPeek, rateLimitReset } from "./rate-limit";

// Minimal structural view of the Bun server — all these helpers need from it is the socket IP.
// Avoids depending on Bun's generic `Server<WebSocketData>` type; the real server is assignable.
// Route handlers annotate their 2nd (server) arg with this.
export interface IpSource { requestIP(req: Request): { address: string } | null }

// OpenAI-backed open endpoints (T2) — intentionally usable by guests, so capped per IP.
export const ASK_RATE_LIMIT = 20;     // /ask requests per window
export const TITLE_RATE_LIMIT = 30;   // /generate-title requests per window
export const RATE_WINDOW_MS = 60_000; // 1 minute

// Auth brute-force / credential-stuffing limits (T46): per-IP (mass attempts from one host) and
// per-email (brute-forcing one account). Only *failed* logins count; a success clears the email.
const AUTH_IP_LIMIT = 30;
export const AUTH_EMAIL_LIMIT = 5;
const AUTH_WINDOW_MS = 10 * 60_000; // 10 minutes

// Client IP for rate limiting. X-Forwarded-For is client-controlled, so it's ignored unless
// TRUST_PROXY_HOPS says how many reverse proxies sit in front of the app. Each proxy appends the
// address it saw, so the Nth entry from the RIGHT is the one our outermost proxy wrote; anything
// further left could be forged.
export function clientKey(req: Request, server: IpSource): string {
  const hops = Number(process.env.TRUST_PROXY_HOPS) || 0;
  if (hops > 0) {
    const chain = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const ip = chain[chain.length - hops];
    if (ip) return ip;
  }
  return server.requestIP(req)?.address || "unknown";
}

const authIpKey = (req: Request, server: IpSource) => `auth-ip:${clientKey(req, server)}`;
const authEmailKey = (email: string) => `auth-email:${email.trim().toLowerCase()}`;

// Per-IP signup cap — consumes a slot, returns Retry-After seconds if over.
export function consumeAuthIp(req: Request, server: IpSource): number | null {
  return rateLimit(authIpKey(req, server), AUTH_IP_LIMIT, AUTH_WINDOW_MS);
}

// Login lockout check (peek): per-IP + per-email, without consuming budget.
export function authLockout(req: Request, server: IpSource, email?: string): number | null {
  let wait = rateLimitPeek(authIpKey(req, server), AUTH_IP_LIMIT);
  if (email) {
    const e = rateLimitPeek(authEmailKey(email), AUTH_EMAIL_LIMIT);
    if (e !== null) wait = Math.max(wait ?? 0, e);
  }
  return wait;
}

export function recordAuthFailure(req: Request, server: IpSource, email?: string): void {
  rateLimit(authIpKey(req, server), AUTH_IP_LIMIT, AUTH_WINDOW_MS);
  if (email) rateLimit(authEmailKey(email), AUTH_EMAIL_LIMIT, AUTH_WINDOW_MS);
}

export function clearAuthFailures(email: string): void {
  rateLimitReset(authEmailKey(email));
}
