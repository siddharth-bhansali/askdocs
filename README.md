# AskDocs

Chat with any documentation site. Point AskDocs at a set of docs, and it crawls them, indexes them in Postgres, and answers questions with **links to the exact pages it used**.

Built from scratch with Bun, TypeScript and pgvector: no LangChain, no frontend framework, no hosted vector database, no auth provider.

![An answer with numbered citations, its source pages and follow-up suggestions](docs/images/answer.png)

> This is a portfolio project. It runs locally and has no hosted demo, but setup is one command.

## Features

- **Cited answers:** numbered links in the text and a source list under each answer
- **Any docs site:** add, refresh and remove sources from an admin panel, with live ingest progress
- **Streaming:** token by token, with stop and regenerate
- **Relevance score:** when the docs don't cover a question, the score drops and the model is told not to guess
- **Chat history:** folders, tags, pins, archive, and search, or guest mode without an account
- **Live playground:** preview generated HTML/CSS in a sandboxed frame (enabled per source)
- **Follow-up suggestions, light/dark theme, mobile layout**

![The admin panel](docs/images/admin.png)

## Setup

You need [Bun](https://bun.sh), [Docker](https://docs.docker.com/get-docker/) (running), and an [OpenAI API key](https://platform.openai.com/api-keys).

```bash
bun install
bun run setup     # creates .env, starts the database, installs Chrome for the crawler
```

Put your key in `.env` (`OPENAI_API_KEY=sk-...`), then:

```bash
bun run dev       # http://localhost:3000
```

**Add your first docs:**

1. Sign up in the app.
2. Run `bun run make-admin you@example.com`, then reload the page.
3. Open **Admin** from the profile menu and add a source, for example name `hono` with URL `https://hono.dev/docs/guides/middleware`.
4. When it says *ready*, go back to the chat and ask something.

The crawler stays on the same site and within the first two path segments of the URL you give it (`/docs/guides/...` above), up to 500 pages per URL. Start with a small section: crawling and embedding a whole site takes longer and costs more.

### Setting up with an AI assistant

Open the folder in Claude Code, Cursor, Codex or similar and say:

> Set this project up and get it running.

[`AGENTS.md`](AGENTS.md) tells it what to do. You'll still need to supply your own OpenAI key.

### Troubleshooting

| Problem | Fix |
|---|---|
| `Could not start the database` | Start Docker, then re-run `bun run setup` |
| Port 5433 is in use | Change `5433` in both `docker-compose.yml` and `DATABASE_URL` in `.env` |
| Port 3000 is in use | Add `PORT=3001` to `.env` |
| No **Admin** entry in the menu | Run `bun run make-admin <your email>` and reload |
| Ingest fails with `Could not find Chrome` | `bunx puppeteer browsers install chrome` |
| Asking a question returns an error | Check that `OPENAI_API_KEY` is valid and has credit, and that it can use `gpt-5.5` |
| Database is down after a reboot | `docker compose up -d` |

To remove everything, including stored data: `docker compose down -v`.

## How it works

```mermaid
flowchart LR
  subgraph Ingest [Ingest: background job]
    A[Docs site] -->|Puppeteer crawl| B[Extract text]
    B --> C[Split into chunks]
    C -->|OpenAI embeddings| D[(Postgres + pgvector)]
  end
  subgraph Ask
    Q[Question + recent turns] -->|embed| R[Top 5 chunks]
    D --> R
    R -->|numbered context| L[LLM]
    L -->|SSE stream| U[Cited answer]
  end
```

| Layer | Choice |
|---|---|
| Runtime, server, bundler, tests | Bun |
| Frontend | Plain TypeScript, no framework |
| Data and vectors | Postgres 18 + pgvector (`halfvec`, HNSW, cosine) |
| Models | `gpt-5.5` for answers, `gpt-4o-mini` for titles and suggestions, `text-embedding-3-small` |
| Auth | argon2 passwords, JWT in httpOnly cookies, rotating refresh tokens |

## Engineering notes

Problems that were more interesting than they first looked:

- **Filtered vector search can silently return nothing.** pgvector applies `WHERE source = ...` *after* the HNSW index picks its candidates. With 1,000 chunks from one source near the query, a small source got 0 of 5 results. The fix is an iterative index scan, with an exact scan as fallback (`getContextChunks` in `db.ts`).
- **Validating a URL isn't enough to stop SSRF.** A public page can redirect the crawler to an internal address, so every browser request is checked, redirects included. `[::ffff:127.0.0.1]` also has to be recognised as localhost (`ssrf.ts`).
- **A stream that stops isn't a stream that finished.** If the model fails halfway, a naive client saves half an answer as complete. The client only accepts a stream that ends with `[DONE]`.
- **Citations must not touch code.** `[1]` is a citation in prose but an array index in a code block, so links are added to the rendered page's text nodes, skipping code (`linkCitations` in `main.ts`).
- **Refreshing docs shouldn't cause downtime.** New chunks replace old ones in a single transaction, so questions keep working during a re-crawl.
- **Stolen refresh tokens give themselves away.** Tokens are single-use; replaying an old one revokes that whole login, with a short grace period so two open tabs don't trip it.
- **Generated HTML is untrusted.** The playground runs in a sandboxed frame with its own security policy, so it can't reach the app's cookies or API.

### Known limits

- Chunks are fixed-size and can split a section in half; splitting by heading would likely improve retrieval.
- Retrieval is vector-only: no keyword search or re-ranking, and no automated measure of answer quality yet.
- Rate limits live in memory, so they assume a single server process.
- The browser UI has no automated end-to-end tests.

## Development

```bash
bun run test      # needs DATABASE_URL; database tests are skipped without it
bun x tsc --noEmit
bun run build
```

Tests use fake OpenAI and browser clients, so they cost nothing. They do write to (and clean up in) the configured database. CI runs typecheck, build and tests against a real pgvector instance.

Settings are documented in [`.env.example`](.env.example). **If you deploy this behind a reverse proxy, set `TRUST_PROXY_HOPS`**, and don't reuse the password-less database settings in `docker-compose.yml`, which are for local use only.

| Path | What's there |
|---|---|
| `server.ts`, `routes/` | Server entry point and HTTP routes |
| `rag.ts`, `relevance.ts` | Retrieval, citations, relevance scoring |
| `ingest.ts`, `ingest-jobs.ts`, `ssrf.ts` | Crawl → extract → chunk → embed |
| `db.ts`, `migrations/` | Data layer and schema |
| `auth.ts`, `session.ts`, `cookies.ts` | Authentication |
| `main.ts`, `client-utils.ts`, `style.css` | Frontend |
| `docs/knowledge.md` | Detailed reference, including all API endpoints |

## License

[MIT](LICENSE)
