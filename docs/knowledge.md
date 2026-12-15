# AskDocs — Knowledge Base

> This document provides comprehensive information for AI assistants to understand and work on this codebase effectively.

## Overview

**AskDocs** is a multi-source RAG (Retrieval-Augmented Generation) chat application — a full-stack web app that lets users chat with AI assistants grounded in different documentation sources. A user selects a source, asks a question, and the answer is generated from the most relevant chunks of that documentation.

Sources are **not hardcoded** — they are created and managed at runtime from a built-in **admin panel** (`/admin`, admins only). Each source's pages, chunks, label, playground config, and suggestion chips all live in Postgres.

### Core Features
- **Multi-source support**: switch between documentation sources per chat
- **Vector Search**: pgvector cosine search over per-source embedded chunks
- **Streaming Responses**: real-time token-by-token responses via SSE
- **Interactive Playground**: live HTML/CSS preview, enabled per source
- **Authentication**: self-hosted email/password (argon2 + JWT), with guest mode (in-memory)
- **Chat Persistence**: authenticated users' chats are saved to Postgres; guests are in-memory only
- **Admin Panel**: add / refresh / delete sources, configure playground + suggestions, auto-generate grounded chips — all as background jobs

---

## Technology Stack

| Layer | Technology |
|-------|------------|
| Runtime | **Bun** (not Node.js) |
| Language | **TypeScript** (strict mode) |
| Backend | **Bun.serve()** with routes object |
| Frontend | **Vanilla TypeScript** (no React/Vue) |
| Database | **PostgreSQL** via Bun's native `Bun.sql` (Docker container) |
| Vector store | **pgvector** — `halfvec(EMBED_DIM)` embeddings (default 1536), HNSW cosine index (`<=>`) |
| Auth | **Self-hosted** — `Bun.password` (argon2) + HS256 JWT + rotating refresh tokens (reuse-detection), in **httpOnly SameSite=Strict cookies** |
| Embeddings | **OpenAI text-embedding-3-small** (1536 dims; changing `EMBED_DIM` needs a migration + re-ingest, enforced at boot by `assertEmbedDim`) |
| LLM | **OpenAI GPT** (gpt-5.5 for chat; gpt-4o-mini for titles, follow-ups, suggestion chips) |
| Scraping | **Puppeteer** (headless Chrome) |
| HTML Parsing | **Cheerio** (server-side jQuery) |
| Markdown | **marked** (GFM support) |
| Syntax Highlighting | **highlight.js** (GitHub Dark theme) |

---

## Project Structure

```
E:\Demo\askdocs/
├── server.ts          # Backend API server (Bun.serve with routes) + admin routes + ingest jobs
├── db.ts              # Postgres data layer (Bun.sql): users, chats, refresh tokens, rag_* tables
├── auth.ts            # Self-hosted auth: argon2 hashing, JWT sign/verify, refresh tokens
├── main.ts            # Frontend application (vanilla TS) + admin panel UI
├── client-utils.ts    # Pure, DOM-free frontend helpers (htmlEscape/readSSE/dateMs/…) — unit-tested
├── ingest.ts          # Ingest pipeline library (scrape/extract/chunk/embed) — driven by /admin
├── relevance.ts       # Cosine-distance → confidence calibration + relevance threshold
├── rag-config.ts      # normalizeRagName() slug helper (per-source config now lives in the DB)
├── index.html         # Main HTML page (chat + modals + admin view)
├── style.css          # Application styles (dark theme)
├── main.css           # highlight.js theme
├── main.js            # Compiled frontend bundle (generated)
├── package.json       # Dependencies and scripts
├── tsconfig.json      # TypeScript configuration
├── .env / .env.example
├── docker-compose.yml # Bundled pgvector/pgvector:pg18 Postgres
├── tests/             # bun:test suite (auth, db, server, ingest, ...)
└── docs/
    ├── knowledge.md          # This file
    ├── ideas.md              # Feature roadmap and ideas
    └── auth-implementation.md # Authentication implementation notes
```

There are **no on-disk ingest intermediates** (`scraped/`, `extracted/`, `chunks/`, `lancedb/`, `rag-meta/`). All ingest state lives in Postgres (`rag_pages`, `rag_chunks`, `rag_sources`). These folders existed under the old LanceDB + folder-pipeline design and were removed.

---

## Key Files Explained

### server.ts (Backend)

The main API server using Bun's modern routing API.

**API Endpoints:**

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/` | — | Serve index.html |
| POST | `/auth/signup` | — | Create account (email, password, name?, username?) |
| POST | `/auth/login` | — | Login; sets httpOnly session cookies (no token in body) |
| GET | `/auth/me` | Cookie | Current user + profile (incl. `isAdmin`) |
| PUT | `/auth/profile` | Cookie | Update name / username |
| POST | `/auth/refresh` | Cookie/— | Rotate the session (refresh cookie or body token) |
| POST | `/auth/logout` | Cookie | Revoke the refresh token + clear session cookies |
| GET | `/rags` | — | List available sources + configs |
| GET | `/admin` | Bearer (admin) | Serve the admin SPA shell |
| GET | `/admin/sources` | Bearer (admin) | List sources with status + live ingest progress |
| POST | `/admin/sources` | Bearer (admin) | Add a source + start a background ingest (202) |
| PUT | `/admin/sources/:name` | Bearer (admin) | Update label / playground / suggestions (no re-ingest) |
| POST | `/admin/sources/:name/refresh` | Bearer (admin) | Re-scrape + re-embed from stored URLs (202; 409 if busy) |
| DELETE | `/admin/sources/:name` | Bearer (admin) | Delete a source + its pages & chunks |
| POST | `/admin/suggest` | Bearer (admin) | Auto-generate grounded suggestion chips |
| GET | `/chats` | Bearer | List the user's chats (empty for guests) |
| GET | `/chats/:id` | Bearer | Get one chat |
| POST | `/chats` | Bearer | Create or update (upsert) a chat |
| GET | `/chats/search` | Bearer | Search the user's chats by title, source or tag (`?q=`) |
| POST | `/chats/:id/messages` | Bearer | Append a turn's new messages |
| DELETE | `/chats/:id` | Bearer | Delete a chat |
| POST | `/chats/:id/duplicate` | Bearer | Duplicate a chat |
| POST | `/generate-title` | Rate-limited | AI chat title from a message (30/min per IP) |
| POST | `/ask` | Rate-limited | RAG chat endpoint (SSE streaming) (20/min per IP). The `metadata` event carries `sources`, the page URLs that `[n]` markers in the answer refer to |
| POST | `/preview` | — | Render playground HTML in a sandboxed document |
| GET | `/health` | — | Server and database status |

> **Auth transport (T5):** the browser authenticates via an **httpOnly `access_token` cookie** (`SameSite=Strict`, `Secure` over HTTPS); the refresh cookie is scoped to `Path=/auth`. An `Authorization: Bearer` header is accepted as a fallback for non-browser clients/tests, so "Cookie" rows above also work with a Bearer token. Tokens never touch `localStorage`.

**Helper functions:**
- `json(data, status)` — JSON response
- `getContext(question, ragName)` — embeds the query and runs the pgvector search; returns context + `bestDistance`/`avgDistance`/`isRelevant`
- `getAvailableRags()` — list sources from `rag_sources`, purely DB-driven (label falls back to the capitalized name; no hardcoded defaults)
- `rateLimit(key, limit, windowMs)` / `clientKey(req)` — in-memory fixed-window limiter (T2) for the open OpenAI endpoints `/ask` (20/min) + `/generate-title` (30/min), keyed by client IP (`X-Forwarded-For` only counts when `TRUST_PROXY_HOPS` is set); returns `429` + `Retry-After` over the limit. Keeps guest mode open without exposing an unbounded cost vector.
- `setOpenAIForTests(fake)` — test seam (T27) that swaps the module-level `openai` client so `/ask`, `/generate-title`, `getContext`, and `/admin/suggest` are testable without real API calls (mirrors `ingest.ts`'s `setEmbedderForTests`).
- `getUserFromRequest(req)` — resolve the user from the `access_token` cookie (Bearer-header fallback)
- `parseCookies(req)` / `sessionCookieHeaders(req, session?)` / `jsonWithSession(...)` — cookie parse + Set-Cookie builders (set on login/signup/refresh, cleared on logout/failed refresh)
- `requireAdmin(req)` — session verify **plus** a live `users.is_admin` DB read per request (so demotion takes effect immediately, not at JWT expiry)
- `unsafeIngestUrl(url)` / `isBlockedIp(ip)` — SSRF guard for admin-supplied URLs; `createRequestGuard()` applies it to every crawler request, redirects included
- `startIngestJob(source, run)` — fires the pipeline as a detached background promise and records terminal status
- `dbProgress(source)` — progress callback: logs to console + throttled (~800 ms) writes to the source's `progress` JSONB; terminal stages flush immediately

### auth.ts

Self-hosted auth primitives: `hashPassword`/`verifyPassword` (`Bun.password`, argon2), `signToken`/`verifyToken` (HS256 JWT, 7-day access), and refresh-token issue/rotate/revoke. No third-party auth provider.

### db.ts (Data Layer)

`Bun.sql` against Postgres. Schema lives in **forward-only SQL migration files** under `migrations/NNNN_*.sql`, applied in filename order and recorded in a `schema_migrations` table so each runs exactly once. `runMigrations()` (in `db.ts`) ensures `schema_migrations`, then applies each pending file inside a transaction; `initDb()` calls it on startup and then does per-boot reconciliation (reset any source stuck in `ingesting` → `error`). The baseline `0001_init.sql` creates `users`, `chats`, `refresh_tokens`, `rag_sources`, `rag_pages` (UNIQUE(source,url), cascade), and `rag_chunks` (`halfvec(1536)` + HNSW `halfvec_cosine_ops`). **To change the schema, add a new numbered migration — never edit an applied one.**

Key RAG functions: `listSources`/`getSource`/`upsertSource`/`deleteSource`, `setSourceStatus`/`setSourceProgress`, `getSourceUrls`, `getContextChunks` (top-5 by `<=>`), `sampleChunks` (random chunks for grounding suggestions), `pruneAllRagData`.

### main.ts (Frontend)

Vanilla TypeScript SPA. In addition to the chat UI, it owns the **admin panel**:
- `showAdminView()`/`showChatView()` + `popstate` handling — `/admin` is a real history route that survives refresh (the server serves `index.html` for `/admin`).
- `loadAdminSources`/`pollAdminSources` (1.5 s polling, in-place card updates) / `renderAdminSources` / `setCardProgress`.
- `buildConfigEditor` — per-source playground head + suggestion chips + ✨ auto-generate (calls `/admin/suggest`) + Save (`PUT`).
- `adminConfirm` — promise-based confirm modal used before refresh/delete.
- `htmlEscape` + `textContent` rendering for all source metadata (XSS-safe).

> Note: `main.ts` has its **own** frontend `RagConfig` type and a `ragConfigs` array populated from `GET /rags`. That is unrelated to the (now-removed) server-side hardcoded config.

### ingest.ts (Pipeline Library)

A four-stage pipeline, invoked in-process by the server as a background job (no CLI). All state is in Postgres.

1. **Scrape** (`scrapeWithPuppeteer`) — Puppeteer BFS crawl, concurrent pages, `maxPages` cap (default 500), in-memory visited set → `upsertPage` into `rag_pages`.
2. **Extract** (`extractText` → `extractHtml`/`extractMarkdown`) — Cheerio strips `nav/header/footer/aside/script/style`; markdown is handled by splitting on code fences so generics/JSX aren't mangled.
3. **Chunk** (`chunkText`) — 1200 chars, 150 overlap, min 300.
4. **Embed** (`embedTexts`) — `EMBED_MODEL` (default `text-embedding-3-small`), batched → `rag_chunks`. An injectable embedder seam (`setEmbedderForTests`) keeps the pure helpers testable.

Public entry points: `ingestPipeline({name, urls?, forceReplace?, maxPages?, onProgress?})`, `refreshRag`, `removeRag`, `pruneAllRags`. The extract/chunk helpers are pure and unit-tested.

### relevance.ts

OpenAI embeddings are unit vectors; pgvector cosine distance = `1 − cos` (range 0..2). Calibration:
- `STRONG_DISTANCE = 0.425` (~cos 0.575) → 100%
- `WEAK_DISTANCE = 0.725` (~cos 0.275) → 0%
- `RELEVANCE_THRESHOLD = 0.65` — best-hit distance at/above which retrieval is treated as low-relevance and the model is warned not to fabricate.

`scoreToConfidence(bestDistance)` maps to 0–100%; `isRelevantDistance(bestDistance)` is the boolean gate. Confidence is driven by the **best** hit, not the average. (These are the old LanceDB squared-L2 constants halved — same calibration, cosine operator.)

### rag-config.ts

Reduced to a single helper: `normalizeRagName(name)` → lowercase slug (`[^a-z0-9]` → `_`), the source key used by the read/write/remove paths. The old hardcoded `ragConfigs` map, `getRagConfig`, and the LanceDB table-name helpers (`resolveTableName`/`tableNameToRag`/`TABLE_PREFIX`) were removed with the pgvector migration.

---

## Data Flow

### Chat Query Flow

```
User types question
        ↓
Frontend sends POST /ask {messages, rag, model}
        ↓
Server builds search query from the last 4 messages
        ↓
Embed query → pgvector top-5 cosine search (<=> over HNSW) on that source's chunks
        ↓
Derive confidence + isRelevant from the best hit (relevance.ts)
        ↓
Build doc-grounded system prompt with the retrieved chunks
        ↓
OpenAI streaming completion
        ↓
SSE stream → Frontend renders markdown live; a followups event adds 3 suggestions
        ↓
If authenticated: chat saved to Postgres (separate POST /chats)
If guest: chat stored in browser memory only
```

### RAG Ingest Flow (admin panel)

```
Admin opens /admin → "Add source" (name + start URLs)
        ↓
POST /admin/sources → SSRF-validate URLs → createSource(status=ingesting; 409 if it exists) → 202
        ↓
startIngestJob runs ingestPipeline as a detached background promise:
   SCRAPE (Puppeteer, maxPages cap) → rag_pages
   EXTRACT (Cheerio)
   CHUNK (1200/150/300)
   EMBED (text-embedding-3-small) → rag_chunks (halfvec + HNSW)
        ↓
Progress written to rag_sources.progress; UI polls GET /admin/sources every 1.5s
   (survives a page refresh; on server restart a stuck source → 'error')
        ↓
Post-ingest: admin configures playground + suggestion chips (✨ auto-generate
   grounds gpt-4o-mini on sampled chunks) → PUT /admin/sources/:name
```

---

## Data Structures

### Chat (Postgres `chats` table)

```typescript
interface Chat {
  id: string;              // "chat_1234567890"
  user_id: string;         // FK → users.id
  title: string;           // AI-generated or "New Chat"
  rag: string;             // source name
  model: string;           // "gpt-5.5", "gpt-4o-mini"
  messages: { role: "user" | "assistant"; content: string; timestamp?: string }[]; // JSONB
  created_at: string;
  updated_at: string;
  archived: boolean;
  pinned: boolean;
  pinned_at?: string;
  folder?: string;
  tags: string[];          // TEXT[]
}
```

### rag_sources row (Postgres)

```typescript
interface RagSource {
  name: string;            // slug / source key (PK)
  label: string;
  urls: string[];          // start URLs (used by refresh)
  status: "ingesting" | "ready" | "error";
  chunkCount: number;
  config: {                // per-source UI config (JSONB)
    playground?: { enabled: boolean; head?: string };
    suggestions?: { label: string; prompt: string }[];
  };
  progress: { stage?: string; message?: string; pct?: number | null }; // JSONB, live ingest progress
}
```

### rag_chunks row (Postgres + pgvector)

```typescript
{
  id: number;
  source: string;          // FK → rag_sources.name
  text: string;            // chunk content
  embedding: halfvec(EMBED_DIM) // default 1536; HNSW cosine index (halfvec_cosine_ops)
}
```

---

## Development

### Scripts

```bash
bun run dev      # Watch mode: server + frontend rebuild
bun run build    # Production build of main.ts → main.js (minified)
bun run test     # Run the test suite (tests/)
bun run test:coverage
```

### Environment Variables

```env
OPENAI_API_KEY=sk-proj-...
DATABASE_URL=postgres://askdocs:askdocs@127.0.0.1:5433/askdocs
JWT_SECRET=a_long_random_secret
```

### Database

```bash
docker compose up -d   # start the bundled pgvector Postgres on 127.0.0.1:5433
```

### Bootstrapping the first admin

`is_admin` defaults to `false`. Sign up via the UI, then promote once:

```sql
UPDATE users SET is_admin = true WHERE email = 'you@example.com';
```

### Adding / removing a RAG source

There is **no ingest CLI**. Do it from the admin panel (`/admin`):
1. **Add source** — name + start URLs; ingest runs as a background job with live progress.
2. **Configure** (post-ingest) — playground head + suggestion chips; ✨ auto-generate grounds chips on the source's own chunks.
3. **Refresh** — re-scrape + re-embed from stored URLs (confirm modal; 409 if busy).
4. **Delete** — removes the source and all its pages + chunks (confirm modal).

---

## Key Patterns

### Streaming SSE Responses

```typescript
const body = new ReadableStream({
  async start(controller) {
    const encoder = new TextEncoder();
    for await (const chunk of stream) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
    }
    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    controller.close();
  }
});
return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
```

### Vector Search with pgvector

```typescript
// db.ts — getContextChunks
const rows = await sql`
  SELECT text, (embedding <=> ${vec}::halfvec) AS distance
  FROM rag_chunks
  WHERE source = ${source}
  ORDER BY embedding <=> ${vec}::halfvec
  LIMIT ${limit}
`;
```

The `<=>` operator and the HNSW `halfvec_cosine_ops` opclass must match, or Postgres silently falls back to a sequential scan.

### Background job + DB-polled progress

```typescript
// Detached promise survives the request; progress persisted to the DB, polled by the UI.
startIngestJob(source, () => ingestPipeline({ name: source, urls, onProgress: dbProgress(source) }));
return new Response(null, { status: 202 });
```

### SSRF guard (admin URLs)

Resolve DNS first, then reject loopback / private / link-local / CGNAT / unique-local addresses, the `169.254.169.254` cloud-metadata IP, and any non-`http(s)` scheme before fetching.

---

## Common Issues

### Port 3000 in use
```bash
taskkill /F /IM bun.exe   # Windows
pkill -f bun              # Linux/Mac
```

### Changes not reflecting
Restart the server — Bun caches module imports. (`bun run dev` watches and reloads.)

### Database won't connect / `vector` extension missing
The DB must be pgvector-capable. Use the bundled `docker compose up -d`; a plain Postgres (e.g. DBngin) can't `CREATE EXTENSION vector`.

### Low relevance warning
The best-hit cosine distance is ≥ `RELEVANCE_THRESHOLD` (0.65). Either the topic isn't in the docs, or the source needs a refresh with better start URLs.

### Ingest stuck / interrupted
A source left mid-ingest (e.g. server restart) is reset to `error` on boot — refresh it from the admin panel to retry.

---

## Architecture Decisions

1. **Bun over Node.js**: faster startup, native TypeScript, built-in bundler.
2. **Vanilla TS over React**: simpler deployment, smaller bundle, no framework overhead.
3. **pgvector over a separate vector DB**: one Postgres for chats *and* embeddings — single backup/connection, transactional `rag_pages`/`rag_chunks`, no embedded file store to ship. (Migrated off LanceDB.)
4. **Self-hosted auth over a provider**: full control of the user table (incl. `is_admin`), no external dependency. (Migrated off Supabase.)
5. **Admin panel over an ingest CLI**: sources are runtime data, managed by admins in the browser; ingests run as background jobs with DB-persisted, refresh-surviving progress.
6. **SSE over WebSocket**: one-directional streaming is sufficient and simpler.
7. **Guest mode with in-memory storage**: full functionality without login.

---

## Quick Reference

### Start development
```bash
docker compose up -d   # database
bun run dev            # server + frontend
```

### Manage sources
Open `http://localhost:3000/admin` (admin account required).

### Test endpoints
```bash
curl http://localhost:3000/rags
```

---

*Last updated: May 2026*
