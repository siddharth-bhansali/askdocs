// db.ts — Postgres data layer (replaces Supabase). Uses Bun's native SQL client.
import { SQL } from "bun";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "./log";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  log.warn("DATABASE_URL not set. Auth and chat persistence will not work.");
}

export const sql = databaseUrl ? new SQL(databaseUrl) : null;
export const dbReady = !!sql;

// ---- types ----

// Cross-boundary contracts live in types.ts (T66); re-exported here so existing `./db` imports
// (server.ts, tests) keep resolving them.
import type { Message, Chat, ChatSummary, RagSourceConfig } from "./types";
export type { Message, Chat, ChatSummary, RagSourceConfig } from "./types";

export interface DbUser {
  id: string;
  email: string;
  name: string | null;
  username: string | null;
  isAdmin: boolean;
}

// ---- RAG source/chunk types (pgvector) ----

export interface RagProgress {
  stage?: string;
  message?: string;
  pct?: number | null;
}

export interface RagSource {
  name: string;
  label: string;
  urls: string[];
  config: RagSourceConfig;
  chunkCount: number;
  status: string; // 'ready' | 'ingesting' | 'error' | 'empty'
  progress: RagProgress;
  updatedAt: string;
}

// A chunk ready to be embedded into rag_chunks (embedding is the full 3072-dim vector).
export interface NewChunk {
  url: string | null;
  chunkIndex: number;
  text: string;
  embedding: number[];
}

export interface ContextChunk {
  url: string | null;
  text: string;
  distance: number; // pgvector cosine distance (0 = identical direction, larger = less similar)
}

// A raw scraped page, retained so extraction/chunking can be re-run without re-crawling.
export interface RagPage {
  source: string;
  url: string;
  contentType: string; // 'html' | 'md' | 'mdx'
  raw: string;
  scrapedAt?: string;
}

const toISO = (v: unknown): string =>
  v instanceof Date ? v.toISOString() : v ? new Date(v as string).toISOString() : "";

// Bun's SQL client returns jsonb columns as raw JSON strings (not parsed).
export const parseMessages = (v: unknown): Message[] => {
  if (Array.isArray(v)) return v as Message[];
  if (typeof v === "string") {
    try { return JSON.parse(v); } catch { return []; }
  }
  return [];
};

// Bun's SQL client serializes JS arrays as `a,b`, which Postgres rejects for a
// text[] column. Build a proper array literal (e.g. {"a","b"}) and cast it.
export const toPgTextArray = (arr: string[] | undefined): string =>
  !arr || arr.length === 0
    ? "{}"
    : "{" + arr.map((s) => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"').join(",") + "}";

// Same problem for vectors: build a bracketed pgvector literal (e.g. [0.1,0.2,…])
// and insert/query it as `${toPgVector(e)}::halfvec`.
export const toPgVector = (v: number[]): string => "[" + v.join(",") + "]";

// Embedding model + dimension (T53), centralized so ingest, query, and schema stay in lockstep.
// Default text-embedding-3-small @1536 dims — ~6.5x cheaper API + half the storage of the old
// -large@3072, at a small retrieval-quality cost. Overridable via env, but stored and query vectors
// must come from the same model: switching EMBED_MODEL means refreshing every source, and changing
// EMBED_DIM also needs a migration to resize the column (assertEmbedDim refuses to boot otherwise).
export const EMBED_MODEL = process.env.EMBED_MODEL || "text-embedding-3-small";
export const EMBED_DIM = Number(process.env.EMBED_DIM) || 1536;

// ---- schema / migrations ----

// Forward-only SQL migrations live in ./migrations/NNNN_*.sql and are applied in filename order,
// each recorded in schema_migrations so it runs exactly once. To change the schema, add a new
// numbered file — never edit an applied one. (Replaces the old pile of in-code idempotent
// ALTER/UPDATE statements.)
export async function runMigrations(): Promise<void> {
  if (!sql) return;
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;
  const dir = join(import.meta.dir, "migrations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const applied = new Set<string>(
    (await sql`SELECT version FROM schema_migrations`).map((r: any) => r.version),
  );
  for (const file of files) {
    const version = file.replace(/\.sql$/, "");
    if (applied.has(version)) continue;
    const text = readFileSync(join(dir, file), "utf8");
    await sql.begin(async (tx: any) => {
      await tx.unsafe(text);
      await tx`INSERT INTO schema_migrations (version) VALUES (${version})`;
    });
    log.info("migrate.applied", { version });
  }
}

// Fail at boot, with instructions, if EMBED_DIM doesn't match the rag_chunks column. Otherwise the
// mismatch only surfaces as failed ingests and empty retrieval. Not auto-resized: that would mean
// deleting every stored embedding because of an env change.
export async function assertEmbedDim(expected = EMBED_DIM): Promise<void> {
  if (!sql) return;
  const rows = await sql`
    SELECT atttypmod AS dim FROM pg_attribute
    WHERE attrelid = 'rag_chunks'::regclass AND attname = 'embedding'
  `;
  const actual = Number(rows[0]?.dim);
  if (actual !== expected) {
    throw new Error(
      `EMBED_DIM is ${expected} but rag_chunks.embedding is halfvec(${actual}). Set EMBED_DIM=${actual}, or add a ` +
      `migration that empties rag_chunks and resizes the column, then refresh every source.`,
    );
  }
}

// Run pending migrations, then per-boot reconciliation that is NOT schema (so not a migration):
// any source left 'ingesting' by a crashed/restarted server is stale — mark it errored so it can
// be re-run (refresh is blocked while 'ingesting').
export async function initDb(): Promise<void> {
  if (!sql) return;
  await runMigrations();
  await assertEmbedDim();
  await sql`UPDATE rag_sources SET status = 'error' WHERE status = 'ingesting'`;
}

// ---- users ----

export async function createUser(
  email: string,
  passwordHash: string,
  name?: string,
  username?: string,
): Promise<DbUser> {
  const rows = await sql!`
    INSERT INTO users (email, password_hash, name, username)
    VALUES (${email}, ${passwordHash}, ${name ?? null}, ${username ?? null})
    RETURNING id, email, name, username, is_admin AS "isAdmin"
  `;
  return rows[0] as DbUser;
}

export async function getUserByEmail(
  email: string,
): Promise<(DbUser & { password_hash: string }) | null> {
  const rows = await sql!`
    SELECT id, email, name, username, password_hash, is_admin AS "isAdmin" FROM users WHERE email = ${email}
  `;
  return (rows[0] as DbUser & { password_hash: string }) ?? null;
}

export async function getUserById(id: string): Promise<DbUser | null> {
  const rows = await sql!`SELECT id, email, name, username, is_admin AS "isAdmin" FROM users WHERE id = ${id}`;
  return (rows[0] as DbUser) ?? null;
}

export async function isUsernameTaken(username: string, excludeUserId: string): Promise<boolean> {
  const rows = await sql!`
    SELECT 1 FROM users WHERE username = ${username} AND id <> ${excludeUserId} LIMIT 1
  `;
  return rows.length > 0;
}

export async function updateProfile(
  userId: string,
  name: string,
  username: string,
): Promise<void> {
  await sql!`
    UPDATE users SET name = ${name}, username = ${username}, updated_at = now()
    WHERE id = ${userId}
  `;
}

// ---- chats (ownership enforced in every query via user_id) ----

const chatRowToSummary = (c: any): ChatSummary => ({
  id: c.id,
  title: c.title,
  rag: c.rag,
  updatedAt: toISO(c.updated_at),
  archived: c.archived ?? false,
  pinned: c.pinned ?? false,
  pinnedAt: c.pinned_at ? toISO(c.pinned_at) : null,
  folder: c.folder ?? null,
  tags: c.tags ?? [],
});

// Pagination model (T51): the sidebar groups by folder + pins the curated set, so page 1 loads
// ALL pinned-or-foldered chats of a view (bounded, keeps grouping correct) and the client then
// lazy-loads the flat tail of unpinned/unfoldered "recents" via keyset cursor.

// All pinned-or-foldered chats for a view (archived flag). Bounded curated set, always page 1.
export async function listCuratedChats(userId: string, archived: boolean): Promise<ChatSummary[]> {
  const rows = await sql!`
    SELECT id, title, rag, updated_at, archived, pinned, pinned_at, folder, tags
    FROM chats
    WHERE user_id = ${userId} AND archived = ${archived}
      AND (pinned = true OR folder IS NOT NULL)
    ORDER BY updated_at DESC, id DESC
  `;
  return rows.map(chatRowToSummary);
}

// One keyset page of the flat tail: unpinned, unfoldered chats of a view, newest-first.
export async function listRecentChats(
  userId: string,
  archived: boolean,
  cursor: { updatedAt: string; id: string } | null,
  limit: number,
): Promise<ChatSummary[]> {
  const rows = cursor
    ? await sql!`
        SELECT id, title, rag, updated_at, archived, pinned, pinned_at, folder, tags
        FROM chats
        WHERE user_id = ${userId} AND archived = ${archived}
          AND pinned = false AND folder IS NULL
          AND (updated_at < ${cursor.updatedAt}::timestamptz
               OR (updated_at = ${cursor.updatedAt}::timestamptz AND id < ${cursor.id}))
        ORDER BY updated_at DESC, id DESC
        LIMIT ${limit}
      `
    : await sql!`
        SELECT id, title, rag, updated_at, archived, pinned, pinned_at, folder, tags
        FROM chats
        WHERE user_id = ${userId} AND archived = ${archived}
          AND pinned = false AND folder IS NULL
        ORDER BY updated_at DESC, id DESC
        LIMIT ${limit}
      `;
  return rows.map(chatRowToSummary);
}

// Server-side search across ALL of a user's chats (title / rag / tags), so ⌘K reaches chats
// beyond the lazily-loaded sidebar pages.
export async function searchChatsForUser(userId: string, q: string, limit: number): Promise<ChatSummary[]> {
  const like = `%${q}%`;
  const rows = await sql!`
    SELECT id, title, rag, updated_at, archived, pinned, pinned_at, folder, tags
    FROM chats
    WHERE user_id = ${userId}
      AND (title ILIKE ${like} OR rag ILIKE ${like} OR array_to_string(tags, ' ') ILIKE ${like})
    ORDER BY updated_at DESC, id DESC
    LIMIT ${limit}
  `;
  return rows.map(chatRowToSummary);
}

export async function getChatForUser(chatId: string, userId: string): Promise<Chat | null> {
  const rows = await sql!`SELECT * FROM chats WHERE id = ${chatId} AND user_id = ${userId}`;
  const c: any = rows[0];
  if (!c) return null;
  return {
    id: c.id,
    title: c.title,
    rag: c.rag,
    model: c.model || "gpt-5.5",
    messages: parseMessages(c.messages),
    createdAt: toISO(c.created_at),
    updatedAt: toISO(c.updated_at),
    archived: c.archived ?? false,
    pinned: c.pinned ?? false,
    pinnedAt: c.pinned_at ? toISO(c.pinned_at) : undefined,
    folder: c.folder ?? undefined,
    tags: c.tags ?? [],
  };
}

export async function saveChatForUser(
  chat: Chat,
  userId: string,
): Promise<{ chat: Chat; error?: string }> {
  try {
    const rows = await sql!`
      INSERT INTO chats (id, user_id, title, rag, model, messages, archived, pinned, pinned_at, folder, tags, created_at, updated_at)
      VALUES (
        ${chat.id}, ${userId}, ${chat.title}, ${chat.rag}, ${chat.model},
        ${JSON.stringify(chat.messages ?? [])}::jsonb,
        ${chat.archived ?? false}, ${chat.pinned ?? false}, ${chat.pinnedAt ?? null},
        ${chat.folder ?? null}, ${toPgTextArray(chat.tags)}::text[], ${chat.createdAt}, ${chat.updatedAt}
      )
      ON CONFLICT (id) DO UPDATE SET
        title = EXCLUDED.title, rag = EXCLUDED.rag, model = EXCLUDED.model,
        messages = EXCLUDED.messages, archived = EXCLUDED.archived, pinned = EXCLUDED.pinned,
        pinned_at = EXCLUDED.pinned_at, folder = EXCLUDED.folder, tags = EXCLUDED.tags,
        updated_at = EXCLUDED.updated_at
      WHERE chats.user_id = ${userId}
      RETURNING id
    `;
    if (rows.length === 0) return { chat, error: "Chat is owned by another user" };
    return { chat };
  } catch (err) {
    log.error("chat.save_failed", { chatId: chat.id, err: err instanceof Error ? err.message : String(err) });
    return { chat, error: err instanceof Error ? err.message : "save failed" };
  }
}

// Append-only message save (T52). The client sends only the turn's new messages instead of the
// whole conversation — that re-transmission was the cost. Server-side this is a transactional
// read-modify-write (FOR UPDATE guards concurrent appends): the `messages` column stores a
// JSON-encoded array (see parseMessages), not a native jsonb array, so we can't `||`-append in
// SQL — we parse, concat, and rewrite in the same encoding. Optional metadata (title on the
// first AI-titled turn, rag/model if changed) updates via COALESCE; null leaves it as-is.
export async function appendChatMessages(
  chatId: string,
  userId: string,
  messages: unknown[],
  meta: { title?: string | null; rag?: string | null; model?: string | null },
): Promise<boolean> {
  if (!sql) return false;
  return await sql.begin(async (tx: any) => {
    const rows = await tx`SELECT messages FROM chats WHERE id = ${chatId} AND user_id = ${userId} FOR UPDATE`;
    if (rows.length === 0) return false;
    const merged = [...parseMessages(rows[0].messages), ...messages];
    await tx`
      UPDATE chats SET
        messages   = ${JSON.stringify(merged)}::jsonb,
        title      = COALESCE(${meta.title ?? null}, title),
        rag        = COALESCE(${meta.rag ?? null}, rag),
        model      = COALESCE(${meta.model ?? null}, model),
        updated_at = now()
      WHERE id = ${chatId} AND user_id = ${userId}
    `;
    return true;
  });
}

export async function deleteChatForUser(chatId: string, userId: string): Promise<boolean> {
  const rows = await sql!`
    DELETE FROM chats WHERE id = ${chatId} AND user_id = ${userId} RETURNING id
  `;
  return rows.length > 0;
}

// ---- refresh tokens ----

export async function storeRefreshToken(
  tokenHash: string,
  userId: string,
  expiresAtSec: number,
  familyId: string,
): Promise<void> {
  await sql!`
    INSERT INTO refresh_tokens (token_hash, user_id, family_id, expires_at)
    VALUES (${tokenHash}, ${userId}, ${familyId}, to_timestamp(${expiresAtSec}))
  `;
}

export type RefreshRotation =
  | { status: "ok"; userId: string; familyId: string | null }
  | { status: "reuse" }
  | { status: "invalid" };

// Rotate a refresh token, single-use, with stolen-token reuse detection (T50). A token is
// marked used (not deleted) on rotation; replaying an already-used token outside a brief grace
// window is treated as a breach and revokes the ENTIRE family (the whole login lineage), so a
// thief and the legitimate client are both forced to re-authenticate. The grace window absorbs
// benign concurrent refreshes (e.g. two browser tabs racing on the same token). All decided in
// one transaction against the DB clock (`now()`), so app/DB clock skew can't affect it.
export async function rotateRefreshToken(tokenHash: string, graceMs: number): Promise<RefreshRotation> {
  if (!sql) return { status: "invalid" };
  return await sql.begin(async (tx: any) => {
    const rows = await tx`
      SELECT user_id, family_id,
             (expires_at <= now()) AS expired,
             (used_at IS NOT NULL) AS used,
             (used_at IS NOT NULL AND used_at < now() - make_interval(secs => ${graceMs} / 1000.0)) AS reuse
      FROM refresh_tokens
      WHERE token_hash = ${tokenHash}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) return { status: "invalid" };
    if (row.expired) {
      await tx`DELETE FROM refresh_tokens WHERE token_hash = ${tokenHash}`;
      return { status: "invalid" };
    }
    if (row.reuse && row.family_id) {
      await tx`DELETE FROM refresh_tokens WHERE family_id = ${row.family_id}`;
      return { status: "reuse" };
    }
    if (row.used) return { status: "invalid" }; // within grace — benign concurrent refresh
    await tx`UPDATE refresh_tokens SET used_at = now() WHERE token_hash = ${tokenHash}`;
    return { status: "ok", userId: row.user_id, familyId: row.family_id ?? null };
  });
}

// Revoke a token's whole family (used by logout). Falls back to deleting the lone token for
// legacy rows that predate family_id.
export async function revokeRefreshFamily(tokenHash: string): Promise<void> {
  await sql!`
    DELETE FROM refresh_tokens
    WHERE token_hash = ${tokenHash}
       OR family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = ${tokenHash})
  `;
}

export async function deleteUserRefreshTokens(userId: string): Promise<void> {
  await sql!`DELETE FROM refresh_tokens WHERE user_id = ${userId}`;
}

// ---- RAG sources + chunks (pgvector) ----

function mapSource(r: any): RagSource {
  return {
    name: r.name,
    label: r.label,
    urls: Array.isArray(r.urls) ? r.urls : [],
    // Bun returns jsonb as a raw string; parse it (already-parsed objects pass through).
    config: typeof r.config === "string" ? JSON.parse(r.config || "{}") : (r.config ?? {}),
    chunkCount: Number(r.chunk_count ?? 0),
    status: r.status,
    progress: typeof r.progress === "string" ? JSON.parse(r.progress || "{}") : (r.progress ?? {}),
    updatedAt: toISO(r.updated_at),
  };
}

// Full upsert of a source row. Callers that want to GROW a field (e.g. union URLs)
// should read the current row first and pass the merged value (read-modify-write).
export async function upsertSource(s: {
  name: string;
  label?: string;
  urls?: string[];
  config?: RagSourceConfig;
  status?: string;
  chunkCount?: number;
}): Promise<void> {
  if (!sql) return;
  await sql`
    INSERT INTO rag_sources (name, label, urls, config, status, chunk_count, updated_at)
    VALUES (
      ${s.name}, ${s.label ?? s.name}, ${toPgTextArray(s.urls)}::text[],
      ${JSON.stringify(s.config ?? {})}::jsonb, ${s.status ?? "ready"}, ${s.chunkCount ?? 0}, now()
    )
    ON CONFLICT (name) DO UPDATE SET
      label = EXCLUDED.label, urls = EXCLUDED.urls, config = EXCLUDED.config,
      status = EXCLUDED.status, chunk_count = EXCLUDED.chunk_count, updated_at = now()
  `;
}

// Insert a brand-new source, already marked 'ingesting'. Returns false (changing nothing) if the
// name is taken, so adding a source can never overwrite an existing one.
export async function createSource(s: {
  name: string; label: string; urls: string[]; config?: RagSourceConfig;
}): Promise<boolean> {
  if (!sql) return false;
  const rows = await sql`
    INSERT INTO rag_sources (name, label, urls, config, status)
    VALUES (${s.name}, ${s.label}, ${toPgTextArray(s.urls)}::text[], ${JSON.stringify(s.config ?? {})}::jsonb, 'ingesting')
    ON CONFLICT (name) DO NOTHING
    RETURNING name
  `;
  return rows.length > 0;
}

// Atomically move a source to 'ingesting'. Returns false if it's missing or already ingesting, so
// two simultaneous refreshes can't both start a job.
export async function claimSourceForIngest(name: string): Promise<boolean> {
  if (!sql) return false;
  const rows = await sql`
    UPDATE rag_sources SET status = 'ingesting', updated_at = now()
    WHERE name = ${name} AND status <> 'ingesting'
    RETURNING name
  `;
  return rows.length > 0;
}

export async function getSource(name: string): Promise<RagSource | null> {
  if (!sql) return null;
  const rows = await sql`
    SELECT name, label, urls, config, chunk_count, status, progress, updated_at
    FROM rag_sources WHERE name = ${name}
  `;
  return rows[0] ? mapSource(rows[0]) : null;
}

export async function getSourceUrls(name: string): Promise<string[] | null> {
  const s = await getSource(name);
  return s ? s.urls : null;
}

export async function listSources(): Promise<RagSource[]> {
  if (!sql) return [];
  const rows = await sql`
    SELECT name, label, urls, config, chunk_count, status, progress, updated_at
    FROM rag_sources ORDER BY label
  `;
  return rows.map(mapSource);
}

export async function setSourceStatus(name: string, status: string, chunkCount?: number): Promise<void> {
  if (!sql) return;
  if (chunkCount === undefined) {
    await sql`UPDATE rag_sources SET status = ${status}, updated_at = now() WHERE name = ${name}`;
  } else {
    await sql`UPDATE rag_sources SET status = ${status}, chunk_count = ${chunkCount}, updated_at = now() WHERE name = ${name}`;
  }
}

// Store the latest progress of a running ingest (polled by the admin UI).
export async function setSourceProgress(name: string, progress: RagProgress): Promise<void> {
  if (!sql) return;
  await sql`UPDATE rag_sources SET progress = ${JSON.stringify(progress)}::jsonb, updated_at = now() WHERE name = ${name}`;
}

export async function deleteSource(name: string): Promise<boolean> {
  if (!sql) return false;
  // ON DELETE CASCADE wipes the source's rag_chunks.
  const rows = await sql`DELETE FROM rag_sources WHERE name = ${name} RETURNING name`;
  return rows.length > 0;
}

// Bulk-insert chunks via multi-row INSERT (batched to bound statement size). `conn` may be
// the top-level sql or a transaction handle, so this composes inside replaceChunks().
async function insertChunksWith(conn: any, source: string, chunks: NewChunk[]): Promise<number> {
  if (chunks.length === 0) return 0;
  const BATCH = 100;
  let inserted = 0;
  for (let i = 0; i < chunks.length; i += BATCH) {
    const slice = chunks.slice(i, i + BATCH);
    const placeholders: string[] = [];
    const params: any[] = [];
    let p = 1;
    for (const c of slice) {
      placeholders.push(`($${p++}, $${p++}, $${p++}, $${p++}, $${p++}::halfvec)`);
      params.push(source, c.url, c.chunkIndex, c.text, toPgVector(c.embedding));
    }
    await conn.unsafe(
      `INSERT INTO rag_chunks (source, url, chunk_index, text, embedding) VALUES ${placeholders.join(",")}`,
      params,
    );
    inserted += slice.length;
  }
  return inserted;
}

export async function insertChunks(source: string, chunks: NewChunk[]): Promise<number> {
  if (!sql) return 0;
  return insertChunksWith(sql, source, chunks);
}

// Transactional full-replace (T36): swap a source's chunks atomically so concurrent /ask
// readers never see an empty source mid-rebuild. Returns the new chunk count.
export async function replaceChunks(source: string, chunks: NewChunk[]): Promise<number> {
  if (!sql) return 0;
  return await sql.begin(async (tx: any) => {
    await tx`DELETE FROM rag_chunks WHERE source = ${source}`;
    const n = await insertChunksWith(tx, source, chunks);
    await tx`UPDATE rag_sources SET chunk_count = ${n}, status = 'ready', updated_at = now() WHERE name = ${source}`;
    return n;
  });
}

// Top-5 nearest chunks for a question embedding, by pgvector cosine distance (`<=>`).
export async function getContextChunks(
  source: string,
  embedding: number[],
  limit = 5,
): Promise<ContextChunk[]> {
  if (!sql) return [];
  const vec = toPgVector(embedding);
  // The HNSW index spans every source and the source filter runs AFTER the index scan, so a plain
  // scan (~40 candidates) can return too few rows when other sources dominate the neighborhood.
  // Iterative scan (pgvector >= 0.8) keeps scanning until the limit is met...
  let rows = await sql.begin(async (tx: any) => {
    await tx.unsafe("SET LOCAL hnsw.iterative_scan = strict_order");
    return await tx`
      SELECT url, text, (embedding <=> ${vec}::halfvec) AS distance
      FROM rag_chunks WHERE source = ${source}
      ORDER BY embedding <=> ${vec}::halfvec
      LIMIT ${limit}
    `;
  });
  // ...up to hnsw.max_scan_tuples. If that still fell short, rank this source's chunks exactly
  // (MATERIALIZED keeps the planner off the HNSW index).
  if (rows.length < limit) {
    rows = await sql`
      WITH candidates AS MATERIALIZED (
        SELECT url, text, (embedding <=> ${vec}::halfvec) AS distance
        FROM rag_chunks WHERE source = ${source}
      )
      SELECT url, text, distance FROM candidates ORDER BY distance LIMIT ${limit}
    `;
  }
  return rows.map((r: any) => ({ url: r.url ?? null, text: r.text, distance: Number(r.distance) }));
}

// A random sample of chunk texts for a source — used to ground auto-generated suggestions.
export async function sampleChunks(source: string, limit = 6): Promise<string[]> {
  if (!sql) return [];
  const rows = await sql`SELECT text FROM rag_chunks WHERE source = ${source} ORDER BY random() LIMIT ${limit}`;
  return rows.map((r: any) => r.text as string);
}

// ---- raw pages ----

// Upsert a scraped page (re-scraping a URL replaces its raw content in place).
export async function upsertPage(
  source: string,
  url: string,
  raw: string,
  contentType = "html",
): Promise<void> {
  if (!sql) return;
  await sql`
    INSERT INTO rag_pages (source, url, content_type, raw)
    VALUES (${source}, ${url}, ${contentType}, ${raw})
    ON CONFLICT (source, url) DO UPDATE SET
      raw = EXCLUDED.raw, content_type = EXCLUDED.content_type, scraped_at = now()
  `;
}

export async function getPagesForSource(source: string): Promise<RagPage[]> {
  if (!sql) return [];
  const rows = await sql`
    SELECT source, url, content_type, raw, scraped_at
    FROM rag_pages WHERE source = ${source} ORDER BY url
  `;
  return rows.map((r: any) => ({
    source: r.source,
    url: r.url,
    contentType: r.content_type,
    raw: r.raw,
    scrapedAt: toISO(r.scraped_at),
  }));
}

export async function countPages(source: string): Promise<number> {
  if (!sql) return 0;
  const rows = await sql`SELECT count(*)::int AS n FROM rag_pages WHERE source = ${source}`;
  return Number(rows[0]?.n ?? 0);
}

export async function deletePagesForSource(source: string): Promise<number> {
  if (!sql) return 0;
  const rows = await sql`DELETE FROM rag_pages WHERE source = ${source} RETURNING id`;
  return rows.length;
}

// Wipe ALL RAG data (every source + its pages + chunks). Returns the source count removed.
export async function pruneAllRagData(): Promise<number> {
  if (!sql) return 0;
  const rows = await sql`SELECT count(*)::int AS n FROM rag_sources`;
  const n = Number(rows[0]?.n ?? 0);
  await sql`TRUNCATE rag_chunks, rag_pages, rag_sources RESTART IDENTITY CASCADE`;
  return n;
}
