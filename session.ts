// session.ts — auth/session glue between the routes and the auth/db primitives: response
// shaping, session issuance, and resolving the current (optionally admin) user from a request.
import {
  signAccessToken, verifyAccessToken,
  generateRefreshToken, hashRefreshToken,
  ACCESS_TTL_SEC, REFRESH_TTL_SEC,
} from "./auth";
import { dbReady, getUserById, storeRefreshToken, type DbUser } from "./db";
import { ACCESS_COOKIE, parseCookies } from "./cookies";

// Shape user/profile to match what the frontend already expects (mirrors the old Supabase
// response shapes so main.ts needs no changes).
export const toAuthUser = (u: DbUser) => ({
  id: u.id,
  email: u.email,
  user_metadata: { name: u.name, username: u.username },
  isAdmin: u.isAdmin,
});
export const profileOf = (u: DbUser) => ({ name: u.name, username: u.username });

// Issue a session. A refresh from an existing token passes that token's familyId so the new
// token stays in the same lineage (enabling reuse detection); a fresh login starts a new
// family (T50).
export async function issueSession(user: { id: string; email: string }, familyId?: string | null) {
  const access_token = await signAccessToken({ sub: user.id, email: user.email });
  const refresh_token = generateRefreshToken();
  const expiresAtSec = Math.floor(Date.now() / 1000) + REFRESH_TTL_SEC;
  await storeRefreshToken(hashRefreshToken(refresh_token), user.id, expiresAtSec, familyId || crypto.randomUUID());
  return { access_token, refresh_token, token_type: "bearer", expires_in: ACCESS_TTL_SEC };
}

// Validate the access token and load the current user. The token comes from the httpOnly
// `access_token` cookie (browser); we fall back to an `Authorization: Bearer` header for
// non-browser API clients and the test suite (T5).
export async function getUserFromRequest(req: Request): Promise<{ user: DbUser | null }> {
  if (!dbReady) return { user: null };
  let token = parseCookies(req)[ACCESS_COOKIE];
  if (!token) {
    const authHeader = req.headers.get("Authorization");
    if (authHeader?.startsWith("Bearer ")) token = authHeader.substring(7);
  }
  if (!token) return { user: null };
  const claims = await verifyAccessToken(token);
  if (!claims) return { user: null };
  return { user: await getUserById(claims.sub) };
}

// Resolve the current user only if they are an admin. Reads the DB column live (via
// getUserFromRequest → getUserById), NOT a baked-in JWT claim, so a demotion takes effect
// immediately even though access tokens live 7 days. Returns null otherwise. Gates /admin/* (T39).
export async function requireAdmin(req: Request): Promise<DbUser | null> {
  const { user } = await getUserFromRequest(req);
  return user?.isAdmin ? user : null;
}
