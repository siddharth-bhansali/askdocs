// routes/admin.ts — admin-only RAG source management (T39): list/create/update/delete sources,
// trigger refresh, and auto-generate suggestion chips. Every handler gates on requireAdmin;
// submitted URLs pass the SSRF guard; (re-)ingests run as detached background jobs.
import type { BunRequest } from "bun";
import { json } from "../http";
import { requireAdmin } from "../session";
import {
  listSources, upsertSource, createSource, claimSourceForIngest, getSource, sampleChunks, setSourceProgress,
  type RagSourceConfig,
} from "../db";
import { normalizeRagName } from "../rag-config";
import { unsafeIngestUrl } from "../ssrf";
import { startIngestJob } from "../ingest-jobs";
import { ingestPipeline, removeRag, refreshRag } from "../ingest";
import { getOpenAI } from "../rag";
import { logOpenAIUsage } from "../log";

export const adminRoutes = {
  "/admin/sources": {
    // List all sources with status (for the admin panel).
    GET: async (req: Request) => {
      if (!(await requireAdmin(req))) return json({ error: "Admin only" }, 403);
      const sources = await listSources();
      return json(sources.map((s) => ({
        name: s.name, label: s.label, urls: s.urls, config: s.config,
        chunkCount: s.chunkCount, status: s.status, progress: s.progress, updatedAt: s.updatedAt,
      })));
    },
    // Create + ingest a source. Progress lands in the DB; the UI polls.
    POST: async (req: Request) => {
      if (!(await requireAdmin(req))) return json({ error: "Admin only" }, 403);
      const { name, label, urls, config } = (await req.json()) as {
        name: string; label?: string; urls?: string[]; config?: RagSourceConfig;
      };
      if (!name || !Array.isArray(urls) || urls.length === 0) {
        return json({ error: "name and a non-empty urls array are required" }, 400);
      }
      for (const u of urls) {
        const reason = await unsafeIngestUrl(u);
        if (reason) return json({ error: `Refused URL ${u}: ${reason}` }, 400);
      }
      const source = normalizeRagName(name);
      // Persist the submitted label/config first — ingestPipeline only sets a fallback label.
      if (!(await createSource({ name: source, label: label || name, urls, config }))) {
        return json({ error: `A source named "${source}" already exists. Refresh it, or remove it first to change its URLs.` }, 409);
      }
      await setSourceProgress(source, { stage: "INIT", message: "Queued…", pct: 0 });
      // Detached background job — survives a page refresh; the UI polls for progress.
      startIngestJob(source, (onProgress) => ingestPipeline({ name: source, urls, onProgress }));
      return json({ status: "ingesting" }, 202);
    },
  },

  "/admin/sources/:name": {
    DELETE: async (req: BunRequest<"/admin/sources/:name">) => {
      if (!(await requireAdmin(req))) return json({ error: "Admin only" }, 403);
      const ok = await removeRag(req.params.name);
      return json({ success: ok }, ok ? 200 : 404);
    },
    // Update a source's label/config (playground head + suggestions) — no re-ingest.
    PUT: async (req: BunRequest<"/admin/sources/:name">) => {
      if (!(await requireAdmin(req))) return json({ error: "Admin only" }, 403);
      const src = normalizeRagName(req.params.name);
      const existing = await getSource(src);
      if (!existing) return json({ error: "Source not found" }, 404);
      const { label, config } = (await req.json()) as { label?: string; config?: RagSourceConfig };
      await upsertSource({
        name: src,
        label: label ?? existing.label,
        urls: existing.urls,
        config: config ?? existing.config,
        status: existing.status,
        chunkCount: existing.chunkCount,
      });
      return json({ success: true });
    },
  },

  // Refresh (full rebuild) a source. Optional { urls } body re-seeds the URLs.
  "/admin/sources/:name/refresh": {
    POST: async (req: BunRequest<"/admin/sources/:name/refresh">) => {
      if (!(await requireAdmin(req))) return json({ error: "Admin only" }, 403);
      const source = normalizeRagName(req.params.name);
      const existing = await getSource(source);
      if (!existing) return json({ error: "Source not found" }, 404);
      if (existing.status === "ingesting") return json({ error: "Already ingesting" }, 409);
      let providedUrls: string[] | undefined;
      try { const b = await req.json(); if (Array.isArray(b?.urls)) providedUrls = b.urls; } catch { /* no body is fine */ }
      if (providedUrls) {
        for (const u of providedUrls) {
          const reason = await unsafeIngestUrl(u);
          if (reason) return json({ error: `Refused URL ${u}: ${reason}` }, 400);
        }
      }
      if (!(await claimSourceForIngest(source))) return json({ error: "Already ingesting" }, 409);
      await setSourceProgress(source, { stage: "INIT", message: "Queued…", pct: 0 });
      startIngestJob(source, (onProgress) => refreshRag(source, providedUrls, onProgress));
      return json({ status: "ingesting" }, 202);
    },
  },

  // Auto-generate suggestion chips for a source (topic-based; grounded in chunks if ingested).
  "/admin/suggest": {
    POST: async (req: Request) => {
      if (!(await requireAdmin(req))) return json({ error: "Admin only" }, 403);
      const { name, label } = (await req.json()) as { name?: string; label?: string };
      if (!name) return json({ error: "name is required" }, 400);
      const topic = (label || name).trim();

      // Ground in real content if the source already has chunks.
      let sample = "";
      try {
        const src = normalizeRagName(name);
        const existing = await getSource(src);
        if (existing && existing.chunkCount > 0) {
          sample = (await sampleChunks(src, 6)).join("\n---\n").slice(0, 4000);
        }
      } catch { /* fall back to topic-only */ }

      try {
        const completion = await getOpenAI().chat.completions.create({
          model: "gpt-4o-mini",
          temperature: 0.7,
          messages: [
            {
              role: "system",
              content: `You generate starter suggestion chips for a "${topic}" documentation chat assistant. Return ONLY a JSON array of exactly 4 objects {"label": string, "prompt": string}. "label" is a 2-4 word chip; "prompt" is a full, specific question a developer would ask. No prose, no code fences.`,
            },
            {
              role: "user",
              content: sample
                ? `Excerpts from the ${topic} docs:\n\n${sample}\n\nGenerate 4 suggestion chips grounded in this content.`
                : `Generate 4 suggestion chips for ${topic}.`,
            },
          ],
        });
        logOpenAIUsage("suggest", "gpt-4o-mini", completion.usage, { source: normalizeRagName(name) });
        const raw = (completion.choices[0]?.message?.content || "[]").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
        let suggestions: { label: string; prompt: string }[] = [];
        try {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) {
            suggestions = arr
              .filter((s: any) => s?.label && s?.prompt)
              .map((s: any) => ({ label: String(s.label), prompt: String(s.prompt) }))
              .slice(0, 4);
          }
        } catch { /* leave empty */ }
        return json({ suggestions });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : "Generation failed" }, 500);
      }
    },
  },
};
