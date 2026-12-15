import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { readSSE } from "../client-utils";
import { hashRefreshToken } from "../auth";
import { EMBED_DIM } from "../db";

const HAS_DB = !!process.env.DATABASE_URL;

let BASE = "";
let server: { port: number; stop: (force?: boolean) => void } | null = null;
let sql: any = null;
let db: any = null;
let rateLimit: (key: string, limit: number, windowMs: number) => number | null = () => null;
let setOpenAIForTests: (fake: any) => void = () => {};
let AUTH_EMAIL_LIMIT = 5;

if (HAS_DB) {
  // Start the real server in-process on a test port (so its code counts for coverage).
  process.env.PORT = process.env.PORT || "3457";
  const mod = await import("../server");
  server = mod.server as any;
  rateLimit = mod.rateLimit;
  setOpenAIForTests = mod.setOpenAIForTests;
  AUTH_EMAIL_LIMIT = mod.AUTH_EMAIL_LIMIT;
  db = await import("../db");
  sql = db.sql;
  BASE = `http://localhost:${server!.port}`;
}

// A fake OpenAI client: deterministic embeddings + streamed/non-streamed chat completions,
// so the OpenAI-backed routes can be tested without real API calls (T27). Routes are told
// apart by their system-prompt text.
const FAKE_EMBEDDING = Array.from({ length: EMBED_DIM }, () => 0.01);
const fakeOpenAI = {
  embeddings: { create: async () => ({ data: [{ embedding: FAKE_EMBEDDING }] }) },
  chat: {
    completions: {
      create: async (opts: any) => {
        if (opts.stream) {
          return (async function* () {
            yield { choices: [{ delta: { content: "Hello " } }] };
            yield { choices: [{ delta: { content: "world" } }] };
          })();
        }
        const sys = String(opts.messages?.[0]?.content || "");
        if (sys.includes("follow-up")) return { choices: [{ message: { content: '["q1","q2","q3"]' } }] };
        if (sys.includes("title")) return { choices: [{ message: { content: "A Test Title" } }] };
        if (sys.includes("suggestion chips")) return { choices: [{ message: { content: '[{"label":"A","prompt":"pa"},{"label":"B","prompt":"pb"}]' } }] };
        return { choices: [{ message: { content: "[]" } }] };
      },
    },
  },
};

const suite = HAS_DB ? describe : describe.skip;

const req = (method: string, path: string, body?: unknown, token?: string) =>
  fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

// Tokens live ONLY in Set-Cookie now (T5), never in the body — pull them from the response.
const setCookie = (r: Response, name: string): string => {
  const hit = r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return hit ? hit.slice(name.length + 1).split(";")[0] : "";
};

suite("server: auth + chat HTTP contract", () => {
  const stamp = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const emailA = `srvA_${stamp}@example.com`;
  const emailB = `srvB_${stamp}@example.com`;
  const usernameA = `srvA_${stamp}`;
  const usernameB = `srvB_${stamp}`;
  let tokenA = "";
  let userIdA = "";

  beforeAll(async () => {
    const r = await req("POST", "/auth/signup", { email: emailA, password: "pw123456", name: "User A", username: usernameA });
    const d = await r.json();
    tokenA = setCookie(r, "access_token");
    userIdA = d.user.id;
  });

  afterAll(async () => {
    if (sql) await sql`DELETE FROM users WHERE email IN (${emailA}, ${emailB})`;
    if (server) server.stop(true);
  });

  // --- signup ---
  test("signup sets the session cookie and returns the frontend-shaped user/profile", async () => {
    expect(tokenA).toBeTruthy();
    const r = await req("GET", "/auth/me", undefined, tokenA);
    const d = await r.json();
    expect(d.authenticated).toBe(true);
    expect(d.user.id).toBe(userIdA);
    expect(d.user.user_metadata.name).toBe("User A");
    expect(d.profile.username).toBe(usernameA);
  });

  test("signup rejects short / common passwords + missing fields (T49)", async () => {
    expect((await req("POST", "/auth/signup", { email: `s_${stamp}@x.co`, password: "123" })).status).toBe(400);
    expect((await req("POST", "/auth/signup", { email: `s2_${stamp}@x.co`, password: "password" })).status).toBe(400);
    expect((await req("POST", "/auth/signup", { email: "", password: "" })).status).toBe(400);
  });

  test("signup rejects a duplicate email", async () => {
    expect((await req("POST", "/auth/signup", { email: emailA, password: "pw123456" })).status).toBe(400);
  });

  test("signup returns one generic error for a taken email OR username (no enumeration) (T48)", async () => {
    // Taken email + fresh username vs. fresh email + taken username must be indistinguishable.
    const r1 = await req("POST", "/auth/signup", { email: emailA, password: "pw123456", username: `fresh1_${stamp}` });
    const r2 = await req("POST", "/auth/signup", { email: `fresh_${stamp}@example.com`, password: "pw123456", username: usernameA });
    expect(r1.status).toBe(400);
    expect(r2.status).toBe(400);
    const e1 = (await r1.json()).error;
    const e2 = (await r2.json()).error;
    expect(e1).toBe(e2);
    expect(e1).not.toContain("already exists");
    expect(e1).not.toContain("is already taken");
  });

  // --- login ---
  test("login succeeds, sets the cookie, and leaks no token in the body", async () => {
    const r = await req("POST", "/auth/login", { email: emailA, password: "pw123456" });
    const d = await r.json();
    expect(r.status).toBe(200);
    expect(setCookie(r, "access_token")).toBeTruthy();
    expect(d.user.id).toBe(userIdA);
    expect(d.session).toBeUndefined(); // tokens live only in the httpOnly cookie (T5)
  });

  test("login fails on wrong password / missing fields", async () => {
    expect((await req("POST", "/auth/login", { email: emailA, password: "wrong" })).status).toBe(401);
    expect((await req("POST", "/auth/login", { email: emailA })).status).toBe(400);
  });

  test("login locks out an email after repeated failures, then 429s (T46)", async () => {
    const victim = `victim_${stamp}@example.com`;
    for (let i = 0; i < AUTH_EMAIL_LIMIT; i++) {
      expect((await req("POST", "/auth/login", { email: victim, password: "wrong" })).status).toBe(401);
    }
    const blocked = await req("POST", "/auth/login", { email: victim, password: "wrong" });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
  });

  // --- security headers + CSP (T47) ---
  test("responses carry the security headers + a strict, hashed CSP", async () => {
    const r = await req("GET", "/auth/me");
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.headers.get("X-Frame-Options")).toBe("DENY");
    expect(r.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    const csp = r.headers.get("Content-Security-Policy") || "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    // The one inline (no-FOUC) head script is allowed by hash, not 'unsafe-inline'.
    expect(csp).toMatch(/script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
    expect(csp).not.toContain("'unsafe-inline' 'unsafe-inline'");
    expect(csp.match(/script-src[^;]*/)?.[0]).not.toContain("'unsafe-inline'");
  });

  test("/health reports ok + a live DB ping (T68)", async () => {
    const r = await req("GET", "/health");
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.status).toBe("ok");
    expect(body.db).toBe("ok");
    expect(typeof body.uptime_s).toBe("number");
  });

  test("the SPA shell is served with the CSP", async () => {
    const r = await req("GET", "/");
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Security-Policy") || "").toContain("script-src 'self'");
  });

  test("SPA fallback: a deep-link chat URL serves the shell; missing assets still 404", async () => {
    const deep = await req("GET", "/chat_123456");
    expect(deep.status).toBe(200);
    expect(deep.headers.get("content-type") || "").toContain("text/html");
    // A path with a file extension that doesn't exist is a real 404, not the shell.
    expect((await req("GET", "/does-not-exist.js")).status).toBe(404);
  });

  test("repo files next to the app are never served, only the public assets", async () => {
    for (const p of ["/.env", "/.env.example", "/.git/config", "/server.ts", "/package.json", "/docker-compose.yml", "/migrations/0001_init.sql"]) {
      expect({ p, status: (await req("GET", p)).status }).toEqual({ p, status: 404 });
    }
    // An encoded dot is just an unknown client route: the app shell, never the file.
    expect(await (await req("GET", "/%2eenv")).text()).toContain("<!DOCTYPE html>");
    expect((await req("GET", "/style.css")).status).toBe(200);
  });

  test("/preview reflects html in a self-sandboxed, same-origin-framable document", async () => {
    const r = await fetch(BASE + "/preview", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ html: "<h1>preview-ok</h1>" }),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type") || "").toContain("text/html");
    const csp = r.headers.get("Content-Security-Policy") || "";
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).toContain("frame-ancestors 'self'");
    // Must NOT inherit the app's DENY, or our own page couldn't frame the preview.
    expect(r.headers.get("X-Frame-Options")).toBeNull();
    expect(await r.text()).toContain("<h1>preview-ok</h1>");
  });

  // --- /auth/me ---
  test("/auth/me without or with bad token is unauthenticated", async () => {
    expect((await (await req("GET", "/auth/me")).json()).authenticated).toBe(false);
    expect((await (await req("GET", "/auth/me", undefined, "bad.token.here")).json()).authenticated).toBe(false);
  });

  // --- refresh ---
  test("refresh rotates the token and is single-use", async () => {
    const loginR = await req("POST", "/auth/login", { email: emailA, password: "pw123456" });
    const oldRefresh = setCookie(loginR, "refresh_token");

    const r = await req("POST", "/auth/refresh", { refresh_token: oldRefresh });
    expect(r.status).toBe(200);
    const newAccess = setCookie(r, "access_token");
    const newRefresh = setCookie(r, "refresh_token");
    expect(newAccess).toBeTruthy();
    expect(newRefresh).not.toBe(oldRefresh);

    // old token no longer valid; new access token works
    expect((await req("POST", "/auth/refresh", { refresh_token: oldRefresh })).status).toBe(401);
    expect((await (await req("GET", "/auth/me", undefined, newAccess)).json()).authenticated).toBe(true);
  });

  test("refresh rejects missing / invalid tokens", async () => {
    expect((await req("POST", "/auth/refresh", {})).status).toBe(400);
    expect((await req("POST", "/auth/refresh", { refresh_token: "nonexistent" })).status).toBe(401);
  });

  test("refresh detects a stolen-token replay and revokes the whole family (T50)", async () => {
    const login = await req("POST", "/auth/login", { email: emailA, password: "pw123456" });
    const r1 = setCookie(login, "refresh_token");
    const rot = await req("POST", "/auth/refresh", { refresh_token: r1 });
    expect(rot.status).toBe(200);
    const r2 = setCookie(rot, "refresh_token");

    // Age r1's used_at past the grace window so a replay reads as a breach, not a tab race.
    await sql`UPDATE refresh_tokens SET used_at = now() - interval '1 minute' WHERE token_hash = ${hashRefreshToken(r1)}`;
    expect((await req("POST", "/auth/refresh", { refresh_token: r1 })).status).toBe(401);
    // Family revoked: the legitimate successor r2 is now dead too.
    expect((await req("POST", "/auth/refresh", { refresh_token: r2 })).status).toBe(401);
  });

  // --- httpOnly session cookies (T5) ---
  test("login sets httpOnly access + refresh cookies", async () => {
    const r = await req("POST", "/auth/login", { email: emailA, password: "pw123456" });
    const setCookies = r.headers.getSetCookie();
    const access = setCookies.find((c) => c.startsWith("access_token="))!;
    const refresh = setCookies.find((c) => c.startsWith("refresh_token="))!;
    expect(access).toBeTruthy();
    expect(refresh).toBeTruthy();
    expect(access).toContain("HttpOnly");
    expect(access).toContain("SameSite=Strict");
    expect(access).toContain("Path=/");
    expect(refresh).toContain("HttpOnly");
    expect(refresh).toContain("Path=/auth");
  });

  test("/auth/me authenticates from the cookie alone (no Bearer)", async () => {
    const login = await req("POST", "/auth/login", { email: emailA, password: "pw123456" });
    const access = setCookie(login, "access_token");
    expect(access).toBeTruthy();
    const r = await fetch(BASE + "/auth/me", { headers: { cookie: `access_token=${access}` } });
    expect((await r.json()).authenticated).toBe(true);
  });

  test("refresh works from the refresh cookie, then logout clears + revokes", async () => {
    const login = await req("POST", "/auth/login", { email: emailA, password: "pw123456" });
    const refresh = setCookie(login, "refresh_token");

    // refresh via cookie rotates and issues fresh cookies
    const rr = await fetch(BASE + "/auth/refresh", { method: "POST", headers: { cookie: `refresh_token=${refresh}` } });
    expect(rr.status).toBe(200);
    const newRefresh = setCookie(rr, "refresh_token");
    expect(newRefresh).toBeTruthy();
    expect(newRefresh).not.toBe(refresh);

    // logout revokes the (new) refresh token and clears both cookies (Max-Age=0)
    const lo = await fetch(BASE + "/auth/logout", { method: "POST", headers: { cookie: `refresh_token=${newRefresh}` } });
    expect(lo.status).toBe(200);
    const cleared = lo.headers.getSetCookie();
    expect(cleared.find((c) => c.startsWith("access_token="))).toContain("Max-Age=0");
    expect(cleared.find((c) => c.startsWith("refresh_token="))).toContain("Max-Age=0");

    // the revoked refresh token can no longer be used
    const after = await fetch(BASE + "/auth/refresh", { method: "POST", headers: { cookie: `refresh_token=${newRefresh}` } });
    expect(after.status).toBe(401);
  });

  // --- rate limiting (T2) ---
  test("rateLimit allows up to the limit, then returns Retry-After seconds", () => {
    const key = `t2_${stamp}`;
    // First 3 calls under a limit of 3 are allowed (null).
    expect(rateLimit(key, 3, 60_000)).toBeNull();
    expect(rateLimit(key, 3, 60_000)).toBeNull();
    expect(rateLimit(key, 3, 60_000)).toBeNull();
    // 4th is throttled and reports a positive wait within the window.
    const wait = rateLimit(key, 3, 60_000);
    expect(wait).not.toBeNull();
    expect(wait!).toBeGreaterThan(0);
    expect(wait!).toBeLessThanOrEqual(60);
  });

  test("rateLimit resets after the window elapses", async () => {
    const key = `t2reset_${stamp}`;
    expect(rateLimit(key, 1, 20)).toBeNull();   // consume the only slot
    expect(rateLimit(key, 1, 20)).not.toBeNull(); // immediately throttled
    await new Promise((r) => setTimeout(r, 30));  // let the 20ms window expire
    expect(rateLimit(key, 1, 20)).toBeNull();   // allowed again
  });

  test("rateLimit isolates distinct keys", () => {
    expect(rateLimit(`t2a_${stamp}`, 1, 60_000)).toBeNull();
    expect(rateLimit(`t2b_${stamp}`, 1, 60_000)).toBeNull(); // different key unaffected
  });

  // --- profile ---
  test("profile update succeeds and enforces username uniqueness", async () => {
    expect((await req("PUT", "/auth/profile", { name: "x" }, tokenA)).status).toBe(400); // missing username
    expect((await req("PUT", "/auth/profile", { name: "n", username: "u" })).status).toBe(401); // unauth

    const newName = `Renamed_${stamp}`;
    const okRes = await req("PUT", "/auth/profile", { name: newName, username: `ren_${stamp}` }, tokenA);
    expect((await okRes.json()).success).toBe(true);

    // create user B, then A trying to take B's username -> 400
    await req("POST", "/auth/signup", { email: emailB, password: "pw123456", name: "User B", username: usernameB });
    expect((await req("PUT", "/auth/profile", { name: "A", username: usernameB }, tokenA)).status).toBe(400);
  });

  // --- chats: authed lifecycle ---
  test("chat create / list / get / duplicate / delete", async () => {
    const now = new Date().toISOString();
    const created = await (await req("POST", "/chats", {
      title: "T", rag: "react", model: "gpt-5.5",
      messages: [{ role: "user", content: "hi" }], tags: ["t1"], folder: "F", pinned: true, pinnedAt: now,
    }, tokenA)).json();
    const id = created.id;
    expect(id).toBeTruthy();
    expect(created._anonymous).toBeUndefined();

    const list = await (await req("GET", "/chats", undefined, tokenA)).json();
    expect(list.chats.find((c: any) => c.id === id)?.tags).toEqual(["t1"]);

    const got = await (await req("GET", `/chats/${id}`, undefined, tokenA)).json();
    expect(got.messages).toHaveLength(1);

    // update via upsert (same id) preserves and edits
    const upd = await (await req("POST", "/chats", { id, title: "T2" }, tokenA)).json();
    expect(upd.title).toBe("T2");

    const dup = await (await req("POST", `/chats/${id}/duplicate`, {}, tokenA)).json();
    expect(dup.id).not.toBe(id);
    expect(dup.title).toMatch(/\(copy\)$/);

    expect((await (await req("DELETE", `/chats/${id}`, undefined, tokenA)).json()).success).toBe(true);
    expect((await req("DELETE", `/chats/${id}`, undefined, tokenA)).status).toBe(404);
    expect((await req("GET", `/chats/missing-id`, undefined, tokenA)).status).toBe(404);

    // cleanup duplicate
    await req("DELETE", `/chats/${dup.id}`, undefined, tokenA);
  });

  test("append-only message save adds a turn's delta without resending the chat (T52)", async () => {
    const created = await (await req("POST", "/chats", {
      title: "Conv", rag: "react", messages: [{ role: "user", content: "q1" }, { role: "assistant", content: "a1" }],
    }, tokenA)).json();
    const id = created.id;

    // Append the next turn's two messages only.
    const appended = await req("POST", `/chats/${id}/messages`, {
      messages: [{ role: "user", content: "q2" }, { role: "assistant", content: "a2" }], title: "Renamed",
    }, tokenA);
    expect(appended.status).toBe(200);

    const got = await (await req("GET", `/chats/${id}`, undefined, tokenA)).json();
    expect(got.messages.map((m: any) => m.content)).toEqual(["q1", "a1", "q2", "a2"]);
    expect(got.title).toBe("Renamed"); // metadata COALESCE applied

    // Guards: empty delta -> 400, unknown chat -> 404.
    expect((await req("POST", `/chats/${id}/messages`, { messages: [] }, tokenA)).status).toBe(400);
    expect((await req("POST", `/chats/nope/messages`, { messages: [{ role: "user", content: "x" }] }, tokenA)).status).toBe(404);

    await req("DELETE", `/chats/${id}`, undefined, tokenA);
  });

  test("chats paginate by cursor; curated set + server search (T51)", async () => {
    // Seed: 3 recents (unpinned/unfoldered) + 1 pinned + 1 foldered.
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const c = await (await req("POST", "/chats", { title: `recent ${i}`, rag: "react" }, tokenA)).json();
      ids.push(c.id);
    }
    const pinned = await (await req("POST", "/chats", { title: "pinned one", rag: "react", pinned: true, pinnedAt: new Date().toISOString() }, tokenA)).json();
    const foldered = await (await req("POST", "/chats", { title: "foldered one", rag: "react", folder: "Box" }, tokenA)).json();

    // Page 1 with limit=2: curated (pinned + foldered) always present + first 2 recents + a cursor.
    const p1 = await (await req("GET", "/chats?limit=2", undefined, tokenA)).json();
    const p1ids = p1.chats.map((c: any) => c.id);
    expect(p1ids).toContain(pinned.id);
    expect(p1ids).toContain(foldered.id);
    expect(p1.nextCursor).toBeTruthy();

    // Page 2 follows the cursor and returns only recents, no overlap with page 1.
    const p2 = await (await req("GET", `/chats?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`, undefined, tokenA)).json();
    expect(p2.chats.every((c: any) => !p1ids.includes(c.id))).toBe(true);
    expect(p2.chats.every((c: any) => !c.pinned && !c.folder)).toBe(true);

    // Server search reaches a chat by title regardless of which page it's on.
    const s = await (await req("GET", "/chats/search?q=foldered", undefined, tokenA)).json();
    expect(s.chats.some((c: any) => c.id === foldered.id)).toBe(true);
    expect((await (await req("GET", "/chats/search?q=", undefined, tokenA)).json()).chats).toEqual([]);

    for (const id of [...ids, pinned.id, foldered.id]) await req("DELETE", `/chats/${id}`, undefined, tokenA);
  });

  // --- chats: guest mode ---
  test("guest chat endpoints behave correctly", async () => {
    expect(await (await req("GET", "/chats")).json()).toEqual({ chats: [], nextCursor: null });

    const anon = await (await req("POST", "/chats", { title: "G", rag: "vue" })).json();
    expect(anon._anonymous).toBe(true);
    expect(anon.id).toBeTruthy();

    expect((await req("GET", "/chats/whatever")).status).toBe(401); // guest get-by-id
    expect((await req("POST", "/chats/whatever/duplicate", {})).status).toBe(401); // guest duplicate
    expect((await (await req("DELETE", "/chats/whatever")).json())._anonymous).toBe(true); // guest delete
  });

  // --- misc routes ---
  test("/rags lists the available sources with the expected shape", async () => {
    // Count is data-dependent (sources can be pruned/rebuilt), so assert structure,
    // not a hardcoded number. Every entry is derived from a `rag_<name>` table.
    const rags = await (await req("GET", "/rags")).json();
    expect(Array.isArray(rags)).toBe(true);
    for (const r of rags) {
      expect(typeof r.name).toBe("string");
      expect(r.name.length).toBeGreaterThan(0);
      expect(typeof r.label).toBe("string");
      expect(Array.isArray(r.suggestions)).toBe(true);
    }
  });

  test("validation: /generate-title requires its fields (no external calls)", async () => {
    expect((await req("POST", "/generate-title", {})).status).toBe(400);
  });

  test("admin RAG endpoints: gating, validation, and SSRF guard (T39)", async () => {
    // Anonymous and non-admin are rejected.
    expect((await req("GET", "/admin/sources")).status).toBe(403);
    expect((await req("GET", "/admin/sources", undefined, tokenA)).status).toBe(403);

    // Promote userA to admin (requireAdmin reads the DB column live).
    await sql`UPDATE users SET is_admin = true WHERE id = ${userIdA}`;

    const listRes = await req("GET", "/admin/sources", undefined, tokenA);
    expect(listRes.status).toBe(200);
    expect(Array.isArray(await listRes.json())).toBe(true);

    // Bad body -> 400 (no scrape).
    expect((await req("POST", "/admin/sources", { name: "x" }, tokenA)).status).toBe(400);
    expect((await req("POST", "/admin/sources", { name: "x", urls: [] }, tokenA)).status).toBe(400);

    // SSRF guard refuses localhost / cloud-metadata / non-http(s) (400, no scrape).
    expect((await req("POST", "/admin/sources", { name: "x", urls: ["http://localhost/x"] }, tokenA)).status).toBe(400);
    expect((await req("POST", "/admin/sources", { name: "x", urls: ["http://169.254.169.254/latest/meta-data/"] }, tokenA)).status).toBe(400);
    expect((await req("POST", "/admin/sources", { name: "x", urls: ["ftp://example.com"] }, tokenA)).status).toBe(400);

    // Deleting a nonexistent source -> 404.
    expect((await req("DELETE", "/admin/sources/__nope__", undefined, tokenA)).status).toBe(404);

    await sql`UPDATE users SET is_admin = false WHERE id = ${userIdA}`;
  });

  test("admin RAG endpoints: PUT config, refresh guards, suggest validation (T39/T27)", async () => {
    const src = `admincfg_${stamp}`;

    // Mutations are admin-gated too (userA is non-admin at this point).
    await sql`UPDATE users SET is_admin = false WHERE id = ${userIdA}`;
    expect((await req("PUT", `/admin/sources/${src}`, { label: "x" }, tokenA)).status).toBe(403);
    expect((await req("POST", `/admin/sources/${src}/refresh`, {}, tokenA)).status).toBe(403);
    expect((await req("POST", "/admin/suggest", { name: src }, tokenA)).status).toBe(403);

    // Promote and exercise the real behavior.
    await sql`UPDATE users SET is_admin = true WHERE id = ${userIdA}`;

    // PUT updates label/config WITHOUT re-ingest, preserving status + chunkCount.
    await db.upsertSource({ name: src, label: "Old", urls: ["https://ex.dev"], config: {}, status: "ready", chunkCount: 5 });
    const put = await req("PUT", `/admin/sources/${src}`, { label: "New", config: { playground: { enabled: true } } }, tokenA);
    expect(put.status).toBe(200);
    const after = await db.getSource(src);
    expect(after.label).toBe("New");
    expect(after.config.playground.enabled).toBe(true);
    expect(after.status).toBe("ready");   // not flipped to ingesting
    expect(after.chunkCount).toBe(5);     // preserved (no re-embed)

    // PUT on an unknown source -> 404.
    expect((await req("PUT", `/admin/sources/__nope_${stamp}__`, { label: "x" }, tokenA)).status).toBe(404);

    // Re-adding an existing name is refused and leaves the source untouched.
    const dup = await req("POST", "/admin/sources", { name: src, urls: ["http://1.1.1.1/"] }, tokenA);
    expect(dup.status).toBe(409);
    expect(await db.getSource(src)).toEqual(after);

    // Refreshing an unknown source -> 404; only one of two racing refreshes can claim it.
    expect((await req("POST", `/admin/sources/nope_${stamp}/refresh`, {}, tokenA)).status).toBe(404);
    const claims = await Promise.all([db.claimSourceForIngest(src), db.claimSourceForIngest(src)]);
    expect(claims.filter(Boolean).length).toBe(1);

    // refresh refuses while already ingesting (409, no job started).
    await db.setSourceStatus(src, "ingesting");
    expect((await req("POST", `/admin/sources/${src}/refresh`, {}, tokenA)).status).toBe(409);

    // refresh SSRF-checks body URLs BEFORE flipping status / starting a job.
    await db.setSourceStatus(src, "ready");
    expect((await req("POST", `/admin/sources/${src}/refresh`, { urls: ["http://10.0.0.1/"] }, tokenA)).status).toBe(400);
    expect((await db.getSource(src)).status).toBe("ready"); // unchanged — no job kicked off

    // suggest requires a name (rejects before any OpenAI call).
    expect((await req("POST", "/admin/suggest", {}, tokenA)).status).toBe(400);

    await db.deleteSource(src);
    await sql`UPDATE users SET is_admin = false WHERE id = ${userIdA}`;
  });

  // --- OpenAI-backed routes via the test seam (T27) ---
  test("/ask streams metadata + content + followups (mocked OpenAI)", async () => {
    setOpenAIForTests(fakeOpenAI);
    const src = `asktest_${stamp}`;
    await db.upsertSource({ name: src, label: "AskTest", urls: ["https://x.dev"], config: {}, status: "ready" });
    await db.insertChunks(src, [
      { url: "https://x.dev/widgets", chunkIndex: 0, text: "A widget is a small reusable UI component.", embedding: FAKE_EMBEDDING },
    ]);

    const res = await req("POST", "/ask", { messages: [{ role: "user", content: "What is a widget?" }], rag: src });
    expect(res.status).toBe(200);

    const events: any[] = [];
    let text = "";
    await readSSE(res, (d) => {
      if (d && typeof d === "object" && d.type) events.push(d);
      else if (typeof d === "string") text += d;
    });

    const meta = events.find((e) => e.type === "metadata");
    expect(meta).toBeTruthy();
    expect(meta.isRelevant).toBe(true);           // identical embeddings -> distance ~0
    expect(typeof meta.confidence).toBe("number");
    expect(meta.sources).toEqual(["https://x.dev/widgets"]);
    expect(text).toBe("Hello world");             // streamed deltas, in order
    expect(events.find((e) => e.type === "followups")?.questions).toEqual(["q1", "q2", "q3"]);

    // No rag → resolve to a configured source instead of the old hardcoded "tailwind" (T67).
    const noRag = await req("POST", "/ask", { messages: [{ role: "user", content: "hi" }] });
    expect(noRag.status).toBe(200);
    await readSSE(noRag, () => {});

    await db.deleteSource(src);
  });

  test("/ask reports an upstream failure mid-answer instead of ending cleanly", async () => {
    setOpenAIForTests({
      ...fakeOpenAI,
      chat: { completions: { create: async () => (async function* () {
        yield { choices: [{ delta: { content: "Partial " } }] };
        throw new Error("upstream exploded");
      })() } },
    });
    const events: any[] = [];
    const res = await req("POST", "/ask", { messages: [{ role: "user", content: "hi" }], rag: "whatever" });
    const completed = await readSSE(res, (e) => events.push(e));
    setOpenAIForTests(fakeOpenAI);

    expect(completed).toBe(false);
    const error = events.find((e) => e?.type === "error");
    expect(error).toBeTruthy();
    expect(error.error).not.toContain("exploded"); // upstream details stay in the server log
  });

  test("/ask explains an OpenAI refusal instead of returning a bare 500", async () => {
    const refuse = (status: number) => async () => { throw Object.assign(new Error("secret detail"), { status }); };
    const ask = () => req("POST", "/ask", { messages: [{ role: "user", content: "hi" }], rag: "whatever" });

    setOpenAIForTests({ ...fakeOpenAI, embeddings: { create: refuse(429) } });
    const noCredit = await ask();
    setOpenAIForTests({ ...fakeOpenAI, chat: { completions: { create: refuse(401) } } });
    const badKey = await ask();
    setOpenAIForTests(fakeOpenAI);

    expect(noCredit.status).toBe(502);
    expect((await noCredit.json()).error).toContain("out of credit");
    expect(badKey.status).toBe(502);
    const { error } = await badKey.json();
    expect(error).toContain("OPENAI_API_KEY");
    expect(error).not.toContain("secret detail");
  });

  test("/ask rejects other models and malformed input before calling OpenAI", async () => {
    const ok = { role: "user", content: "hi" };
    for (const body of [
      { messages: [ok], model: "some-expensive-model" },
      { messages: [] },
      { messages: [{ role: "system", content: "x" }, ok] },
      { messages: [{ role: "user", content: "x".repeat(16_001) }] },
      { messages: [ok], rag: "r".repeat(101) },
    ]) expect((await req("POST", "/ask", body)).status).toBe(400);
  });

  test("/ask aborts the upstream OpenAI stream when the client disconnects (T55)", async () => {
    let sawAbort = false;
    const slowOpenAI = {
      embeddings: { create: async () => ({ data: [{ embedding: FAKE_EMBEDDING }] }) },
      chat: {
        completions: {
          create: async (opts: any, reqOpts: any) => {
            if (!opts.stream) return { choices: [{ message: { content: "[]" } }] };
            const signal: AbortSignal | undefined = reqOpts?.signal;
            return (async function* () {
              yield { choices: [{ delta: { content: "partial " } }] };
              // Block until the request is aborted (client disconnect → ReadableStream.cancel).
              await new Promise<void>((resolve) => {
                if (signal?.aborted) return resolve();
                signal?.addEventListener("abort", () => resolve());
              });
              sawAbort = signal?.aborted ?? false;
            })();
          },
        },
      },
    };
    setOpenAIForTests(slowOpenAI);
    const src = `aborttest_${stamp}`;
    await db.upsertSource({ name: src, label: "AbortTest", urls: ["https://x.dev"], config: {}, status: "ready" });
    await db.insertChunks(src, [{ url: "u", chunkIndex: 0, text: "x", embedding: FAKE_EMBEDDING }]);

    const ac = new AbortController();
    const res = await fetch(BASE + "/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], rag: src }),
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();                 // first frame arrives → stream is live
    ac.abort();                          // client disconnects mid-stream
    await reader.cancel().catch(() => {});

    for (let i = 0; i < 40 && !sawAbort; i++) await new Promise((r) => setTimeout(r, 25));
    expect(sawAbort).toBe(true);         // server stopped pulling tokens from OpenAI

    setOpenAIForTests(fakeOpenAI);
    await db.deleteSource(src);
  });

  test("/generate-title returns a model title (mocked OpenAI)", async () => {
    setOpenAIForTests(fakeOpenAI);
    const r = await req("POST", "/generate-title", { message: "How do I create a table?" });
    expect(r.status).toBe(200);
    expect((await r.json()).title).toBe("A Test Title");
  });

  test("/admin/suggest returns grounded chips for an admin (mocked OpenAI)", async () => {
    setOpenAIForTests(fakeOpenAI);
    await sql`UPDATE users SET is_admin = true WHERE id = ${userIdA}`;
    const r = await req("POST", "/admin/suggest", { name: `sug_${stamp}`, label: "Widgets" }, tokenA);
    expect(r.status).toBe(200);
    const { suggestions } = await r.json();
    expect(suggestions).toEqual([
      { label: "A", prompt: "pa" },
      { label: "B", prompt: "pb" },
    ]);
    await sql`UPDATE users SET is_admin = false WHERE id = ${userIdA}`;
  });
});
