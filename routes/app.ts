// routes/app.ts — the non-API surface: SPA shell ("/" and "/admin"; client-side routing picks
// the view), the container/uptime health probe (T68), and the sandboxed playground preview (T47).
import { join, extname } from "node:path";
import { serveStatic, withSecurity, json, PREVIEW_CSP } from "../http";
import { dbReady, sql } from "../db";

const SERVER_START_MS = Date.now();

const shell = () =>
  serveStatic(join(process.cwd(), "index.html")) ?? withSecurity(new Response("Not found", { status: 404 }));

// Bun.serve `fetch` fallback: serve real static files, then fall back to the SPA shell for
// extension-less client routes (e.g. /{chatId}) so a deep-link load/refresh boots the app, which
// then routes from the URL. Anything with a file extension that doesn't exist is a real 404.
export function spaFallback(req: Request): Response {
  const url = new URL(req.url);
  const staticResponse = serveStatic(join(process.cwd(), url.pathname));
  if (staticResponse) return staticResponse;
  if (!extname(url.pathname)) return shell();
  return withSecurity(new Response("Not found", { status: 404 }));
}

export const appRoutes = {
  // Routed through serveStatic so the security headers / CSP apply (T47).
  "/": shell,
  "/admin": shell,

  // Liveness/readiness probe. Pings the DB so a server that's up but can't reach Postgres
  // reports 503 (degraded), not a misleading 200.
  "/health": async () => {
    let db: "ok" | "down" | "disabled" = dbReady ? "ok" : "disabled";
    if (dbReady) {
      try {
        await sql!`SELECT 1`;
      } catch {
        db = "down";
      }
    }
    const healthy = db !== "down";
    return json(
      { status: healthy ? "ok" : "unhealthy", db, uptime_s: Math.floor((Date.now() - SERVER_START_MS) / 1000) },
      healthy ? 200 : 503,
    );
  },

  // Reflects the composed HTML the client builds back into the sandboxed <iframe> with its own
  // self-sandboxing CSP, so the strict app policy doesn't break the CDN/inline code the preview
  // needs — and the preview can't touch the app origin.
  "/preview": {
    POST: async (req: Request) => {
      const form = await req.formData().catch(() => null);
      const html = form ? String(form.get("html") ?? "") : "";
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": PREVIEW_CSP,
          "X-Content-Type-Options": "nosniff",
        },
      });
    },
  },
};
