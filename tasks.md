# askdocs — Tasks & Backlog

Priority: 🔴 critical · 🟠 high · 🟡 medium · ⚪ low. Active backlog up top; completed/obsolete history condensed at the bottom. _Cleaned up 2026-05-30._

---

## 🗂️ Active backlog

These came out of a 2026-05-30 codebase review. Nothing here is broken — all are "could be better." File hints in parentheses.

### 🎨 Epic — UI overhaul (T78, planned 2026-06-02 · not started)

**Goal.** Today the app is one utilitarian screen (sidebar + chat box + a couple of selects). Turn it into a cohesive *product*: a real app shell with persistent nav, distinct polished surfaces (landing → dashboard → chat → admin → settings), a documented design system, and the small touches (empty states, skeletons, toasts, motion) that make it feel finished — without losing the fast vanilla-TS footprint or any current functionality.

**Information architecture / routes** (extends the existing `syncRoute` client router, which already does `/`, `/admin`, `/{chatId}`):
- `/` — **Landing** (logged-out): value prop, "Continue as guest" + "Sign in". Logged-in → redirect to `/dashboard`.
- `/dashboard` — **Dashboard** (auth home): greeting + "ask anything" launcher, recent/pinned chats as cards, available sources as cards (label, chunk count, status), first-run prompts (folds in T59).
- `/chat/{id}` (or keep `/{id}`) — **Chat workspace**: refined bubbles, streaming + stop/regenerate (done T55), citations (T56), code blocks + playground, a sources rail, richer composer.
- `/admin` — **Admin**: sources as cards/table with live ingest status + progress, per-source config editor, an "add source" wizard.
- `/settings` — **Settings**: profile, appearance (theme/density/reduced-motion), security (password change, sign-out-all), and the BYOK API key (folds in T77).
- Auth as polished `/login`·`/signup` (or a refined modal).

**Design system (foundations).** Extend the existing CSS custom-property theming (T20) into a documented token set — color scales, spacing, radii, shadows, typography scale, z-layers, motion (respect `prefers-reduced-motion`, T63). Build a small vanilla component kit: buttons (variants/sizes), inputs, cards, modals (a11y per T60), dropdowns, tabs, toasts, badges, avatars, skeleton loaders, empty states. Add an **app shell**: top bar (logo, nav, source switcher, profile menu, theme toggle) + contextual sidebar, consistent across surfaces.

**Key decision to make first (R&D).** Stay vanilla vs. adopt a lightweight UI lib. `main.ts` is ~3k lines; a richer multi-surface UI strains hand-rolled DOM.
- **A — Stay vanilla**: add a tiny component/render layer + extend the router + a tokens CSS layer. Lowest risk; aligns with T65 (split monoliths). More boilerplate for complex screens.
- **B — Adopt a small lib** (Preact / Solid / Svelte / Lit): real components + reactivity, far nicer for dashboard/settings. Bigger migration; revisits the "no framework" stance; build stays on Bun.
- Recommendation: prototype the shell + dashboard both ways in Phase 0, then commit. Lean B if we expect the UI to keep growing.

**Phasing (each phase shippable):**
- **T78.0 — Design & decision**: wireframes for all surfaces, design-token spec, component inventory, vanilla-vs-lib spike → pick the approach.
- **T78.1 — Shell & foundation**: app shell + nav, router extension (`/dashboard`, `/settings`, `/login`), tokens CSS layer, base components. (Pairs with T65 split.)
- **T78.2 — Dashboard + landing** (folds in T59 first-run).
- **T78.3 — Chat workspace refresh** (folds in T56 citations, T58 export/copy-answer, T57 edit/resend).
- **T78.4 — Admin refresh** (status cards, ingest progress, add-source wizard).
- **T78.5 — Settings** (profile, appearance, security; BYOK if T77 landed).
- **T78.6 — Polish & a11y pass**: empty states, skeletons, toasts, motion, focus management — folds in **T60–T64** (a11y) and **T64** (light-theme contrast).

**Folds in / depends on:** T19 (responsive ✅), T20 (theming ✅), T56, T57, T58, T59, T60–T64, T65 (split monoliths), T77 (BYOK settings). Many existing backlog items become sub-deliverables of their matching phase rather than standalone work.

**Non-goals / guardrails:** preserve all current behavior + the httpOnly-cookie auth, keep guest mode, stay on the Bun build (no heavy SSR framework), keep first paint fast, no design that fails WCAG contrast.

### 🟠 UX / product
- **T56 — Show sources/citations.** Surface the retrieved chunk doc-URLs behind each answer (relevance score is already shown). (`server.ts` metadata, `main.ts`)
- **T57 — Edit/resend a sent message.** No way to edit a previously sent user message and re-run from there. (Regenerate-last-answer is done — see T55.) (`main.ts`)
- **T58 — Export chat + copy-whole-answer.** Markdown/JSON download; a copy button for the full answer (only copy-code exists). (`main.ts`)
- **T59 — First-run empty state.** Source dropdown is blank until an admin ingests — add an "add your first source" prompt for admins. (`main.ts`, `index.html`)

### 🟡 Accessibility
- **T60 — Modal a11y.** Add `role="dialog"`/`aria-modal`, focus trapping, and focus restore on close. (`index.html`, `main.ts`)
- **T61 — Keyboard-navigable chat list.** Items are clickable `<div>`s with no `tabindex`/role/Enter handling. (`main.ts`)
- **T62 — `aria-live` on the streaming answer** so screen readers announce it. (`index.html`, `main.ts`)
- **T63 — Respect `prefers-color-scheme`** (default theme on first visit) **and `prefers-reduced-motion`** (transitions ignore it). (`main.ts`, `style.css`)
- **T64 — Light-theme WCAG contrast pass** (faint accent tints / muted text). (`style.css`)

### 🟡 Code quality / architecture
- **T65 (remaining) — Split `main.ts`.** The server is fully modularized (see Done 2026-06-03). The remaining monolith is `main.ts` (~2900 lines); its split folds into the T78 UI overhaul.

### 🟡 Ops / observability
- **T70 — App Dockerfile + full compose** _(CI done 2026-06-03 — see Done)._ Containerize the app itself + add it as a service in `docker-compose.yml` (alongside the DB). Open decision: whether the image bundles Chromium for Puppeteer ingestion (bigger image, in-container scraping works) or ships slim (ingestion run elsewhere).

### ⚪ RAG quality (deeper)
- **T72 — Heading-aware chunking** instead of fixed 1200/150 char windows. (`ingest.ts`)
- **T73 — Re-rank the top-K** (cross-encoder) before sending to the LLM. (`server.ts`)
- **T74 — Incremental re-crawl** (sitemaps / last-modified) instead of full re-scrape on refresh. (`ingest.ts`)
- **T75 — e2e tests (Playwright)** — cover the `main.ts` UI glue the happy-dom harness couldn't (T27), and catch theme/contrast regressions automatically.

### 🟠 Cost / multi-tenancy
- **T77 — BYOK (bring-your-own OpenAI API key).** Let a user (or admin) supply their own OpenAI key instead of the server's single `OPENAI_API_KEY`, so usage/cost is attributable per key and users can run on their own quota. (`server.ts`, `db.ts`, `auth.ts`/settings, `main.ts`)
  - **Security is the crux:** encrypt at rest via a server-held secret (never plaintext in the DB, never echoed back to the browser), and thread it into a per-request OpenAI client.
  - **Ties into T54:** the lazy `getOpenAI()` getter just added would become per-request (accept an optional key) instead of a single module-level client.
  - **Scope decision for the picker-upper:** per-user keys (each user pays their own) vs. a single admin-configured key replacing the env var — different UI + storage implications. Add a settings UI to set/clear with a validation ping; consider per-key rate limiting and a fallback to the server key.

### ⚪ Auth (deeper)
- **T76 — Email verification.** Needs SMTP/email infra. Would let signup return an identical "check your email" response whether or not the address is already registered — fully closing the success/failure enumeration binary that T48's generic message + constant-time hashing can only partially mask. Also enables password reset.

---

## ✅ Done

**Epic — Postgres/pgvector RAG + Admin Panel (T30–T45, 2026-05-30).** Moved all RAG data (embeddings included) off embedded LanceDB + the folder pipeline into Postgres/pgvector (`halfvec(3072)` + HNSW cosine), and replaced the ingest CLI with an admin panel.
- T30 pgvector Postgres provisioned (Docker `pgvector/pgvector:pg18`, `127.0.0.1:5433`, trust auth). · T31 schema + `toPgVector` + data layer. · T32 HNSW `halfvec_cosine_ops` index. · T33 `getContext`/`getAvailableRags` on pgvector, LanceDB gone from `server.ts`. · T34 `relevance.ts` recalibrated to cosine. · T35 ingest rewritten → `rag_pages`+`rag_chunks` (MD/MDX extract fix folded in). · T36 transactional full-replace refresh. · T37 config DB-sourced, no default seeding. · T38 `users.is_admin` + `requireAdmin`. · T39 admin RAG endpoints + SSRF guard + crawl bounds. · T40 admin SPA view. · T41 shared `readSSE` (SSE buffer-carry fix). · T42 escape admin/chat metadata. · T43 removed CLI + dead LanceDB/deps. · T44 docs rewrite. · T45 admin UX (per-source config editor, ✨ grounded auto-suggestions, background ingest + polling, confirm modals).

**Code quality (standalone, 2026-06-03).**
- T65 (server) — Split the `server.ts` monolith (1280 lines → a **50-line composition root**: boot DB, spread route modules into `Bun.serve`, SPA fallback, wire shutdown). Two passes:
  - _Helper layer_ → 6 modules: `ssrf.ts` (SSRF guard), `rate-limit.ts` (fixed-window core), `http.ts` (CSP/headers + static + json/sse/429), `cookies.ts` (httpOnly session cookies), `session.ts` (issueSession / getUserFromRequest / requireAdmin), `rag.ts` (lazy OpenAI client + retrieval).
  - _Route handlers_ → `routes/{app,auth,chats,ask,admin}.ts`, each exporting a route-map spread into `Bun.serve`. Decoupled `clientKey` from the module-level `server` by threading Bun's per-handler `server` arg through `request.ts` (rate-limit/auth-lockout glue, structural `IpSource` type). Also extracted `ingest-jobs.ts` (detached ingest runner) and `lifecycle.ts` (graceful shutdown, now unit-tested — T71 previously had only the Linux spawn test).
  - server.ts re-exports `rateLimit`/`setOpenAIForTests`/`AUTH_EMAIL_LIMIT`/`requireAdmin` so the test seam is unchanged. New tests: `tests/ssrf.test.ts`, `tests/lifecycle.test.ts`, `tests/ingest-jobs.test.ts`. Every new module clears the per-file 0.70 coverage floor.
- T66 — Shared `types.ts`: `Message`, `Chat`, `ChatSummary`, and the RAG config leaf shapes (`PlaygroundConfig`/`Suggestion`/`RagSourceConfig`) now live in one module imported by both sides, instead of being redeclared on server (`db.ts`) and client (`main.ts`). `db.ts` re-exports them so existing `./db` consumers (server, tests) are unchanged; the client imports them `import type` (erased from the bundle, zero runtime cost). Consolidated the server's bare `ChatMessage {role, content}` into the richer `Message` so the type now reflects the UI fields (`confidence`/`stopped`/`followups`) actually round-tripped through the messages JSONB.

**Ops / observability (standalone, 2026-06-03).**
- T69 — Structured logging + usage/cost metrics: new `log.ts` emits one JSON object per line (`time`/`level`/`msg` + fields; `LOG_LEVEL` gates, `LOG_PRETTY`/TTY → human lines; warn+error → stderr). Replaced the ad-hoc `console.*` across `server.ts`/`ingest.ts`/`db.ts`/`auth.ts`. Each OpenAI call now logs token usage + estimated USD cost via `logOpenAIUsage` (`/ask` chat with `stream_options.include_usage`, follow-ups, title, suggest, query embedding) — known model prices baked in, unknown models (e.g. gpt-5.5) log tokens with `cost_usd:null` rather than a fabricated figure. `/ask` carries a short `reqId` (`newRequestId`) + total latency; ingest logs `ingest.start`/`complete`/`failed` with duration + page/chunk counts. `log.ts` is 100% covered (`tests/log.test.ts`).
- T70 (CI) — GitHub Actions `ci.yml`: on push/PR to `main`, runs typecheck (`tsc --noEmit`) + client build + the full `bun test` suite on Ubuntu, with a `pgvector/pgvector:pg18` service container (trust auth, `DATABASE_URL` wired) so the db/ragstore integration tests run rather than skip — the per-file coverage floor (`bunfig.toml`, 0.70) drops below threshold if they're skipped. The `0001_init` migration creates the `vector` extension itself, so the bare service image needs no init mount. Remaining T70 work: the app Dockerfile + an app service in compose.
- T68 — `/health` endpoint: returns `{status, db, uptime_s}`, pings the DB (`SELECT 1`) so an up-but-DB-unreachable server reports 503 (`db:"down"`), not a misleading 200; `db:"disabled"` when no `DATABASE_URL`. Covered by a server test.
- T71 — Graceful shutdown: SIGTERM/SIGINT drain in-flight requests via `server.stop()` then close the DB pool (`sql.end()`), with a 10s force-timeout backstop (a stalled drain / idle keep-alive can't hang exit) and a second-signal immediate force for dev. Verified by a Linux-gated spawn test (skips on Windows, which has no real POSIX signals — `kill` there TerminateProcess's without invoking the handler).

**Security & bugs (standalone, 2026-05-30).**
- T50 — Refresh-token reuse detection (2026-06-01): tokens rotate single-use and carry a `family_id`; `rotateRefreshToken` (transactional, DB-clock) marks a token used instead of deleting it, and a replay of an already-rotated token outside a 10s grace window revokes the whole family (logout does too via `revokeRefreshFamily`). Grace absorbs benign multi-tab refresh races. Schema migrated with `ADD COLUMN IF NOT EXISTS`.
- T49 — Stronger password policy (2026-06-01): `validatePassword` in `auth.ts` (min 8 / max 128, common-password blocklist, no single-char) replacing the bare `length < 6` check; wired into signup + client-side floor + `minlength="8"`. NIST 800-63B spirit (no forced composition rules).
- T48 — Close signup account-enumeration (2026-06-01): a taken email, a taken username, and a unique-constraint race all return one identical generic error (was "email already exists" / "username is already taken"), and the password is argon2-hashed *before* the existence check so taken vs. free emails take ~the same time (no timing oracle). Residual: signup still leaks a success/failure binary (inherent without email-verification) — tracked as T76.
- T47 — Security headers + strict CSP (2026-06-01): every app response gets `nosniff`, `Referrer-Policy`, `X-Frame-Options: DENY`, `Permissions-Policy`, and a `default-src 'self'` CSP (no `'unsafe-inline'` in `script-src` — the inline head theme-script is hash-allowed, recomputed from `index.html` at startup). The playground preview moved off `srcdoc` to a sandboxed `POST /preview` with its own self-sandboxing CSP, so the strict app policy isn't weakened and the preview can't reach the app origin.
- T46 — Rate-limit `/auth/login` + `/auth/signup` (2026-06-01): per-IP cap (30/10min) on both + per-email failed-login lockout (5/10min) → 429 + Retry-After. Only failed logins count; a success clears the email's failures (no lockout for typo-prone users). Added non-consuming `rateLimitPeek`.
- T2 — Rate-limit the open `/ask` (20/min) + `/generate-title` (30/min) per IP → 429 + Retry-After; kept open to guests.
- T4 — Sanitize rendered markdown (DOMPurify around `marked` output) + escape user/error text into `innerHTML`.
- T5 — Tokens moved to httpOnly `SameSite=Strict` cookies (never in the JSON body); `/auth/logout` revokes + clears; Bearer fallback kept for API/tests.
- T12 — Failed `/ask` now rolls the turn back from history + DOM and restores the question; error shown as a transient banner.
- T13 — `pinnedAt`/`updatedAt` sort guarded against `NaN` (`dateMs`).
- T14 — Streaming markdown render coalesced via `requestAnimationFrame` (was O(n²) per token).
- T28 — Swept user-string → `innerHTML` XSS in the chat UI (chat/folder/tag names, search, `highlightMatch`, dropdown) — all escaped.
- T29 — Relevance/confidence score now persisted on the message + re-rendered (was lost on reload).

**UX (standalone).**
- Per-chat URL routing (2026-06-02): opening a chat now reflects in the URL (`/{chatId}`) via `history.pushState`; `syncRoute` loads the chat from the URL on direct load / refresh / back-forward (falling back to a new chat at `/` for stale/foreign ids), and the server serves the SPA shell for extension-less paths so deep links boot the app. `/` = new chat, `/admin` = panel (unchanged). The browser tab title now reflects the active chat (`setDocTitle`). Chat ids switched from `chat_${Date.now()}` to `crypto.randomUUID()` (server + client) — no collisions, opaque URLs; the TEXT id column accepts both so existing chats are unaffected. The id is minted **client-side up front** when the first message is sent, so the URL updates immediately (not after the answer+save round-trip); the first save creates the chat with that id (full upsert keyed on `persistedCount === 0`), and a turn that produces nothing rolls the id + URL back.
- Persist stopped + follow-ups (2026-06-02): the "Stopped" note and follow-up chips are now stored on the assistant message (`stopped`/`followups`, like `confidence` in T29) and re-rendered by `renderMessages`, so they survive a reload instead of being live-only.
- T55 — "Stop generating" button (2026-06-02): the send button doubles as a stop control while streaming (`AbortController` on the `/ask` fetch). Stopping keeps the partial answer (finalized + saved) or cancels the turn if nothing arrived yet; Enter is ignored mid-stream. Server-side, the `/ask` ReadableStream's `cancel()` aborts the upstream OpenAI generation so a disconnect/stop stops billing for unread tokens. Also added a **Regenerate** button on the latest answer: drops it and re-runs the last user message (shared `streamTurn` core), restoring the old answer if the re-run fails. Regenerate persists via a full overwrite save (`saveCurrentChat(forceFull)`) since the append-only delta (T52) can't express a replace.

**Cleanup (standalone).**
- Migrations refactor (2026-06-01): replaced the pile of in-code idempotent `CREATE/ALTER/UPDATE` statements in `initDb()` with **forward-only SQL migration files** (`migrations/NNNN_*.sql`) applied in order via `runMigrations()` and tracked in `schema_migrations` (each runs once, in a transaction). Baseline `0001_init.sql` captures the full current schema; `initDb()` now just runs migrations + the per-boot `ingesting→error` reconciliation. Verified on both a fresh DB and the existing one.
- Model swap + single model (2026-06-01): `gpt-5.2*` → `gpt-5.5` everywhere; removed the model picker (one model for now — multi-provider OpenAI/Claude/Gemini is future work) and replaced `modelEl` with a `MODEL` constant. `chats.model` default + old rows migrated.
- T67 — Removed the stale hardcoded `"tailwind"` rag default (2026-06-01): leftover from the seeded sources dropped in the pgvector pivot. New `resolveRagName()` returns the requested source, else the first configured one, else "" → `/ask` 400s when nothing is configured. Cleaned from `getContext` (default param dropped), `/ask`, all `POST /chats` branches, the `chats.rag` column default (`'' `, migrated), and the `index.html` placeholder option.

**Performance (standalone).**
- T53 — Cheaper embeddings (2026-06-01): default model switched `text-embedding-3-large@3072` → `text-embedding-3-small@1536` (~6.5x cheaper API, half storage), centralized as `EMBED_MODEL`/`EMBED_DIM` (env-overridable) in `db.ts` and used by ingest + query. `initDb` migrates the `halfvec` column dimension and clears `rag_chunks` on a dim change (re-ingest required); the bun source was re-scraped + re-embedded. `relevance.ts` thresholds left as provisional (flagged to re-verify against real -small queries).
- T52 — Stop re-sending the whole chat each turn (2026-06-01): new `POST /chats/:id/messages` appends only a turn's delta; the client tracks `persistedCount` and sends `conversationHistory.slice(persistedCount)` (the first turn still does one full create to mint the id). Server-side it's a transactional read-modify-write keyed by `(id, user_id)` — the `messages` column stores a JSON-encoded array (not native jsonb) so a SQL `||` append isn't possible. Metadata ops (rename/pin/etc.) were already client-light (server merges over existing).
- T51 — Paginate `/chats` (2026-06-01): keyset cursor pagination by `(updated_at, id)` with a `(user_id, archived, updated_at, id)` index. Page 1 returns all pinned/foldered (curated, keeps folder/pin grouping correct) + first page of recents; the sidebar lazy-loads the flat tail via an IntersectionObserver sentinel. ⌘K now hits a server `/chats/search` (title/rag/tags ILIKE) so it covers chats beyond the loaded pages; inline sidebar filter stays client-side over the loaded set. Guest mode = one unpaginated local page.
- T54 — Lazy-init the OpenAI client (2026-06-01): `getOpenAI()` constructs on first use (`openaiClient ??= new OpenAI()`) instead of at module load, so the server boots without paying for / requiring the client (auth/admin-only work + CI) and sidesteps the in-process browser-env detection that blocked T27. Test seam unchanged.

**Coverage (T27, 2026-05-30).** OpenAI + Puppeteer + embedder test seams; `/ask`/admin/ingest-scrape covered; pure frontend helpers extracted to `client-utils.ts` (100%); per-file coverage ratchet in `bunfig.toml` raised to 0.70. 94 tests, backend ≈94% lines/funcs. (A full `main.ts` DOM harness was attempted and ruled out — global happy-dom registration contaminates the shared test process.)

**UX & cleanup (standalone, 2026-05-30).**
- T19 — Responsive layout (≤768px overlay sidebar + full-screen playground).
- T20 — Light theme via CSS variables + header toggle (persisted, no-FOUC); code blocks/preview canvas stay fixed.
- T21 — Offer to save guest chats on sign-in (+ `beforeunload` guard); generalized `confirmDialog`.
- T23 — Removed orphaned `chats/*.json`. · T24 — Deleted stray `nul`. · T25 — Removed duplicate Escape→close-playground listener. · T26 — `git init` + `.gitignore`.

**Earlier (pre-epic).** T1 Tailwind table-name bug. · T6 Supabase → standalone Postgres + self-hosted auth. · T6b migration test suite. · T8 `forceReplace`. · T9 signup insert. · T10 `DELETE /chats/:id` 404.

## ⊘ Obsolete / folded
T3 (lock `/ingest`)→T39 · T7 (scrape filename round-trip)→T35 · T11 (SSE token-drop)→T41 · T15 (per-request LanceDB conn)→T33 · T16 (per-chunk files)→T35/T36 · T17 (crawl bounds)→T39 · T18 (MD/MDX extract)→T35 · T22 (knowledge.md drift)→T44 · old-T28 (relevance recalibration for L2)→T34 · old-T29 (refresh-a-RAG/CLI)→T36/T43. _(The active T28/T29 above are the newer XSS / relevance-persistence tasks.)_
