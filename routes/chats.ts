// routes/chats.ts — chat persistence (keyset-paginated list, search, CRUD, append-turn,
// duplicate) plus the source picker (/rags) and the AI title generator. Authenticated chats live
// in Postgres; guests get in-memory echoes (the client tracks them locally).
import type { BunRequest } from "bun";
import { json, tooManyRequests } from "../http";
import { getUserFromRequest } from "../session";
import {
  listCuratedChats, listRecentChats, searchChatsForUser, appendChatMessages,
  getChatForUser, saveChatForUser, deleteChatForUser, type Chat,
} from "../db";
import { resolveRagName, getAvailableRags, getOpenAI } from "../rag";
import { rateLimit } from "../rate-limit";
import { clientKey, TITLE_RATE_LIMIT, RATE_WINDOW_MS, type IpSource } from "../request";
import { log, logOpenAIUsage } from "../log";

// Sidebar pagination (T51).
const CHAT_PAGE_SIZE = 50;
const CHAT_SEARCH_LIMIT = 50;

// A title only needs the gist; caps what a guest can bill to us per call.
const MAX_TITLE_INPUT_CHARS = 2_000;

// Cursor is `${updatedAtISO}|${id}` — the ISO timestamp has no "|", so split on the first one.
function parseChatCursor(raw: string | null): { updatedAt: string; id: string } | null {
  if (!raw) return null;
  const i = raw.indexOf("|");
  if (i < 0) return null;
  const updatedAt = raw.slice(0, i);
  const id = raw.slice(i + 1);
  return updatedAt && id ? { updatedAt, id } : null;
}

export const chatRoutes = {
  "/rags": {
    GET: async () => json(await getAvailableRags()),
  },

  "/chats": {
    GET: async (req: Request) => {
      const { user } = await getUserFromRequest(req);
      if (!user) return json({ chats: [], nextCursor: null }); // anonymous: empty page

      // Keyset-paginated (T51): page 1 (no cursor) returns the curated pinned/foldered set plus
      // the first page of recents; later pages return only the next recents slice.
      const url = new URL(req.url);
      const archived = url.searchParams.get("archived") === "1";
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || CHAT_PAGE_SIZE, 1), 100);
      const cursor = parseChatCursor(url.searchParams.get("cursor"));

      const recents = await listRecentChats(user.id, archived, cursor, limit);
      const chats = cursor ? recents : [...await listCuratedChats(user.id, archived), ...recents];

      const last = recents[recents.length - 1];
      const nextCursor = recents.length === limit && last ? `${last.updatedAt}|${last.id}` : null;
      return json({ chats, nextCursor });
    },

    POST: async (req: Request) => {
      const { user } = await getUserFromRequest(req);
      const body = await req.json() as Partial<Chat>;
      const now = new Date().toISOString();

      // Anonymous mode: return the chat without saving (client tracks it locally).
      if (!user) {
        const chat: Chat = {
          id: body.id || crypto.randomUUID(),
          title: body.title || "New Chat",
          rag: await resolveRagName(body.rag),
          model: body.model || "gpt-5.5",
          messages: body.messages || [],
          createdAt: body.createdAt || now,
          updatedAt: now,
          archived: body.archived,
          pinned: body.pinned,
          pinnedAt: body.pinnedAt,
          folder: body.folder,
          tags: body.tags,
        };
        return json({ ...chat, _anonymous: true });
      }

      // Authenticated: save to Postgres.
      let chat: Chat;
      if (body.id) {
        const existing = await getChatForUser(body.id, user.id);
        if (existing) {
          chat = { ...existing, ...body, updatedAt: now } as Chat;
        } else {
          chat = {
            id: body.id,
            title: body.title || "New Chat",
            rag: await resolveRagName(body.rag),
            model: body.model || "gpt-5.5",
            messages: body.messages || [],
            archived: body.archived,
            pinned: body.pinned,
            pinnedAt: body.pinnedAt,
            folder: body.folder,
            tags: body.tags,
            createdAt: now,
            updatedAt: now,
          };
        }
      } else {
        chat = {
          id: crypto.randomUUID(),
          title: body.title || "New Chat",
          rag: await resolveRagName(body.rag),
          model: body.model || "gpt-5.5",
          messages: body.messages || [],
          archived: body.archived,
          pinned: body.pinned,
          pinnedAt: body.pinnedAt,
          folder: body.folder,
          tags: body.tags,
          createdAt: now,
          updatedAt: now,
        };
      }

      const result = await saveChatForUser(chat, user.id);
      if (result.error) return json({ error: result.error }, 500);
      return json(result.chat);
    },
  },

  // Server-side search (T51) covers ALL of a user's chats, not just the lazily-loaded sidebar
  // pages. Declared before /chats/:id so the static path wins over the param route.
  "/chats/search": {
    GET: async (req: Request) => {
      const { user } = await getUserFromRequest(req);
      if (!user) return json({ chats: [] });
      const q = (new URL(req.url).searchParams.get("q") || "").trim();
      if (!q) return json({ chats: [] });
      const chats = await searchChatsForUser(user.id, q, CHAT_SEARCH_LIMIT);
      return json({ chats });
    },
  },

  // Append a turn's new messages without re-sending the whole conversation (T52).
  "/chats/:id/messages": {
    POST: async (req: BunRequest<"/chats/:id/messages">) => {
      const { user } = await getUserFromRequest(req);
      if (!user) return json({ error: "Not authenticated" }, 401);
      const body = await req.json().catch(() => ({})) as { messages?: unknown[]; title?: string; rag?: string; model?: string };
      const messages = Array.isArray(body.messages) ? body.messages : [];
      if (messages.length === 0) return json({ error: "messages required" }, 400);
      const ok = await appendChatMessages(req.params.id, user.id, messages, { title: body.title, rag: body.rag, model: body.model });
      if (!ok) return json({ error: "Chat not found" }, 404);
      return json({ success: true });
    },
  },

  "/chats/:id": {
    GET: async (req: BunRequest<"/chats/:id">) => {
      const { user } = await getUserFromRequest(req);
      if (!user) return json({ error: "Not authenticated" }, 401); // anon chats live in the client
      const chat = await getChatForUser(req.params.id, user.id);
      if (!chat) return json({ error: "Chat not found" }, 404);
      return json(chat);
    },

    DELETE: async (req: BunRequest<"/chats/:id">) => {
      const { user } = await getUserFromRequest(req);
      if (!user) return json({ success: true, _anonymous: true }); // client handles local deletion
      const deleted = await deleteChatForUser(req.params.id, user.id);
      if (!deleted) return json({ error: "Chat not found" }, 404);
      return json({ success: true });
    },
  },

  "/chats/:id/duplicate": {
    POST: async (req: BunRequest<"/chats/:id/duplicate">) => {
      const { user } = await getUserFromRequest(req);
      if (!user) return json({ error: "Not authenticated" }, 401);
      const original = await getChatForUser(req.params.id, user.id);
      if (!original) return json({ error: "Chat not found" }, 404);
      const now = new Date().toISOString();
      const duplicate: Chat = {
        ...original,
        id: crypto.randomUUID(),
        title: `${original.title} (copy)`,
        createdAt: now,
        updatedAt: now,
        archived: false,
      };
      const result = await saveChatForUser(duplicate, user.id);
      if (result.error) return json({ error: result.error }, 500);
      return json(result.chat);
    },
  },

  "/generate-title": {
    POST: async (req: Request, server: IpSource) => {
      const wait = rateLimit(`title:${clientKey(req, server)}`, TITLE_RATE_LIMIT, RATE_WINDOW_MS);
      if (wait !== null) return tooManyRequests(wait);

      const { message } = (await req.json()) as { message: string };
      if (!message || typeof message !== "string") return json({ error: "message is required" }, 400);

      try {
        const completion = await getOpenAI().chat.completions.create({
          model: "gpt-4o-mini",
          temperature: 0,
          max_tokens: 30,
          messages: [
            { role: "system", content: "Generate a very short title (3-6 words max) summarizing this user question. No quotes, no punctuation at the end. Just the title." },
            { role: "user", content: message.slice(0, MAX_TITLE_INPUT_CHARS) },
          ],
        });
        logOpenAIUsage("title", "gpt-4o-mini", completion.usage);
        const title = completion.choices[0]?.message?.content?.trim() || "New Chat";
        return json({ title });
      } catch (err) {
        log.error("title.failed", { err: err instanceof Error ? err.message : String(err) });
        return json({ title: "New Chat" });
      }
    },
  },
};
