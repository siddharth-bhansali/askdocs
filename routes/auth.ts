// routes/auth.ts — email/password auth: signup, login, current-user, profile update, refresh,
// logout. Tokens ride in httpOnly cookies (see cookies.ts); brute-force limits in request.ts.
import { json, tooManyRequests } from "../http";
import {
  dbReady, createUser, getUserByEmail, getUserById, isUsernameTaken, updateProfile,
  rotateRefreshToken, revokeRefreshFamily, type DbUser,
} from "../db";
import { hashPassword, verifyPassword, validatePassword, hashRefreshToken } from "../auth";
import { issueSession, getUserFromRequest, toAuthUser, profileOf } from "../session";
import { REFRESH_COOKIE, parseCookies, sessionCookieHeaders, jsonWithSession } from "../cookies";
import { consumeAuthIp, authLockout, recordAuthFailure, clearAuthFailures, type IpSource } from "../request";
import { log } from "../log";

const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const SIGNUP_GENERIC_ERROR = "Could not create your account. The email or username may already be in use.";

// Grace window for refresh-token reuse: a replay of an already-rotated token within this many
// ms is treated as a benign concurrent refresh (e.g. two tabs), not a stolen-token breach.
const REUSE_GRACE_MS = 10_000;

export const authRoutes = {
  "/auth/signup": {
    POST: async (req: Request, server: IpSource) => {
      if (!dbReady) return json({ error: "Auth not configured" }, 503);

      const ipWait = consumeAuthIp(req, server);
      if (ipWait !== null) return tooManyRequests(ipWait);

      const { email, password, name, username } = await req.json() as {
        email: string; password: string; name?: string; username?: string;
      };

      if (!email || !password) return json({ error: "Email and password are required" }, 400);
      const pwError = validatePassword(password);
      if (pwError) return json({ error: pwError }, 400);

      // Hash before the existence checks so a taken email and a free one cost ~the same
      // (argon2 dominates the request), closing the timing oracle that would otherwise
      // reveal which emails are registered (T48).
      const passwordHash = await hashPassword(password);

      // Every "can't create this account" case returns the SAME generic error — a taken
      // email, a taken username, and a unique-constraint race are indistinguishable — so
      // signup can't be used to probe which emails/usernames exist, the same way login
      // never reveals whether the email or the password was wrong (T48).
      if (await getUserByEmail(email) || (username && await isUsernameTaken(username, NIL_UUID))) {
        return json({ error: SIGNUP_GENERIC_ERROR }, 400);
      }

      let user: DbUser;
      try {
        user = await createUser(email, passwordHash, name, username);
      } catch (err) {
        log.error("signup.create_failed", { err: err instanceof Error ? err.message : String(err) });
        return json({ error: SIGNUP_GENERIC_ERROR }, 400);
      }

      const session = await issueSession(user);
      return jsonWithSession({ user: toAuthUser(user), profile: profileOf(user) }, session, req);
    },
  },

  "/auth/login": {
    POST: async (req: Request, server: IpSource) => {
      if (!dbReady) return json({ error: "Auth not configured" }, 503);

      const { email, password } = await req.json() as { email: string; password: string };
      if (!email || !password) return json({ error: "Email and password are required" }, 400);

      const wait = authLockout(req, server, email);
      if (wait !== null) return tooManyRequests(wait);

      const user = await getUserByEmail(email);
      if (!user || !(await verifyPassword(password, user.password_hash))) {
        recordAuthFailure(req, server, email);
        return json({ error: "Invalid email or password" }, 401);
      }

      clearAuthFailures(email);
      const session = await issueSession(user);
      return jsonWithSession({ user: toAuthUser(user), profile: profileOf(user) }, session, req);
    },
  },

  "/auth/me": {
    GET: async (req: Request) => {
      if (!dbReady) return json({ user: null, authenticated: false });
      const { user } = await getUserFromRequest(req);
      if (!user) return json({ user: null, authenticated: false });
      return json({ user: toAuthUser(user), profile: profileOf(user), authenticated: true });
    },
  },

  "/auth/profile": {
    PUT: async (req: Request) => {
      if (!dbReady) return json({ error: "Auth not configured" }, 503);
      const { user } = await getUserFromRequest(req);
      if (!user) return json({ error: "Not authenticated" }, 401);

      const { name, username } = await req.json() as { name: string; username: string };
      if (!name || !username) return json({ error: "Name and username are required" }, 400);

      if (await isUsernameTaken(username, user.id)) {
        return json({ error: "Username is already taken" }, 400);
      }

      await updateProfile(user.id, name, username);
      return json({ success: true });
    },
  },

  // Rotates the refresh token. Reads it from the httpOnly cookie (browser), falling back to a
  // JSON body for API clients / tests (T5).
  "/auth/refresh": {
    POST: async (req: Request) => {
      if (!dbReady) return json({ error: "Auth not configured" }, 503);

      let refresh_token = parseCookies(req)[REFRESH_COOKIE];
      if (!refresh_token) {
        const body = await req.json().catch(() => ({})) as { refresh_token?: string };
        refresh_token = body.refresh_token || "";
      }
      if (!refresh_token) return json({ error: "Refresh token is required" }, 400);

      const rotation = await rotateRefreshToken(hashRefreshToken(refresh_token), REUSE_GRACE_MS);
      if (rotation.status === "reuse") {
        // Stolen-token replay: the whole family was just revoked in the DB. Clear cookies and
        // force re-authentication (T50).
        return new Response(JSON.stringify({ error: "Session revoked — please sign in again." }), { status: 401, headers: sessionCookieHeaders(req) });
      }
      if (rotation.status !== "ok") {
        return new Response(JSON.stringify({ error: "Invalid or expired refresh token" }), { status: 401, headers: sessionCookieHeaders(req) });
      }

      const user = await getUserById(rotation.userId);
      if (!user) {
        return new Response(JSON.stringify({ error: "Invalid refresh token" }), { status: 401, headers: sessionCookieHeaders(req) });
      }

      const session = await issueSession(user, rotation.familyId);
      return jsonWithSession({ success: true }, session, req);
    },
  },

  // Revoke the refresh token server-side and clear both session cookies (T5).
  "/auth/logout": {
    POST: async (req: Request) => {
      const refresh_token = parseCookies(req)[REFRESH_COOKIE];
      if (dbReady && refresh_token) {
        await revokeRefreshFamily(hashRefreshToken(refresh_token)).catch(() => {});
      }
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: sessionCookieHeaders(req) });
    },
  },
};
