// http.ts — HTTP response layer: security headers + CSP (T47), static-file serving, and the
// small JSON/SSE/429 response constructors. The strict first-party CSP is defense-in-depth over
// the markdown sanitization (T4/T28); the only inline script is the no-FOUC theme setter in
// index.html's <head>, allowed by hash (recomputed from the file at startup so editing it can't
// silently drift the policy) rather than 'unsafe-inline'. The playground preview is deliberately
// NOT covered here — it renders in a sandboxed iframe at /preview with its own relaxed CSP.
import { existsSync, statSync, readFileSync } from "node:fs";
import { join, extname } from "node:path";

function headScriptHash(): string {
  try {
    const html = readFileSync(join(process.cwd(), "index.html"), "utf8");
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    if (!m) return "";
    // The HTML parser normalizes CR/CRLF to LF before the browser hashes the script text,
    // so hash the same-normalized bytes or the policy won't match.
    const body = m[1]!.replace(/\r\n?/g, "\n");
    return `'sha256-${new Bun.CryptoHasher("sha256").update(body).digest("base64")}'`;
  } catch {
    return "";
  }
}

const APP_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  `script-src 'self' ${headScriptHash()}`.trimEnd(),
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": APP_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), browsing-topics=()",
};

// The sandboxed preview document gets a self-contained policy: `sandbox allow-scripts` forces
// an opaque origin (no cookies / storage / same-origin fetch) regardless of how it's loaded,
// while still letting the CDN + inline playground code run; `frame-ancestors 'self'` lets only
// our own app embed it.
export const PREVIEW_CSP = "sandbox allow-scripts; default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'self'";

export function applySecurity(headers: Headers): void {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
}

export function withSecurity(resp: Response): Response {
  applySecurity(resp.headers);
  return resp;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
};

export function serveStatic(filePath: string): Response | null {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;

  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";

  return withSecurity(new Response(Bun.file(filePath), {
    headers: { "Content-Type": contentType }
  }));
}

export const json = (data: unknown, status = 200) =>
  withSecurity(Response.json(data, { status }));

export const sse = (body: ReadableStream) =>
  withSecurity(new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    },
  }));

export function tooManyRequests(retryAfter: number): Response {
  return withSecurity(new Response(JSON.stringify({ error: "Rate limit exceeded — please slow down." }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": String(retryAfter) },
  }));
}
