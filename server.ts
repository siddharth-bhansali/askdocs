// server.ts — composition root: boot the DB, assemble the route modules into one Bun server,
// add the SPA static fallback, and wire graceful shutdown. All request logic lives in the
// route modules (./routes/*) and the helper layer (http/cookies/session/rag/rate-limit/...).
import "dotenv/config";
import { initDb, dbReady, sql } from "./db";
import { log } from "./log";
import { installSignalHandlers } from "./lifecycle";
import { appRoutes, spaFallback } from "./routes/app";
import { authRoutes } from "./routes/auth";
import { chatRoutes } from "./routes/chats";
import { askRoutes } from "./routes/ask";
import { adminRoutes } from "./routes/admin";

// Test seams + unit-tested helpers, re-exported so `import("../server")` keeps resolving them.
export { rateLimit } from "./rate-limit";
export { AUTH_EMAIL_LIMIT } from "./request";
export { setOpenAIForTests } from "./rag";
export { requireAdmin } from "./session";

// Create tables if they don't exist yet.
await initDb();
if (!dbReady) {
  log.warn("DATABASE_URL not set — auth and chat persistence are disabled (guest mode still works).");
}

// No default sources are seeded — rag_sources is the single source of truth and starts
// empty. Sources (and their config) are created exclusively via the admin panel (T39/T40),
// so /rags reflects only what actually exists in the DB.

const PORT = Number(process.env.PORT) || 3000;

export const server = Bun.serve({
  port: PORT,

  routes: {
    ...appRoutes,
    ...authRoutes,
    ...chatRoutes,
    ...askRoutes,
    ...adminRoutes,
  },

  // Static files, then the SPA shell for extension-less client routes (see routes/app.ts).
  fetch(req) { return spaFallback(req); },
});

log.info("server.started", { url: `http://localhost:${server.port}`, port: server.port });

// Graceful shutdown (T71) — see lifecycle.ts.
installSignalHandlers(server, sql);
