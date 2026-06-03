// cookies.ts — session-cookie transport (T5). Tokens are delivered as httpOnly cookies so page
// JS — and therefore any XSS — can't read them. Same-origin SPA, so SameSite=Strict blocks
// cross-site requests (strong CSRF protection without a separate token); `Secure` is added only
// over HTTPS so http://localhost dev still works. The access cookie rides everywhere (Path=/);
// the refresh cookie is scoped to Path=/auth (refresh + logout only). Tokens are NEVER in the
// JSON body — only Set-Cookie — though an `Authorization: Bearer` header is still accepted on
// the way in (see getUserFromRequest) for non-browser API clients.
import { ACCESS_TTL_SEC, REFRESH_TTL_SEC } from "./auth";
import { applySecurity } from "./http";

export const ACCESS_COOKIE = "access_token";
export const REFRESH_COOKIE = "refresh_token";
const REFRESH_PATH = "/auth";

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.get("cookie");
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isSecureReq(req: Request): boolean {
  if (req.headers.get("x-forwarded-proto") === "https") return true;
  try { return new URL(req.url).protocol === "https:"; } catch { return false; }
}

function cookieStr(name: string, value: string, maxAgeSec: number, path: string, secure: boolean): string {
  const attrs = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `Max-Age=${maxAgeSec}`, "HttpOnly", "SameSite=Strict"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

// Headers that set (maxAge>0) or clear (maxAge=0) both session cookies.
export function sessionCookieHeaders(req: Request, session?: { access_token: string; refresh_token: string }): Headers {
  const secure = isSecureReq(req);
  const headers = new Headers({ "Content-Type": "application/json" });
  if (session) {
    headers.append("Set-Cookie", cookieStr(ACCESS_COOKIE, session.access_token, ACCESS_TTL_SEC, "/", secure));
    headers.append("Set-Cookie", cookieStr(REFRESH_COOKIE, session.refresh_token, REFRESH_TTL_SEC, REFRESH_PATH, secure));
  } else {
    headers.append("Set-Cookie", cookieStr(ACCESS_COOKIE, "", 0, "/", secure));
    headers.append("Set-Cookie", cookieStr(REFRESH_COOKIE, "", 0, REFRESH_PATH, secure));
  }
  applySecurity(headers);
  return headers;
}

// JSON response that also (re)sets the session cookies.
export function jsonWithSession(data: unknown, session: { access_token: string; refresh_token: string }, req: Request, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: sessionCookieHeaders(req, session) });
}
