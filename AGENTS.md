# AGENTS.md

Instructions for AI assistants working on AskDocs. See `README.md` for the overview and `docs/knowledge.md` for the detailed reference.

## Setting it up for a user

1. Check the prerequisites: `bun --version` and `docker info`. If either is missing, or Docker isn't running, ask the user to fix it first.
2. `bun install`
3. `bun run setup`. It's safe to re-run. It creates `.env`, generates `JWT_SECRET`, starts Postgres on port 5433, installs Chrome for the crawler and applies migrations.
4. Ask the user to put their OpenAI key in `.env` themselves as `OPENAI_API_KEY`. Don't ask them to paste it into the chat, and don't print `.env`.
5. Start `bun run dev` in the background. Wait until `http://localhost:3000/health` returns `"status":"ok"`.
6. Ask the user to sign up in the app, then run `bun run make-admin <their email>` and have them reload.
7. They add docs under **Admin**. Suggest a small section first: ingesting and asking questions both cost OpenAI credit.

If something fails, check the troubleshooting table in `README.md`.

## Working on the code

- Use Bun, not Node or npm. The frontend is plain TypeScript; don't add a framework.
- Before finishing, run `bun x tsc --noEmit`, `bun run test` and `bun run build`.
- Tests write to the database in `DATABASE_URL`. OpenAI and the browser are faked; never call the real API from a test.
- Schema changes go in a new `migrations/NNNN_name.sql`. Never edit a migration that has been applied.
- `main.js` and `main.css` are build output. Edit `main.ts` and `style.css`.
- The server runs from the repo root, which contains `.env`. Only files listed in `PUBLIC_FILES` (`routes/app.ts`) may be served.
- Anything inserted with `innerHTML` must go through `htmlEscape` or `renderMarkdown`.
- Any URL the server or crawler fetches must pass the checks in `ssrf.ts`.
