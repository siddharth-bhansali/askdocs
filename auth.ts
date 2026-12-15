// auth.ts — self-hosted auth primitives (replaces Supabase Auth)
// Password hashing (Bun.password / argon2id), HS256 JWT (Web Crypto),
// and opaque refresh tokens hashed for storage.
import { log } from "./log";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Access token lifetime: kept long so the existing frontend (which only
// refreshes on load) doesn't hit mid-session expiry. Refresh handles the rest.
export const ACCESS_TTL_SEC = 60 * 60 * 24 * 7; // 7 days
export const REFRESH_TTL_SEC = 60 * 60 * 24 * 30; // 30 days

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  log.warn("JWT_SECRET not set. Auth tokens cannot be issued/verified.");
}

// ---- password hashing ----

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password); // argon2id by default
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash);
}

// ---- password policy ----

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

// A small blocklist of the most common / trivially-guessed passwords — not a full breach
// corpus, just enough to reject the obvious ones an 8-char minimum would otherwise allow
// (e.g. "password", "12345678"). Compared case-insensitively.
const COMMON_PASSWORDS = new Set([
  "password", "password1", "passw0rd", "12345678", "123456789", "1234567890",
  "qwerty", "qwertyuiop", "qwerty123", "11111111", "00000000", "iloveyou",
  "admin123", "letmein", "welcome", "welcome1", "abc12345", "football",
  "baseball", "sunshine", "princess", "dragon", "monkey", "1q2w3e4r",
  "asdfghjkl", "zxcvbnm", "changeme", "trustno1",
]);

// Returns null when the password is acceptable, otherwise a user-facing reason. Follows the
// NIST 800-63B spirit: enforce a length floor + a long max, and reject obviously weak choices,
// but no arbitrary composition rules (forced symbols/case) that mostly yield predictable
// patterns and frustrate users.
export function validatePassword(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Password must be at most ${PASSWORD_MAX_LENGTH} characters`;
  }
  if (/^(.)\1+$/.test(password)) {
    return "Password is too weak — avoid repeating a single character";
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    return "Password is too common — please choose something harder to guess";
  }
  return null;
}

// ---- base64url helpers ----

function bytesToB64url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function strToB64url(s: string): string {
  return bytesToB64url(encoder.encode(s));
}

function b64urlToStr(s: string): string {
  return decoder.decode(b64urlToBytes(s));
}

// ---- HS256 JWT ----

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export interface JwtPayload {
  sub: string; // user id
  email: string;
  iat: number;
  exp: number;
  [k: string]: unknown;
}

export async function signAccessToken(
  claims: { sub: string; email: string },
  ttlSec: number = ACCESS_TTL_SEC,
): Promise<string> {
  if (!JWT_SECRET) throw new Error("JWT_SECRET not configured");
  const now = Math.floor(Date.now() / 1000);
  const header = strToB64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = strToB64url(JSON.stringify({ ...claims, iat: now, exp: now + ttlSec }));
  const data = `${header}.${payload}`;
  const key = await hmacKey(JWT_SECRET);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
  return `${data}.${bytesToB64url(sig)}`;
}

export async function verifyAccessToken(token: string): Promise<JwtPayload | null> {
  if (!JWT_SECRET) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const data = `${header}.${payload}`;
  try {
    const key = await hmacKey(JWT_SECRET);
    const ok = await crypto.subtle.verify("HMAC", key, b64urlToBytes(sig), encoder.encode(data));
    if (!ok) return null;
    const claims = JSON.parse(b64urlToStr(payload)) as JwtPayload;
    if (typeof claims.exp !== "number" || claims.exp < Math.floor(Date.now() / 1000)) return null;
    return claims;
  } catch {
    return null;
  }
}

// ---- opaque refresh tokens ----

// The raw token is returned to the client; only its SHA-256 hash is stored.
export function generateRefreshToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToB64url(bytes);
}

export function hashRefreshToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}
