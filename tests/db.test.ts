import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import {
  sql, dbReady, initDb,
  toPgTextArray, parseMessages,
  createUser, getUserByEmail, getUserById, isUsernameTaken, updateProfile,
  saveChatForUser, listCuratedChats, listRecentChats, searchChatsForUser, getChatForUser, deleteChatForUser,
  storeRefreshToken, rotateRefreshToken, revokeRefreshFamily, deleteUserRefreshTokens,
  type Chat,
} from "../db";
import { hashPassword, generateRefreshToken, hashRefreshToken } from "../auth";

const NIL = "00000000-0000-0000-0000-000000000000";

describe("db: pure helpers", () => {
  test("toPgTextArray builds a Postgres array literal", () => {
    expect(toPgTextArray(undefined)).toBe("{}");
    expect(toPgTextArray([])).toBe("{}");
    expect(toPgTextArray(["a", "b"])).toBe('{"a","b"}');
  });

  test("toPgTextArray escapes quotes and backslashes", () => {
    expect(toPgTextArray(['he said "hi"'])).toBe('{"he said \\"hi\\""}');
    expect(toPgTextArray(["c\\d"])).toBe('{"c\\\\d"}');
  });

  test("parseMessages handles arrays, JSON strings, and junk", () => {
    const arr = [{ role: "user", content: "x" }] as any;
    expect(parseMessages(arr)).toBe(arr);
    expect(parseMessages('[{"role":"user","content":"x"}]')).toHaveLength(1);
    expect(parseMessages("not json")).toEqual([]);
    expect(parseMessages(null)).toEqual([]);
    expect(parseMessages(42)).toEqual([]);
  });
});

const integration = dbReady ? describe : describe.skip;

integration("db: Postgres data layer", () => {
  const email = `dbtest_${Date.now()}_${Math.floor(Math.random() * 1e6)}@example.com`;
  let username = `dbtest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let userId = "";
  let chatId = "";

  beforeAll(async () => {
    await initDb();
    const u = await createUser(email, await hashPassword("pw123456"), "Test Name", username);
    userId = u.id;
  });

  afterAll(async () => {
    if (userId) await sql!`DELETE FROM users WHERE id = ${userId}`; // cascades chats + tokens
  });

  test("createUser persisted the row", async () => {
    const u = await getUserById(userId);
    expect(u?.email).toBe(email);
    expect(u?.name).toBe("Test Name");
    expect(u?.username).toBe(username);
  });

  test("getUserByEmail returns the password hash", async () => {
    const u = await getUserByEmail(email);
    expect(u?.id).toBe(userId);
    expect(typeof u?.password_hash).toBe("string");
  });

  test("is_admin defaults false and is read back after promotion (T38)", async () => {
    expect((await getUserById(userId))?.isAdmin).toBe(false);
    expect((await getUserByEmail(email))?.isAdmin).toBe(false);
    await sql!`UPDATE users SET is_admin = true WHERE id = ${userId}`;
    expect((await getUserById(userId))?.isAdmin).toBe(true);
    await sql!`UPDATE users SET is_admin = false WHERE id = ${userId}`; // reset
  });

  test("getUserById returns null for a missing user", async () => {
    expect(await getUserById(NIL)).toBeNull();
  });

  test("isUsernameTaken respects the exclude id", async () => {
    expect(await isUsernameTaken(username, NIL)).toBe(true);
    expect(await isUsernameTaken(username, userId)).toBe(false); // excludes self
    expect(await isUsernameTaken(`free_${Date.now()}`, NIL)).toBe(false);
  });

  test("updateProfile changes name + username", async () => {
    username = `renamed_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    await updateProfile(userId, "Renamed", username);
    const u = await getUserById(userId);
    expect(u?.name).toBe("Renamed");
    expect(u?.username).toBe(username);
  });

  test("saveChatForUser + getChatForUser round-trip messages/tags/folder/pinned", async () => {
    const now = new Date().toISOString();
    chatId = `chat_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const chat: Chat = {
      id: chatId, title: "Hello", rag: "react", model: "gpt-5.5",
      messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello!" }],
      createdAt: now, updatedAt: now, tags: ["a", "b"], folder: "Work", pinned: true, pinnedAt: now,
    };
    const res = await saveChatForUser(chat, userId);
    expect(res.error).toBeUndefined();

    const got = await getChatForUser(chatId, userId);
    expect(got?.messages).toHaveLength(2);
    expect(got?.messages[1].content).toBe("hello!");
    expect(got?.tags).toEqual(["a", "b"]);
    expect(got?.folder).toBe("Work");
    expect(got?.pinned).toBe(true);
  });

  test("saveChatForUser handles empty messages + tags", async () => {
    const now = new Date().toISOString();
    const id = `chat_empty_${Date.now()}`;
    const res = await saveChatForUser(
      { id, title: "Empty", rag: "vue", model: "gpt-5.5", messages: [], createdAt: now, updatedAt: now, tags: [] },
      userId,
    );
    expect(res.error).toBeUndefined();
    const got = await getChatForUser(id, userId);
    expect(got?.tags).toEqual([]);
    expect(got?.messages).toEqual([]);
  });

  test("chat listing: curated (pinned/foldered), keyset recents, search (T51)", async () => {
    // From the round-trip tests above: one pinned+foldered "Hello" (curated) and one
    // unfoldered/unpinned "Empty" (a recent).
    const curated = await listCuratedChats(userId, false);
    expect(curated.some((c) => c.title === "Hello")).toBe(true);
    expect(curated.every((c) => c.pinned || c.folder)).toBe(true);

    const recents = await listRecentChats(userId, false, null, 50);
    expect(recents.some((c) => c.title === "Empty")).toBe(true);
    expect(recents.every((c) => !c.pinned && !c.folder)).toBe(true);
    const times = recents.map((c) => new Date(c.updatedAt).getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a)); // newest-first

    // keyset: a cursor at the first recent excludes it from the next page
    if (recents.length > 0) {
      const first = recents[0];
      const after = await listRecentChats(userId, false, { updatedAt: first.updatedAt, id: first.id }, 50);
      expect(after.some((c) => c.id === first.id)).toBe(false);
    }

    expect((await searchChatsForUser(userId, "Hello", 50)).some((c) => c.title === "Hello")).toBe(true);
  });

  test("getChatForUser enforces ownership", async () => {
    expect(await getChatForUser(chatId, NIL)).toBeNull();
  });

  test("upsert cannot hijack another user's chat", async () => {
    const now = new Date().toISOString();
    const res = await saveChatForUser(
      { id: chatId, title: "hijack", rag: "react", model: "gpt-5.5", messages: [], createdAt: now, updatedAt: now },
      NIL,
    );
    expect(res.error).toBeTruthy();
    // original is untouched
    expect((await getChatForUser(chatId, userId))?.title).toBe("Hello");
  });

  test("deleteChatForUser returns true then false", async () => {
    expect(await deleteChatForUser(chatId, userId)).toBe(true);
    expect(await deleteChatForUser(chatId, userId)).toBe(false); // already gone
  });

  test("refresh tokens: single-use rotation, reuse revokes the family, grace, expiry (T50)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);

    // store + rotate once (single-use)
    const fam = crypto.randomUUID();
    const t1 = generateRefreshToken();
    await storeRefreshToken(hashRefreshToken(t1), userId, nowSec + 100, fam);
    const r1 = await rotateRefreshToken(hashRefreshToken(t1), 0);
    expect(r1.status).toBe("ok");
    expect(r1.status === "ok" && r1.userId).toBe(userId);
    expect(r1.status === "ok" && r1.familyId).toBe(fam);

    // chain a successor into the same family, then replay the already-used t1 (grace 0):
    // reuse is detected and the WHOLE family is revoked.
    const t2 = generateRefreshToken();
    await storeRefreshToken(hashRefreshToken(t2), userId, nowSec + 100, fam);
    expect((await rotateRefreshToken(hashRefreshToken(t1), 0)).status).toBe("reuse");
    expect((await rotateRefreshToken(hashRefreshToken(t2), 0)).status).toBe("invalid"); // family gone

    // grace window: a fresh replay within graceMs is benign (not a breach), family survives
    const fam3 = crypto.randomUUID();
    const t3 = generateRefreshToken();
    await storeRefreshToken(hashRefreshToken(t3), userId, nowSec + 100, fam3);
    await rotateRefreshToken(hashRefreshToken(t3), 10_000); // marks used (used_at = now)
    const t4 = generateRefreshToken();
    await storeRefreshToken(hashRefreshToken(t4), userId, nowSec + 100, fam3);
    expect((await rotateRefreshToken(hashRefreshToken(t3), 10_000)).status).toBe("invalid"); // grace, not reuse
    expect((await rotateRefreshToken(hashRefreshToken(t4), 10_000)).status).toBe("ok"); // family intact

    // expired token cannot rotate
    const t5 = generateRefreshToken();
    await storeRefreshToken(hashRefreshToken(t5), userId, nowSec - 100, crypto.randomUUID());
    expect((await rotateRefreshToken(hashRefreshToken(t5), 0)).status).toBe("invalid");

    // bulk delete
    const t6 = generateRefreshToken();
    await storeRefreshToken(hashRefreshToken(t6), userId, nowSec + 100, crypto.randomUUID());
    await deleteUserRefreshTokens(userId);
    expect((await rotateRefreshToken(hashRefreshToken(t6), 0)).status).toBe("invalid");
  });

  test("revokeRefreshFamily kills the whole lineage (logout) (T50)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const fam = crypto.randomUUID();
    const a = generateRefreshToken();
    const b = generateRefreshToken();
    await storeRefreshToken(hashRefreshToken(a), userId, nowSec + 100, fam);
    await storeRefreshToken(hashRefreshToken(b), userId, nowSec + 100, fam);
    await revokeRefreshFamily(hashRefreshToken(a));
    expect((await rotateRefreshToken(hashRefreshToken(a), 0)).status).toBe("invalid");
    expect((await rotateRefreshToken(hashRefreshToken(b), 0)).status).toBe("invalid");
  });
});
