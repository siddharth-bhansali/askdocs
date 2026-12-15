import { marked } from "marked";
import hljs from "highlight.js";
import DOMPurify from "dompurify";
import "highlight.js/styles/github-dark.css";
import {
  htmlEscape, readSSE, dateMs, highlightMatch, parseSuggestions,
  formatMessageTime, buildConfidenceIndicator, buildSources, splitCitations,
} from "./client-utils";
import type { Message, Chat, ChatSummary, PlaygroundConfig, Suggestion } from "./types";

// Configure marked for safe rendering
marked.setOptions({
  breaks: true,
  gfm: true
});

// Render untrusted markdown (LLM output) to HTML, then sanitize (T4). `marked` has no
// sanitizer of its own and the result is written straight into innerHTML, so without this a
// model could emit <script>/<img onerror>/javascript: links and have them execute in-page.
// The session token now lives in an httpOnly cookie (T5) so a script can't exfiltrate it,
// but injected script would still run with the user's auto-sent cookie (act-on-behalf) and
// could deface/phish — so this stays essential. DOMPurify strips scripts, event handlers,
// and dangerous URL schemes while keeping the markup + `class` attributes that highlight.js
// and the code-block buttons rely on.
function renderMarkdown(src: string): string {
  return DOMPurify.sanitize(marked.parse(src) as string);
}

// Turn [n] markers in a rendered answer into links to the cited page. Works on text nodes after
// sanitizing, and skips code and existing links so `arr[1]` is never touched.
function linkCitations(root: HTMLElement, sources: string[] | undefined): void {
  if (!sources?.length) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    if (node.parentElement?.closest("pre, code, a")) continue;
    const parts = splitCitations(node.data, sources);
    if (!parts.some((p) => typeof p === "number")) continue;
    node.replaceWith(...parts.map((p) => {
      if (typeof p === "string") return p;
      const a = document.createElement("a");
      a.className = "citation";
      a.href = a.title = sources[p - 1]!;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = String(p);
      return a;
    }));
  }
}

// ============ AUTH STATE ============
interface UserProfile {
  id: string;
  email: string;
  name?: string;
  username?: string;
  isAdmin?: boolean;
}

interface AuthState {
  user: UserProfile | null;
  isAuthenticated: boolean;
}

// Tokens are no longer held in JS — they live in httpOnly cookies the browser sends
// automatically on same-origin requests (T5). Auth state here is just the resolved user.
let authState: AuthState = {
  user: null,
  isAuthenticated: false
};

// Anonymous mode chat storage (in-memory)
let anonymousChats: Chat[] = [];

// Auth now rides on the httpOnly session cookie, which the browser attaches automatically on
// same-origin requests — there's no token to add here (T5). Kept as a wrapper so call sites
// don't change.
async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  return fetch(url, options);
}

// Apply a /auth/me response to auth state. Returns true if authenticated.
function applyMe(data: any): boolean {
  if (data?.authenticated && data.user) {
    authState.isAuthenticated = true;
    authState.user = {
      id: data.user.id,
      email: data.user.email,
      name: data.profile?.name || data.user.user_metadata?.name,
      username: data.profile?.username || data.user.user_metadata?.username,
      isAdmin: !!data.user.isAdmin
    };
    return true;
  }
  return false;
}

// Resolve the current session from the cookie. If the access cookie is missing/expired, try
// a single refresh (which rotates the cookie) and re-check.
async function checkAuthStatus(): Promise<void> {
  try {
    let data = await (await authFetch("/auth/me")).json();
    if (!applyMe(data)) {
      if (await refreshAuthToken()) {
        data = await (await authFetch("/auth/me")).json();
        if (!applyMe(data)) clearAuth();
      } else {
        clearAuth();
      }
    }
  } catch {
    clearAuth();
  }

  updateAuthUI();
}

// Ask the server to rotate the session using the httpOnly refresh cookie. New cookies are set
// by the server on success; nothing is stored in JS.
async function refreshAuthToken(): Promise<boolean> {
  try {
    const res = await fetch("/auth/refresh", { method: "POST" });
    return res.ok;
  } catch {
    return false;
  }
}

function clearAuth(): void {
  authState.user = null;
  authState.isAuthenticated = false;
}

async function login(email: string, password: string): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await fetch("/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password })
    });

    const data = await res.json();

    if (!res.ok) {
      return { success: false, error: data.error || "Login failed" };
    }

    if (data.user) {
      // Tokens were set as httpOnly cookies by the server; we only keep the user here.
      authState.user = {
        id: data.user.id,
        email: data.user.email,
        name: data.profile?.name || data.user.user_metadata?.name,
        username: data.profile?.username || data.user.user_metadata?.username,
        isAdmin: !!data.user.isAdmin
      };
      authState.isAuthenticated = true;

      // Don't update UI here - let the caller handle it after closing modal
      return { success: true };
    }

    return { success: false, error: "No session returned" };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

async function signup(email: string, password: string, name?: string, username?: string): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await fetch("/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, name, username })
    });

    const data = await res.json();

    if (!res.ok) {
      return { success: false, error: data.error || "Signup failed" };
    }

    if (data.user) {
      // Tokens were set as httpOnly cookies by the server; we only keep the user here.
      authState.user = {
        id: data.user.id,
        email: data.user.email,
        name: data.user.user_metadata?.name,
        username: data.user.user_metadata?.username,
        isAdmin: !!data.user.isAdmin
      };
      authState.isAuthenticated = true;

      // Don't update UI here - let the caller handle it after closing modal
      return { success: true };
    }

    return { success: true, error: "Account created — please log in" };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

async function logout(): Promise<void> {
  // Clears the httpOnly cookies + revokes the refresh token server-side (T5).
  try { await fetch("/auth/logout", { method: "POST" }); } catch { /* clear locally anyway */ }
  clearAuth();
  anonymousChats = [];
  updateAuthUI();
  startNewChat();
  loadChatList();
}

function updateAuthUI(): void {
  const authSection = document.getElementById("authSection");
  const profileDropdown = document.getElementById("profileDropdown");
  const guestBadge = document.getElementById("guestBadge");
  const profileMenuName = document.getElementById("profileMenuName");
  const profileMenuEmail = document.getElementById("profileMenuEmail");

  if (authState.isAuthenticated && authState.user) {
    // Hide login button and guest badge, show profile dropdown
    if (authSection) authSection.classList.add("hidden");
    if (profileDropdown) profileDropdown.classList.remove("hidden");
    if (guestBadge) guestBadge.classList.add("hidden");

    // Update profile menu info
    if (profileMenuName) {
      profileMenuName.textContent = authState.user.name || authState.user.username || "User";
    }
    if (profileMenuEmail) {
      profileMenuEmail.textContent = authState.user.email;
    }
    // Admin-only "Manage sources" nav entry.
    document.getElementById("adminBtn")?.classList.toggle("hidden", !authState.user.isAdmin);
  } else {
    // Show login button and guest badge, hide profile dropdown
    if (authSection) authSection.classList.remove("hidden");
    if (profileDropdown) profileDropdown.classList.add("hidden");
    if (guestBadge) guestBadge.classList.remove("hidden");
  }
}

const questionEl = document.getElementById("question") as HTMLTextAreaElement;
const ragEl = document.getElementById("rag") as HTMLSelectElement;

// Single chat model for now — the model picker was dropped (one model is enough). When we add
// multi-provider support (OpenAI / Claude / Gemini) this becomes a provider/model selector.
const MODEL = "gpt-5.5";
const chatEl = document.getElementById("chat") as HTMLDivElement;
const askBtn = document.getElementById("askBtn") as HTMLButtonElement;

// Playground elements
const appWrapper = document.querySelector(".app-wrapper") as HTMLDivElement;
const playground = document.getElementById("playground") as HTMLDivElement;
const playgroundCode = document.getElementById("playgroundCode") as HTMLTextAreaElement;
const playgroundLabel = document.getElementById("playgroundLabel") as HTMLLabelElement;
const previewFrame = document.getElementById("previewFrame") as HTMLIFrameElement;
const closePlayground = document.getElementById("closePlayground") as HTMLButtonElement;
const copyCode = document.getElementById("copyCode") as HTMLButtonElement;
const clearCode = document.getElementById("clearCode") as HTMLButtonElement;
const togglePlayground = document.getElementById("togglePlayground") as HTMLButtonElement;
const fullscreenPlayground = document.getElementById("fullscreenPlayground") as HTMLButtonElement;
const playgroundResizer = document.getElementById("playgroundResizer") as HTMLDivElement;
const playgroundEditor = document.querySelector(".playground-editor") as HTMLDivElement;
const playgroundPreview = document.querySelector(".playground-preview") as HTMLDivElement;
const playgroundContent = document.querySelector(".playground-content") as HTMLDivElement;
const previewLoader = document.getElementById("previewLoader") as HTMLDivElement;

// Suggestion elements
const suggestions = document.getElementById("suggestions") as HTMLDivElement;
let suggestionCards = document.querySelectorAll(".suggestion-card") as NodeListOf<HTMLButtonElement>;

// Conversation state
let conversationHistory: Message[] = [];
// How many messages are already persisted server-side, so a turn can append just the delta
// instead of re-sending the whole conversation (T52).
let persistedCount = 0;
// Aborts the in-flight /ask stream so the send button can double as a "Stop generating"
// control (T55). isStreaming flips the button between send and stop modes.
let askController: AbortController | null = null;
let isStreaming = false;

// Reflect the active chat in the browser tab title.
const APP_NAME = "AskDocs";
function setDocTitle(chatTitle?: string): void {
  document.title = chatTitle ? `${chatTitle} · ${APP_NAME}` : APP_NAME;
}

// Point the URL at a chat without adding a history entry — used when a freshly-sent message
// mints the chat id, so the URL reflects it immediately (not only after a refresh).
function reflectChatUrl(id: string): void {
  if (location.pathname !== `/${id}`) history.replaceState({}, "", `/${id}`);
}
let conversationStarted = false;
const CONTEXT_WARNING_CHARS = 50000; // ~12k tokens, warn when approaching limits

// Chat persistence — Chat/ChatSummary/Message are shared with the server (types.ts, T66).

let currentChatId: string | null = null;
let chatList: ChatSummary[] = [];
let showArchived = false;
let collapsedFolders: Set<string> = new Set();
let sidebarFilter = "";
// Sidebar pagination state (T51): cursor for the next page of recents, plus a load guard.
let chatsCursor: string | null = null;
let loadingMore = false;
let chatsObserver: IntersectionObserver | null = null;

interface ChatPage { chats: ChatSummary[]; nextCursor: string | null }

// Chat API functions
async function fetchChats(cursor: string | null = null): Promise<ChatPage> {
  // Anonymous mode: all local chats in one (unpaginated) page.
  if (!authState.isAuthenticated) {
    const chats = anonymousChats.map(c => ({
      id: c.id,
      title: c.title,
      rag: c.rag,
      updatedAt: c.updatedAt,
      archived: c.archived || false,
      pinned: false,
      pinnedAt: null,
      folder: null,
      tags: []
    }));
    return { chats, nextCursor: null };
  }

  const params = new URLSearchParams();
  if (cursor) params.set("cursor", cursor);
  if (showArchived) params.set("archived", "1");
  const qs = params.toString();
  const res = await authFetch(`/chats${qs ? `?${qs}` : ""}`);
  return res.json();
}

async function fetchChat(id: string): Promise<Chat | null> {
  // Anonymous mode: return from local storage
  if (!authState.isAuthenticated) {
    return anonymousChats.find(c => c.id === id) || null;
  }

  const res = await authFetch(`/chats/${id}`);
  if (!res.ok) return null;
  return res.json();
}

async function generateTitle(message: string): Promise<string> {
  try {
    const res = await fetch("/generate-title", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message })
    });
    const data = await res.json();
    return data.title || "New Chat";
  } catch {
    return "New Chat";
  }
}

// forceFull overwrites the whole message array instead of appending the delta — needed when a
// turn REPLACES history rather than extending it (e.g. regenerate, T55), which the append-only
// path (T52) can't express.
async function saveCurrentChat(forceFull = false): Promise<void> {
  if (conversationHistory.length === 0) return;

  // The chat id is now minted up front (ask()), so "new" means "nothing persisted yet".
  const isNewChat = persistedCount === 0;
  let title: string | undefined;

  // Only generate AI title for new chats
  if (isNewChat) {
    const firstUserMsg = conversationHistory.find(m => m.role === "user");
    if (firstUserMsg) {
      title = await generateTitle(firstUserMsg.content);
      if (title) setDocTitle(title);
    }
  }

  const now = new Date().toISOString();
  const chatId = currentChatId || crypto.randomUUID();

  // Anonymous mode: store in memory only
  if (!authState.isAuthenticated) {
    const existingIdx = anonymousChats.findIndex(c => c.id === chatId);
    const chatData: Chat = {
      id: chatId,
      title: title || (existingIdx >= 0 ? anonymousChats[existingIdx].title : "New Chat"),
      rag: ragEl.value,
      model: MODEL,
      messages: conversationHistory,
      createdAt: existingIdx >= 0 ? anonymousChats[existingIdx].createdAt : now,
      updatedAt: now
    };

    if (existingIdx >= 0) {
      anonymousChats[existingIdx] = chatData;
    } else {
      anonymousChats.push(chatData);
    }

    currentChatId = chatId;
    reflectChatUrl(chatId);
    await loadChatList();
    return;
  }

  // Authenticated mode. First save (nothing persisted) or a regenerate: full upsert with the
  // client-minted id — creates the chat or replaces its whole array. Otherwise append just this
  // turn's new messages (T52).
  if (isNewChat || forceFull) {
    const res = await authFetch("/chats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: currentChatId, ...(title && { title }), rag: ragEl.value, model: MODEL, messages: conversationHistory }),
    });
    if (res.ok) {
      const saved = await res.json().catch(() => null) as Chat | null;
      if (saved?.id) currentChatId = saved.id;
      persistedCount = conversationHistory.length;
      reflectChatUrl(currentChatId!);
    }
  } else {
    const delta = conversationHistory.slice(persistedCount);
    if (delta.length === 0) return; // nothing new to persist

    const res = await authFetch(`/chats/${currentChatId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: delta, ...(title && { title }), rag: ragEl.value, model: MODEL }),
    });
    if (res.ok) persistedCount = conversationHistory.length;
  }

  // Refresh chat list
  await loadChatList();
}

// Save the in-memory guest chats to the now-authenticated account (T21). The anon chat id is
// preserved so a burst of POSTs can't collide on the server's Date.now()-based id fallback.
// Best-effort: a single failed chat is skipped rather than aborting the rest.
async function migrateGuestChats(): Promise<number> {
  const chats = anonymousChats.filter(c => c.messages.length > 0);
  let saved = 0;
  for (const c of chats) {
    try {
      const res = await authFetch("/chats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: c.id, title: c.title, rag: c.rag, model: c.model, messages: c.messages }),
      });
      if (res.ok) saved++;
    } catch { /* skip this one */ }
  }
  return saved;
}

async function deleteCurrentChat(): Promise<void> {
  if (!currentChatId) return;

  // Anonymous mode: remove from local storage
  if (!authState.isAuthenticated) {
    anonymousChats = anonymousChats.filter(c => c.id !== currentChatId);
    startNewChat();
    renderChatList();
    return;
  }

  await authFetch(`/chats/${currentChatId}`, { method: "DELETE" });
  startNewChat();
  await loadChatList();
}

async function loadChat(id: string, push = true): Promise<boolean> {
  const chat = await fetchChat(id);
  if (!chat) return false;

  // Reflect the open chat in the URL so it's deep-linkable / refresh-safe (push=false when the
  // navigation came FROM the URL, e.g. back/forward or a direct load).
  if (push && location.pathname !== `/${chat.id}`) history.pushState({}, "", `/${chat.id}`);

  // Reset state
  currentChatId = chat.id;
  conversationHistory = chat.messages;
  persistedCount = chat.messages.length;
  conversationStarted = chat.messages.length > 0;

  // Set RAG (model is fixed app-wide now)
  ragEl.value = chat.rag;

  // Lock RAG if conversation started
  if (conversationStarted) {
    ragEl.disabled = true;
    ragEl.title = "Cannot change documentation source during conversation. Clear chat to switch.";
  }

  // Render messages
  renderMessages();
  updatePlaygroundVisibility();
  hideSuggestions();
  updateChatListSelection();
  setDocTitle(chat.title);
  return true;
}

function startNewChat(push = true): void {
  if (push && location.pathname !== "/") history.pushState({}, "", "/");
  setDocTitle();
  currentChatId = null;
  conversationHistory = [];
  persistedCount = 0;
  conversationStarted = false;
  ragEl.disabled = false;
  ragEl.title = "";

  // Clear chat UI
  const messagesOnly = chatEl.querySelectorAll(".message, .context-warning, .follow-ups");
  messagesOnly.forEach(el => el.remove());

  // Show suggestions
  if (suggestions) {
    suggestions.style.display = "";
  }
  updateSuggestions();
  updateChatListSelection();
}

function renderMessages(): void {
  // Clear existing messages
  const messagesOnly = chatEl.querySelectorAll(".message, .context-warning, .follow-ups");
  messagesOnly.forEach(el => el.remove());

  // Render all messages
  for (const msg of conversationHistory) {
    let content = msg.role === "assistant" ? renderMarkdown(msg.content) : htmlEscape(msg.content);
    if (msg.role === "assistant" && typeof msg.confidence === "number") {
      content = buildConfidenceIndicator(msg.confidence) + content;
    }
    if (msg.role === "assistant" && msg.stopped) {
      content += `<div class="stopped-note">Stopped</div>`;
    }
    if (msg.role === "assistant") content += buildSources(msg.sources, msg.content);
    const el = addMessage(msg.role, content, msg.timestamp);
    if (msg.role === "assistant") {
      el.querySelectorAll("pre code").forEach((block) => {
        hljs.highlightElement(block as HTMLElement);
      });
      addCodeButtons(el);
      linkCitations(el, msg.sources);
    }
  }
  attachRegenerateButton();

  // Re-show the latest answer's follow-up chips (only the last turn's, matching live behavior).
  const last = conversationHistory[conversationHistory.length - 1];
  if (last?.role === "assistant" && last.followups?.length) renderFollowups(last.followups);
}

async function loadChatList(): Promise<void> {
  const page = await fetchChats();
  chatList = page.chats;
  chatsCursor = page.nextCursor;
  renderChatList();
}

// Lazy-load the next page of recents when the sentinel scrolls into view (T51).
async function loadMoreChats(): Promise<void> {
  if (loadingMore || !chatsCursor) return;
  loadingMore = true;
  try {
    const page = await fetchChats(chatsCursor);
    const seen = new Set(chatList.map(c => c.id));
    chatList.push(...page.chats.filter(c => !seen.has(c.id)));
    chatsCursor = page.nextCursor;
    renderChatList();
  } catch {
    // transient: keep the cursor so the next intersection retries
  } finally {
    loadingMore = false;
  }
}

function attachLoadMoreSentinel(listEl: HTMLElement): void {
  if (chatsObserver) { chatsObserver.disconnect(); chatsObserver = null; }
  // Nothing more to load, or the inline filter is narrowing the already-loaded set.
  if (!chatsCursor || sidebarFilter) return;
  const sentinel = document.createElement("div");
  sentinel.className = "chat-list-sentinel";
  (listEl.querySelector(".chat-unfoldered-zone") || listEl).appendChild(sentinel);
  chatsObserver = new IntersectionObserver(
    (entries) => { if (entries.some(e => e.isIntersecting)) loadMoreChats(); },
    { root: listEl, rootMargin: "150px" },
  );
  chatsObserver.observe(sentinel);
}

function renderChatList(): void {
  const listEl = document.getElementById("chatList");
  if (!listEl) return;

  // Filter chats by archive status and search term
  const filterQuery = sidebarFilter.toLowerCase();
  const filteredChats = chatList
    .filter(chat => showArchived ? chat.archived : !chat.archived)
    .filter(chat => {
      if (!filterQuery) return true;
      return chat.title.toLowerCase().includes(filterQuery) ||
             chat.rag.toLowerCase().includes(filterQuery) ||
             (chat.tags && chat.tags.some(t => t.toLowerCase().includes(filterQuery)));
    });

  if (filteredChats.length === 0) {
    if (chatsObserver) { chatsObserver.disconnect(); chatsObserver = null; }
    const emptyMsg = sidebarFilter
      ? "No matching chats"
      : (showArchived ? "No archived chats" : "No saved chats");
    listEl.innerHTML = `<div class="chat-list-empty">${emptyMsg}</div>`;
    return;
  }

  // Sort function for chats (pinned first, then by date). dateMs() guards null/invalid dates
  // so the comparator never returns NaN (which corrupts Array.sort). (T13)
  const sortChats = (chats: ChatSummary[]) => chats.sort((a, b) => {
    if (a.pinned && !b.pinned) return -1;
    if (!a.pinned && b.pinned) return 1;
    if (a.pinned && b.pinned) {
      return dateMs(b.pinnedAt) - dateMs(a.pinnedAt);
    }
    return dateMs(b.updatedAt) - dateMs(a.updatedAt);
  });

  // Group chats by folder
  const folders = new Map<string, ChatSummary[]>();
  const unfolderedChats: ChatSummary[] = [];

  filteredChats.forEach(chat => {
    if (chat.folder) {
      if (!folders.has(chat.folder)) {
        folders.set(chat.folder, []);
      }
      folders.get(chat.folder)!.push(chat);
    } else {
      unfolderedChats.push(chat);
    }
  });

  // Sort folders alphabetically, sort chats within each folder
  const sortedFolders = Array.from(folders.keys()).sort();

  // Render chat item HTML
  const renderChatItem = (chat: ChatSummary) => {
    const ragConfig = ragConfigs.find(r => r.name === chat.rag);
    const ragLabel = ragConfig?.label || chat.rag;
    const dateTime = new Date(chat.updatedAt).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit"
    });
    const isActive = chat.id === currentChatId;
    const pinIcon = chat.pinned ? `<svg class="pin-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1z"/></svg>` : '';
    const tagsHtml = chat.tags.length > 0
      ? `<div class="chat-item-tags">${chat.tags.map(t => `<span class="chat-tag">${htmlEscape(t)}</span>`).join('')}</div>`
      : '';

    // All user-controlled strings (title, tags, folder, even the admin-set label) are escaped
    // — they land in innerHTML, incl. attribute values where a stray quote would break out. (T28)
    return `<div class="chat-item ${isActive ? 'active' : ''} ${chat.pinned ? 'pinned' : ''}" draggable="true" data-id="${chat.id}" data-archived="${chat.archived}" data-pinned="${chat.pinned}" data-folder="${htmlEscape(chat.folder || '')}" data-tags="${htmlEscape(chat.tags.join(','))}">
      <div class="chat-item-title">${pinIcon}${htmlEscape(chat.title)}</div>
      ${tagsHtml}
      <div class="chat-item-meta">${htmlEscape(ragLabel)} · ${dateTime}</div>
    </div>`;
  };

  let html = '';

  // Render folders
  sortedFolders.forEach(folderName => {
    const folderChats = sortChats(folders.get(folderName)!);
    const isCollapsed = collapsedFolders.has(folderName);
    const chevronIcon = isCollapsed
      ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18l6-6-6-6"/></svg>`
      : `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg>`;

    html += `<div class="chat-folder" data-folder="${htmlEscape(folderName)}">
      <div class="chat-folder-header">
        <span class="folder-chevron">${chevronIcon}</span>
        <svg class="folder-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
        <span class="folder-name">${htmlEscape(folderName)}</span>
        <span class="folder-count">${folderChats.length}</span>
      </div>
      <div class="chat-folder-items ${isCollapsed ? 'collapsed' : ''}">
        ${folderChats.map(renderChatItem).join('')}
      </div>
    </div>`;
  });

  // Render unfoldered chats with drop zone
  const sorted = sortChats(unfolderedChats);
  html += `<div class="chat-unfoldered-zone" data-folder="">
    ${sorted.length > 0 ? sorted.map(renderChatItem).join('') : ''}
  </div>`;

  listEl.innerHTML = html;
  attachLoadMoreSentinel(listEl);

  // Bind folder toggle handlers
  listEl.querySelectorAll(".chat-folder-header").forEach(header => {
    header.addEventListener("click", (e) => {
      e.stopPropagation();
      const folder = (header.parentElement as HTMLElement).dataset.folder;
      if (!folder) return;

      if (collapsedFolders.has(folder)) {
        collapsedFolders.delete(folder);
      } else {
        collapsedFolders.add(folder);
      }
      renderChatList();
    });
    // Right-click for folder context menu
    header.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const folder = (header.parentElement as HTMLElement).dataset.folder;
      if (folder) {
        showFolderContextMenu(e as MouseEvent, folder);
      }
    });
  });

  // Bind chat item click handlers
  listEl.querySelectorAll(".chat-item").forEach(item => {
    item.addEventListener("click", () => {
      const id = (item as HTMLElement).dataset.id;
      if (id) { loadChat(id); collapseSidebarOnMobile(); }
    });
    // Right-click for context menu
    item.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showContextMenu(e as MouseEvent, item as HTMLElement);
    });
    // Drag start
    item.addEventListener("dragstart", (e) => {
      const el = item as HTMLElement;
      el.classList.add("dragging");
      (e as DragEvent).dataTransfer?.setData("text/plain", el.dataset.id || "");
    });
    // Drag end
    item.addEventListener("dragend", () => {
      (item as HTMLElement).classList.remove("dragging");
      // Remove all drag-over states
      document.querySelectorAll(".drag-over").forEach(el => el.classList.remove("drag-over"));
    });
  });

  // Bind folder drop handlers
  listEl.querySelectorAll(".chat-folder-header").forEach(header => {
    header.addEventListener("dragover", (e) => {
      e.preventDefault();
      (header as HTMLElement).classList.add("drag-over");
    });
    header.addEventListener("dragleave", () => {
      (header as HTMLElement).classList.remove("drag-over");
    });
    header.addEventListener("drop", async (e) => {
      e.preventDefault();
      (header as HTMLElement).classList.remove("drag-over");
      const chatId = (e as DragEvent).dataTransfer?.getData("text/plain");
      const targetFolder = (header.parentElement as HTMLElement).dataset.folder;
      if (!chatId || !targetFolder) return;

      // Move chat to folder
      await authFetch("/chats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: chatId, folder: targetFolder })
      });
      await loadChatList();
    });
  });

  // Bind unfoldered zone drop handler (remove from folder)
  const unfolderedZone = listEl.querySelector(".chat-unfoldered-zone");
  if (unfolderedZone) {
    unfolderedZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      (unfolderedZone as HTMLElement).classList.add("drag-over");
    });
    unfolderedZone.addEventListener("dragleave", (e) => {
      // Only remove if actually leaving the zone (not entering a child)
      if (!unfolderedZone.contains((e as DragEvent).relatedTarget as Node)) {
        (unfolderedZone as HTMLElement).classList.remove("drag-over");
      }
    });
    unfolderedZone.addEventListener("drop", async (e) => {
      e.preventDefault();
      (unfolderedZone as HTMLElement).classList.remove("drag-over");
      const chatId = (e as DragEvent).dataTransfer?.getData("text/plain");
      if (!chatId) return;

      const chat = chatList.find(c => c.id === chatId);
      if (!chat || !chat.folder) return; // Only act if chat was in a folder

      // Remove from folder
      await authFetch("/chats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: chatId, folder: null })
      });
      await loadChatList();
    });
  }
}

function updateChatListSelection(): void {
  const items = document.querySelectorAll(".chat-item");
  items.forEach(item => {
    const id = (item as HTMLElement).dataset.id;
    item.classList.toggle("active", id === currentChatId);
  });
}

// RAG config types (from server)
interface RagConfig {
  name: string;
  label: string;
  playground: PlaygroundConfig;
  suggestions: Suggestion[];
}

// Store loaded RAG configs
let ragConfigs: RagConfig[] = [];

// Get current RAG config
function getCurrentRagConfig(): RagConfig | undefined {
  return ragConfigs.find(r => r.name === ragEl.value);
}

// Update suggestion cards based on selected RAG
function updateSuggestions() {
  const config = getCurrentRagConfig();
  const prompts = config?.suggestions || [];

  // First run: nothing has been ingested yet, so say what to do instead of showing a blank page.
  if (ragConfigs.length === 0) {
    suggestions.innerHTML = authState.user?.isAdmin
      ? `<div class="empty-state"><p>No documentation yet.</p><button type="button" class="suggestion-card">Add your first source</button></div>`
      : `<div class="empty-state"><p>No documentation yet. An admin needs to add a source first.</p><p>Setting this up yourself? Sign up, then run <code>bun run make-admin your@email</code> and reload.</p></div>`;
    suggestions.querySelector("button")?.addEventListener("click", () => showAdminView());
    return;
  }

  if (prompts.length === 0) {
    suggestions.innerHTML = "";
    return;
  }

  suggestions.innerHTML = prompts.map(({ label, prompt }) =>
    `<button type="button" class="suggestion-card" data-prompt="${htmlEscape(prompt)}">${htmlEscape(label)}</button>`
  ).join("");

  // Re-bind click handlers
  suggestionCards = document.querySelectorAll(".suggestion-card") as NodeListOf<HTMLButtonElement>;
  suggestionCards.forEach((card) => {
    card.onclick = () => {
      const prompt = card.dataset.prompt || "";
      questionEl.value = prompt;
      ask();
    };
  });
}

// Update playground visibility and label based on RAG config
function updatePlaygroundVisibility() {
  const config = getCurrentRagConfig();
  const playgroundEnabled = config?.playground?.enabled ?? false;

  togglePlayground.style.display = playgroundEnabled ? "" : "none";

  // Update playground label to match selected RAG
  if (config) {
    playgroundLabel.textContent = `HTML + ${config.label}`;
  }

  // Close playground if it's open and now disabled
  if (!playgroundEnabled && !playground.classList.contains("hidden")) {
    closePlaygroundPanel();
  }
}

// Update UI when RAG changes
ragEl.onchange = () => {
  updateSuggestions();
  updatePlaygroundVisibility();
};

// The send button doubles as a stop button while a response is streaming (T55).
const SEND_ICON = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`;
const STOP_ICON = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`;

function setStreaming(on: boolean): void {
  isStreaming = on;
  if (on) document.querySelectorAll(".regenerate-btn").forEach((el) => el.remove());
  askBtn.classList.toggle("streaming", on);
  askBtn.title = on ? "Stop generating" : "Send message";
  askBtn.setAttribute("aria-label", askBtn.title);
  askBtn.innerHTML = on ? STOP_ICON : SEND_ICON;
}

function stopStreaming(): void {
  askController?.abort();
}

askBtn.onclick = () => (isStreaming ? stopStreaming() : ask());

// New chat button
const newChatBtn = document.getElementById("newChatBtn") as HTMLButtonElement;
newChatBtn.onclick = () => {
  startNewChat();
};

// Collapse sidebar toggle
const chatSidebar = document.querySelector(".chat-sidebar") as HTMLElement;
const collapseSidebarBtn = document.getElementById("collapseSidebar") as HTMLButtonElement;
collapseSidebarBtn.onclick = () => {
  chatSidebar.classList.toggle("collapsed");
  localStorage.setItem("sidebarCollapsed", chatSidebar.classList.contains("collapsed") ? "1" : "0");
};

// Restore sidebar state from localStorage. On mobile the sidebar is a fixed overlay (T19),
// so default it collapsed (a 48px strip) unless the user has an explicit preference.
const savedSidebar = localStorage.getItem("sidebarCollapsed");
if (savedSidebar === "1" || (savedSidebar === null && window.innerWidth <= 768)) {
  chatSidebar.classList.add("collapsed");
}

// On mobile, collapse the overlay sidebar after the user opens a chat so it stops covering
// the conversation (no-op on desktop, where the sidebar sits in its own column). (T19)
function collapseSidebarOnMobile(): void {
  if (window.innerWidth <= 768) chatSidebar.classList.add("collapsed");
}

// Sidebar search filter
const sidebarSearchInput = document.getElementById("sidebarSearch") as HTMLInputElement;
sidebarSearchInput.addEventListener("input", () => {
  sidebarFilter = sidebarSearchInput.value;
  renderChatList();
});

// Help modal
const helpModal = document.getElementById("helpModal") as HTMLDivElement;
const helpBtn = document.getElementById("helpBtn") as HTMLButtonElement;
const closeHelpModalBtn = document.getElementById("closeHelpModal") as HTMLButtonElement;

function showHelpModal(): void {
  helpModal.classList.remove("hidden");
}

function hideHelpModal(): void {
  helpModal.classList.add("hidden");
}

helpBtn.onclick = () => showHelpModal();
closeHelpModalBtn.onclick = () => hideHelpModal();
helpModal.onclick = (e) => {
  if (e.target === helpModal) hideHelpModal();
};

// Delete confirmation modal
const deleteModal = document.getElementById("deleteModal") as HTMLDivElement;
const confirmDeleteBtn = document.getElementById("confirmDelete") as HTMLButtonElement;
const cancelDeleteBtn = document.getElementById("cancelDelete") as HTMLButtonElement;
let deleteResolve: ((confirmed: boolean) => void) | null = null;

function showDeleteModal(): Promise<boolean> {
  deleteModal.classList.remove("hidden");
  return new Promise(resolve => {
    deleteResolve = resolve;
  });
}

function hideDeleteModal(confirmed: boolean): void {
  deleteModal.classList.add("hidden");
  if (deleteResolve) {
    deleteResolve(confirmed);
    deleteResolve = null;
  }
}

confirmDeleteBtn.onclick = () => hideDeleteModal(true);
cancelDeleteBtn.onclick = () => hideDeleteModal(false);
deleteModal.onclick = (e) => {
  if (e.target === deleteModal) hideDeleteModal(false);
};

// Rename modal
const renameModal = document.getElementById("renameModal") as HTMLDivElement;
const renameInput = document.getElementById("renameInput") as HTMLInputElement;
const confirmRenameBtn = document.getElementById("confirmRename") as HTMLButtonElement;
const cancelRenameBtn = document.getElementById("cancelRename") as HTMLButtonElement;
let renameResolve: ((newName: string | null) => void) | null = null;

function showRenameModal(currentName: string): Promise<string | null> {
  renameInput.value = currentName;
  confirmRenameBtn.disabled = !currentName.trim();
  renameModal.classList.remove("hidden");
  setTimeout(() => {
    renameInput.focus();
    renameInput.select();
  }, 50);
  return new Promise(resolve => {
    renameResolve = resolve;
  });
}

// Disable save button when input is empty
renameInput.oninput = () => {
  confirmRenameBtn.disabled = !renameInput.value.trim();
};

function hideRenameModal(newName: string | null): void {
  renameModal.classList.add("hidden");
  if (renameResolve) {
    renameResolve(newName);
    renameResolve = null;
  }
}

confirmRenameBtn.onclick = () => {
  const name = renameInput.value.trim();
  hideRenameModal(name || null);
};
cancelRenameBtn.onclick = () => hideRenameModal(null);
renameModal.onclick = (e) => {
  if (e.target === renameModal) hideRenameModal(null);
};
renameInput.onkeydown = (e) => {
  if (e.key === "Enter") {
    const name = renameInput.value.trim();
    hideRenameModal(name || null);
  } else if (e.key === "Escape") {
    hideRenameModal(null);
  }
};

// Folder modal
const folderModal = document.getElementById("folderModal") as HTMLDivElement;
const folderList = document.getElementById("folderList") as HTMLDivElement;
const newFolderInput = document.getElementById("newFolderInput") as HTMLInputElement;
const createFolderBtn = document.getElementById("createFolderBtn") as HTMLButtonElement;
const cancelFolderBtn = document.getElementById("cancelFolder") as HTMLButtonElement;
const removeFolderBtn = document.getElementById("removeFolderBtn") as HTMLButtonElement;
let folderResolve: ((folder: string | null | undefined) => void) | null = null;
let selectedFolder: string | null = null;

function getExistingFolders(): string[] {
  const folders = new Set<string>();
  chatList.forEach(chat => {
    if (chat.folder) folders.add(chat.folder);
  });
  return Array.from(folders).sort();
}

function renderFolderList(currentFolder: string | null): void {
  const folders = getExistingFolders();
  if (folders.length === 0) {
    folderList.innerHTML = '<div class="folder-list-empty">No folders yet</div>';
    return;
  }
  folderList.innerHTML = folders.map(f => `
    <button type="button" class="folder-option ${f === selectedFolder ? 'selected' : ''}" data-folder="${htmlEscape(f)}">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
      ${htmlEscape(f)}
      ${f === currentFolder ? '<span class="folder-current">(current)</span>' : ''}
    </button>
  `).join('');

  // Bind click handlers
  folderList.querySelectorAll(".folder-option").forEach(btn => {
    btn.addEventListener("click", () => {
      selectedFolder = (btn as HTMLElement).dataset.folder || null;
      hideFolderModal(selectedFolder);
    });
  });
}

function showFolderModal(currentFolder: string | null): Promise<string | null | undefined> {
  selectedFolder = currentFolder;
  newFolderInput.value = '';
  renderFolderList(currentFolder);
  removeFolderBtn.style.display = currentFolder ? 'block' : 'none';
  folderModal.classList.remove("hidden");
  return new Promise(resolve => {
    folderResolve = resolve;
  });
}

function hideFolderModal(folder: string | null | undefined): void {
  folderModal.classList.add("hidden");
  if (folderResolve) {
    folderResolve(folder);
    folderResolve = null;
  }
}

createFolderBtn.onclick = () => {
  const name = newFolderInput.value.trim();
  if (!name) return;
  // Check for duplicate folder names (case-insensitive)
  const existing = getExistingFolders().map(f => f.toLowerCase());
  if (existing.includes(name.toLowerCase())) {
    newFolderInput.classList.add('error');
    setTimeout(() => newFolderInput.classList.remove('error'), 500);
    return;
  }
  hideFolderModal(name);
};
cancelFolderBtn.onclick = () => hideFolderModal(undefined);
removeFolderBtn.onclick = () => hideFolderModal(null);
folderModal.onclick = (e) => {
  if (e.target === folderModal) hideFolderModal(undefined);
};
newFolderInput.onkeydown = (e) => {
  if (e.key === "Enter") {
    createFolderBtn.click();
  } else if (e.key === "Escape") {
    hideFolderModal(undefined);
  }
};

// Tags modal
const tagsModal = document.getElementById("tagsModal") as HTMLDivElement;
const currentTagsEl = document.getElementById("currentTags") as HTMLDivElement;
const newTagInput = document.getElementById("newTagInput") as HTMLInputElement;
const addTagBtn = document.getElementById("addTagBtn") as HTMLButtonElement;
const suggestedTagsEl = document.getElementById("suggestedTags") as HTMLDivElement;
const cancelTagsBtn = document.getElementById("cancelTags") as HTMLButtonElement;
const saveTagsBtn = document.getElementById("saveTags") as HTMLButtonElement;
let tagsResolve: ((tags: string[] | undefined) => void) | null = null;
let editingTags: string[] = [];

function getAllTags(): string[] {
  const tags = new Set<string>();
  chatList.forEach(chat => {
    chat.tags.forEach(t => tags.add(t));
  });
  return Array.from(tags).sort();
}

function renderCurrentTags(): void {
  if (editingTags.length === 0) {
    currentTagsEl.innerHTML = '<span class="no-tags">No tags</span>';
    return;
  }
  currentTagsEl.innerHTML = editingTags.map(t => `
    <span class="tag-chip">
      ${htmlEscape(t)}
      <button type="button" class="tag-remove" data-tag="${htmlEscape(t)}">&times;</button>
    </span>
  `).join('');

  // Bind remove handlers
  currentTagsEl.querySelectorAll(".tag-remove").forEach(btn => {
    btn.addEventListener("click", () => {
      const tag = (btn as HTMLElement).dataset.tag;
      if (tag) {
        editingTags = editingTags.filter(t => t !== tag);
        renderCurrentTags();
        renderSuggestedTags();
      }
    });
  });
}

function renderSuggestedTags(): void {
  const allTags = getAllTags();
  const available = allTags.filter(t => !editingTags.includes(t));
  if (available.length === 0) {
    suggestedTagsEl.innerHTML = '';
    return;
  }
  suggestedTagsEl.innerHTML = `<span class="suggested-label">Suggestions:</span>` +
    available.slice(0, 8).map(t => `<button type="button" class="tag-suggestion" data-tag="${htmlEscape(t)}">${htmlEscape(t)}</button>`).join('');

  // Bind add handlers
  suggestedTagsEl.querySelectorAll(".tag-suggestion").forEach(btn => {
    btn.addEventListener("click", () => {
      const tag = (btn as HTMLElement).dataset.tag;
      if (tag && !editingTags.includes(tag)) {
        editingTags.push(tag);
        renderCurrentTags();
        renderSuggestedTags();
      }
    });
  });
}

function showTagsModal(currentTags: string[]): Promise<string[] | undefined> {
  editingTags = [...currentTags];
  newTagInput.value = '';
  renderCurrentTags();
  renderSuggestedTags();
  tagsModal.classList.remove("hidden");
  setTimeout(() => newTagInput.focus(), 50);
  return new Promise(resolve => {
    tagsResolve = resolve;
  });
}

function hideTagsModal(tags: string[] | undefined): void {
  tagsModal.classList.add("hidden");
  if (tagsResolve) {
    tagsResolve(tags);
    tagsResolve = null;
  }
}

function addTag(): void {
  const tag = newTagInput.value.trim().toLowerCase();
  if (!tag) return;
  // Check for duplicate (case-insensitive)
  if (editingTags.map(t => t.toLowerCase()).includes(tag)) {
    newTagInput.classList.add('error');
    setTimeout(() => newTagInput.classList.remove('error'), 500);
    return;
  }
  editingTags.push(tag);
  newTagInput.value = '';
  renderCurrentTags();
  renderSuggestedTags();
}

addTagBtn.onclick = addTag;
saveTagsBtn.onclick = () => hideTagsModal(editingTags);
cancelTagsBtn.onclick = () => hideTagsModal(undefined);
tagsModal.onclick = (e) => {
  if (e.target === tagsModal) hideTagsModal(undefined);
};
newTagInput.onkeydown = (e) => {
  if (e.key === "Enter") {
    addTag();
  } else if (e.key === "Escape") {
    hideTagsModal(undefined);
  }
};

// Search modal
const searchModal = document.getElementById("searchModal") as HTMLDivElement;
const searchInput = document.getElementById("searchInput") as HTMLInputElement;
const searchResults = document.getElementById("searchResults") as HTMLDivElement;
let selectedSearchIndex = -1;

function showSearchModal(): void {
  searchModal.classList.remove("hidden");
  searchInput.value = "";
  searchResults.innerHTML = '<div class="search-empty">Type to search through your chats</div>';
  selectedSearchIndex = -1;
  setTimeout(() => searchInput.focus(), 50);
}

function hideSearchModal(): void {
  searchModal.classList.add("hidden");
  searchInput.value = "";
}

// ⌘K search runs server-side for signed-in users so it covers ALL chats, not just the lazily
// loaded sidebar pages (T51); guests filter their in-memory list. A sequence guard drops stale
// responses when the user keeps typing.
let searchSeq = 0;
async function performSearch(query: string): Promise<void> {
  const trimmed = query.trim();
  if (!trimmed) {
    searchResults.innerHTML = '<div class="search-empty">Type to search through your chats</div>';
    selectedSearchIndex = -1;
    return;
  }

  const seq = ++searchSeq;
  const q = trimmed.toLowerCase();
  let results: ChatSummary[];
  if (authState.isAuthenticated) {
    try {
      const res = await authFetch(`/chats/search?q=${encodeURIComponent(trimmed)}`);
      results = (await res.json()).chats || [];
    } catch {
      results = [];
    }
  } else {
    results = chatList.filter(chat =>
      chat.title.toLowerCase().includes(q) ||
      chat.rag.toLowerCase().includes(q) ||
      (chat.tags && chat.tags.some(t => t.toLowerCase().includes(q))));
  }

  if (seq !== searchSeq) return; // a newer keystroke superseded this query

  if (results.length === 0) {
    searchResults.innerHTML = '<div class="search-no-results">No chats found</div>';
    selectedSearchIndex = -1;
    return;
  }

  selectedSearchIndex = 0;
  renderSearchResults(results, q);
}

function renderSearchResults(results: ChatSummary[], query: string): void {
  searchResults.innerHTML = results.map((chat, i) => {
    const highlightedTitle = highlightMatch(chat.title, query);
    const date = new Date(chat.updatedAt).toLocaleDateString();
    const selectedClass = i === selectedSearchIndex ? "selected" : "";
    return `
      <div class="search-result ${selectedClass}" data-id="${chat.id}" data-index="${i}">
        <div class="search-result-title">${highlightedTitle}</div>
        <div class="search-result-meta">
          <span class="search-result-rag">${htmlEscape(chat.rag)}</span>
          <span>${date}</span>
          ${chat.folder ? `<span>in ${htmlEscape(chat.folder)}</span>` : ""}
        </div>
      </div>
    `;
  }).join("");

  // Add click handlers
  searchResults.querySelectorAll(".search-result").forEach(el => {
    el.addEventListener("click", () => {
      const id = (el as HTMLElement).dataset.id;
      if (id) {
        hideSearchModal();
        loadChat(id);
      }
    });
  });
}

function navigateSearchResults(direction: "up" | "down"): void {
  const items = searchResults.querySelectorAll(".search-result");
  if (items.length === 0) return;

  items[selectedSearchIndex]?.classList.remove("selected");

  if (direction === "down") {
    selectedSearchIndex = (selectedSearchIndex + 1) % items.length;
  } else {
    selectedSearchIndex = selectedSearchIndex <= 0 ? items.length - 1 : selectedSearchIndex - 1;
  }

  items[selectedSearchIndex]?.classList.add("selected");
  items[selectedSearchIndex]?.scrollIntoView({ block: "nearest" });
}

function selectSearchResult(): void {
  const items = searchResults.querySelectorAll(".search-result");
  if (selectedSearchIndex >= 0 && selectedSearchIndex < items.length) {
    const id = (items[selectedSearchIndex] as HTMLElement).dataset.id;
    if (id) {
      hideSearchModal();
      loadChat(id);
    }
  }
}

let searchDebounce: number | undefined;
searchInput.addEventListener("input", () => {
  clearTimeout(searchDebounce);
  searchDebounce = window.setTimeout(() => performSearch(searchInput.value), 200);
});

searchInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    navigateSearchResults("down");
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    navigateSearchResults("up");
  } else if (e.key === "Enter") {
    e.preventDefault();
    selectSearchResult();
  } else if (e.key === "Escape") {
    hideSearchModal();
  }
});

searchModal.onclick = (e) => {
  if (e.target === searchModal) hideSearchModal();
};

// Auth modal
const authModal = document.getElementById("authModal") as HTMLDivElement;
const authModalTitle = document.getElementById("authModalTitle") as HTMLHeadingElement;
const authForm = document.getElementById("authForm") as HTMLFormElement;
const authNameInput = document.getElementById("authName") as HTMLInputElement;
const authUsernameInput = document.getElementById("authUsername") as HTMLInputElement;
const authEmailInput = document.getElementById("authEmail") as HTMLInputElement;
const authPasswordInput = document.getElementById("authPassword") as HTMLInputElement;
const authSubmitBtn = document.getElementById("authSubmit") as HTMLButtonElement;
const authToggleBtn = document.getElementById("authToggle") as HTMLButtonElement;
const authError = document.getElementById("authError") as HTMLDivElement;
const authGuestBtn = document.getElementById("authGuestBtn") as HTMLButtonElement;
const togglePasswordBtn = document.getElementById("togglePassword") as HTMLButtonElement;
const signupOnlyFields = document.querySelectorAll(".auth-signup-only");
let authMode: "login" | "signup" = "login";

// Password visibility toggle
togglePasswordBtn?.addEventListener("click", () => {
  const isPassword = authPasswordInput.type === "password";
  authPasswordInput.type = isPassword ? "text" : "password";
  togglePasswordBtn.querySelector(".eye-icon")?.classList.toggle("hidden", !isPassword);
  togglePasswordBtn.querySelector(".eye-off-icon")?.classList.toggle("hidden", isPassword);
});

function showAuthModal(): void {
  authMode = "login";
  updateAuthModalUI();
  authNameInput.value = "";
  authUsernameInput.value = "";
  authEmailInput.value = "";
  authPasswordInput.value = "";
  authPasswordInput.type = "password";
  togglePasswordBtn?.querySelector(".eye-icon")?.classList.remove("hidden");
  togglePasswordBtn?.querySelector(".eye-off-icon")?.classList.add("hidden");
  authError.textContent = "";
  authError.classList.add("hidden");
  authModal.classList.remove("hidden");
  setTimeout(() => authEmailInput.focus(), 50);
}

function hideAuthModal(): void {
  authModal.classList.add("hidden");
}

function updateAuthModalUI(): void {
  const isSignup = authMode === "signup";

  // Show/hide signup-only fields
  signupOnlyFields.forEach(field => {
    field.classList.toggle("visible", isSignup);
    field.classList.toggle("hidden", !isSignup);
  });

  // Update required attributes
  authNameInput.required = isSignup;
  authUsernameInput.required = isSignup;

  if (isSignup) {
    authModalTitle.textContent = "Sign Up";
    authSubmitBtn.textContent = "Create Account";
    authToggleBtn.innerHTML = "Already have an account? <span>Login</span>";
  } else {
    authModalTitle.textContent = "Login";
    authSubmitBtn.textContent = "Login";
    authToggleBtn.innerHTML = "Don't have an account? <span>Sign up</span>";
  }
}

authToggleBtn.onclick = () => {
  authMode = authMode === "login" ? "signup" : "login";
  updateAuthModalUI();
  authError.classList.add("hidden");
};

authGuestBtn.onclick = () => {
  hideAuthModal();
};

authForm.onsubmit = async (e) => {
  e.preventDefault();
  const email = authEmailInput.value.trim();
  const password = authPasswordInput.value;
  const name = authNameInput.value.trim();
  const username = authUsernameInput.value.trim();

  if (!email || !password) {
    authError.textContent = "Please fill in all fields";
    authError.classList.remove("hidden");
    return;
  }

  if (authMode === "signup" && (!name || !username)) {
    authError.textContent = "Please fill in all fields";
    authError.classList.remove("hidden");
    return;
  }

  if (authMode === "signup" && password.length < 8) {
    authError.textContent = "Password must be at least 8 characters";
    authError.classList.remove("hidden");
    return;
  }

  authSubmitBtn.disabled = true;
  authSubmitBtn.textContent = authMode === "login" ? "Logging in..." : "Creating account...";

  const result = authMode === "login"
    ? await login(email, password)
    : await signup(email, password, name, username);

  authSubmitBtn.disabled = false;
  updateAuthModalUI();

  if (result.success && !result.error) {
    hideAuthModal();
    // Offer to keep guest chats instead of silently dropping them on sign-in (T21). We're
    // already authenticated here (login()/signup() set the session cookie), so the POSTs save
    // to the new account.
    const guestChats = anonymousChats.filter(c => c.messages.length > 0);
    if (guestChats.length > 0) {
      const plural = guestChats.length > 1;
      const keep = await confirmDialog({
        title: "Save your guest chats?",
        message: `You have ${guestChats.length} chat${plural ? "s" : ""} from guest mode. Save ${plural ? "them" : "it"} to your account? Otherwise ${plural ? "they" : "it"} will be discarded.`,
        okLabel: "Save to account",
        cancelLabel: "Discard",
      });
      if (keep) await migrateGuestChats();
    }
    // Clear guest mode data and start fresh
    anonymousChats = [];
    startNewChat();
    // Update UI after modal is closed
    updateAuthUI();
    await loadChatList();
  } else {
    authError.textContent = result.error || "An error occurred";
    authError.classList.remove("hidden");
  }
};

authModal.onclick = (e) => {
  if (e.target === authModal) hideAuthModal();
};

// Auth modal close button
document.getElementById("closeAuthModal")?.addEventListener("click", hideAuthModal);

// Profile dropdown
const profileBtn = document.getElementById("profileBtn");
const profileMenu = document.getElementById("profileMenu");
const editProfileBtn = document.getElementById("editProfileBtn");
const logoutBtn = document.getElementById("logoutBtn");

profileBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  profileMenu?.classList.toggle("hidden");
});

// Close profile menu when clicking outside
document.addEventListener("click", () => {
  profileMenu?.classList.add("hidden");
});

editProfileBtn?.addEventListener("click", () => {
  profileMenu?.classList.add("hidden");
  showProfileModal();
});

logoutBtn?.addEventListener("click", () => {
  profileMenu?.classList.add("hidden");
  logout();
});

// ============ ADMIN PANEL (RAG source management) ============
let initialRouteDone = false;
function showAdminView(push = true): void {
  if (!authState.user?.isAdmin) return;
  document.querySelector(".container")?.classList.add("hidden");
  document.getElementById("playground")?.classList.add("hidden");
  document.getElementById("adminView")?.classList.remove("hidden");
  if (push && location.pathname !== "/admin") history.pushState({}, "", "/admin");
  setDocTitle("Manage Sources");
  loadAdminSources();
}
function showChatView(push = true): void {
  stopAdminPoll();
  document.getElementById("adminView")?.classList.add("hidden");
  document.querySelector(".container")?.classList.remove("hidden");
  if (push && location.pathname !== "/") history.pushState({}, "", "/");
}
// Show the view matching the current URL (no history push) — for direct loads / refresh / back.
// `/` → new chat, `/admin` → admin panel, `/{chatId}` → that chat (falls back to a new chat at
// `/` if the id doesn't resolve, e.g. a stale link or another user's chat).
async function syncRoute(): Promise<void> {
  const path = location.pathname;
  if (path === "/admin" && authState.user?.isAdmin) { showAdminView(false); return; }

  showChatView(false);
  const chatId = path.slice(1);
  if (chatId && chatId !== "admin") {
    const ok = await loadChat(chatId, false);
    if (!ok) { history.replaceState({}, "", "/"); startNewChat(false); }
  } else {
    startNewChat(false);
  }
}
window.addEventListener("popstate", () => { syncRoute(); });

// Light/dark theme toggle (T20). The initial theme is applied by an inline <head> script
// (no-FOUC); this just flips + persists it. Dark is the default (no attribute).
document.getElementById("themeToggle")?.addEventListener("click", () => {
  const isLight = document.documentElement.getAttribute("data-theme") === "light";
  const next = isLight ? "dark" : "light";
  if (next === "light") document.documentElement.setAttribute("data-theme", "light");
  else document.documentElement.removeAttribute("data-theme");
  try { localStorage.setItem("theme", next); } catch { /* ignore */ }
});

// Warn a guest with unsaved in-memory chats before they refresh/close the tab and lose them
// (T21). Only fires in guest mode with real content — authenticated chats are persisted, so
// they're never at risk. Shows the browser's generic unsaved-changes prompt.
window.addEventListener("beforeunload", (e) => {
  if (!authState.isAuthenticated && anonymousChats.some(c => c.messages.length > 0)) {
    e.preventDefault();
    e.returnValue = "";
  }
});

const ADMIN_STATUS: Record<string, string> = { empty: "empty", ingesting: "ingesting", ready: "ready", error: "error" };

let adminPollTimer: ReturnType<typeof setTimeout> | null = null;
function stopAdminPoll(): void { if (adminPollTimer) { clearTimeout(adminPollTimer); adminPollTimer = null; } }
function scheduleAdminPoll(): void { if (!adminPollTimer) adminPollTimer = setTimeout(pollAdminSources, 1500); }

async function loadAdminSources(): Promise<void> {
  const list = document.getElementById("adminSourceList");
  if (!list) return;
  if (!list.querySelector(".admin-source-card")) list.textContent = "Loading…";
  try {
    const res = await authFetch("/admin/sources");
    if (res.status === 403) { list.textContent = "Admin access required."; stopAdminPoll(); return; }
    const sources = await res.json();
    renderAdminSources(sources);
    if (Array.isArray(sources) && sources.some((s: any) => s.status === "ingesting")) scheduleAdminPoll();
    else stopAdminPoll();
  } catch {
    if (!list.querySelector(".admin-source-card")) list.textContent = "Failed to load sources.";
  }
}

// Lightweight poll: update cards in place so open Configure editors / unsaved input survive.
async function pollAdminSources(): Promise<void> {
  adminPollTimer = null;
  if (document.getElementById("adminView")?.classList.contains("hidden")) return;
  let sources: any[];
  try {
    const res = await authFetch("/admin/sources");
    if (!res.ok) return;
    sources = await res.json();
  } catch { return; }
  const list = document.getElementById("adminSourceList");
  if (!list) return;
  if (list.querySelectorAll(".admin-source-card").length !== sources.length) {
    renderAdminSources(sources);            // set changed → full render
  } else {
    for (const s of sources) applySourceUpdate(s);
  }
  if (sources.some((s) => s.status === "ingesting")) scheduleAdminPoll();
}

function setCardProgress(card: HTMLElement, status: string, progress: any): void {
  const el = card.querySelector(".admin-card-progress") as HTMLElement | null;
  if (!el) return;
  if (status !== "ingesting") { el.classList.add("hidden"); return; }
  el.classList.remove("hidden");
  const text = el.querySelector(".admin-card-progress-text") as HTMLElement | null;
  const fill = el.querySelector(".admin-card-bar > div") as HTMLElement | null;
  const p = progress || {};
  if (text) text.textContent = `${p.stage || "…"}${p.message ? " · " + p.message : ""}`;
  if (fill) fill.style.width = p.pct != null ? `${Math.round(p.pct * 100)}%` : "0%";
}

// Update one card in place (badge / chunk count / progress / refresh-disabled) — no re-create.
function applySourceUpdate(s: any): void {
  const card = document.getElementById("adminSourceList")
    ?.querySelector(`.admin-source-card[data-source="${s.name}"]`) as HTMLElement | null;
  if (!card) return;
  const status = String(s.status || "ready");
  const badge = card.querySelector(".admin-badge") as HTMLElement | null;
  if (badge) { badge.className = `admin-badge status-${status}`; badge.textContent = ADMIN_STATUS[status] || status; }
  const meta = card.querySelector(".admin-source-meta") as HTMLElement | null;
  if (meta) meta.textContent = `${s.name} · ${s.chunkCount ?? 0} chunks`;
  const refreshBtn = card.querySelector(".admin-refresh-btn") as HTMLButtonElement | null;
  if (refreshBtn) refreshBtn.disabled = status === "ingesting";
  setCardProgress(card, status, s.progress);
}

function renderAdminSources(sources: any[]): void {
  const list = document.getElementById("adminSourceList");
  if (!list) return;
  // Preserve which Configure editors are open across re-renders.
  const open = new Set(Array.from(list.querySelectorAll<HTMLDetailsElement>(".admin-config[open]")).map((d) => d.dataset.source || ""));
  list.innerHTML = "";
  if (!Array.isArray(sources) || sources.length === 0) {
    const empty = document.createElement("div");
    empty.className = "admin-empty";
    empty.textContent = "No sources yet — add one on the right.";
    list.appendChild(empty);
    return;
  }
  for (const s of sources) {
    const status = String(s.status || "ready");
    const card = document.createElement("div");
    card.className = "admin-source-card";
    card.dataset.source = s.name;

    const top = document.createElement("div");
    top.className = "admin-source-top";
    const name = document.createElement("span");
    name.className = "admin-source-name";
    name.textContent = s.label || s.name;            // textContent → no injection (T42)
    const badge = document.createElement("span");
    badge.className = `admin-badge status-${status}`;
    badge.textContent = ADMIN_STATUS[status] || status;
    top.append(name, badge);

    const meta = document.createElement("div");
    meta.className = "admin-source-meta";
    meta.textContent = `${s.name} · ${s.chunkCount ?? 0} chunks`;

    // Inline progress (shown while ingesting; updated by polling).
    const prog = document.createElement("div");
    prog.className = "admin-card-progress hidden";
    const ptext = document.createElement("div"); ptext.className = "admin-card-progress-text";
    const pbar = document.createElement("div"); pbar.className = "admin-card-bar";
    pbar.appendChild(document.createElement("div"));
    prog.append(ptext, pbar);

    const actions = document.createElement("div");
    actions.className = "admin-source-actions";
    const refreshBtn = document.createElement("button");
    refreshBtn.className = "modal-btn secondary small admin-refresh-btn";
    refreshBtn.textContent = "Refresh";
    refreshBtn.disabled = status === "ingesting";
    refreshBtn.onclick = () => refreshSource(s.name);
    const removeBtn = document.createElement("button");
    removeBtn.className = "modal-btn danger small";
    removeBtn.textContent = "Remove";
    removeBtn.onclick = () => removeSource(s.name);
    actions.append(refreshBtn, removeBtn);

    const editor = buildConfigEditor(s);
    editor.dataset.source = s.name;
    if (open.has(s.name)) editor.open = true;

    card.append(top, meta, prog, actions, editor);
    setCardProgress(card, status, s.progress);
    list.appendChild(card);
  }
}

async function refreshSource(name: string): Promise<void> {
  if (!(await confirmDialog({
    title: "Refresh source",
    message: `Re-scrape and rebuild "${name}" from scratch? This re-embeds every page (uses OpenAI) and runs in the background.`,
    okLabel: "Refresh",
  }))) return;
  const res = await authFetch(`/admin/sources/${encodeURIComponent(name)}/refresh`, { method: "POST" });
  if (!res.ok) { let m = "Refresh failed"; try { m = (await res.json()).error || m; } catch {} alert(m); return; }
  await loadAdminSources(); // now 'ingesting' → starts polling
}

async function removeSource(name: string): Promise<void> {
  if (!(await confirmDialog({
    title: "Remove source",
    message: `Remove "${name}" and all of its pages + chunks? This can't be undone.`,
    okLabel: "Remove",
    danger: true,
  }))) return;
  await authFetch(`/admin/sources/${encodeURIComponent(name)}`, { method: "DELETE" });
  await loadAdminSources();
  loadRags();
}

document.getElementById("adminBtn")?.addEventListener("click", () => {
  profileMenu?.classList.add("hidden");
  showAdminView();
});
document.getElementById("adminBack")?.addEventListener("click", () => showChatView());
document.getElementById("adminRefreshList")?.addEventListener("click", loadAdminSources);

document.getElementById("addSourceForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("addSourceError") as HTMLElement;
  errEl.classList.add("hidden");

  const name = (document.getElementById("srcName") as HTMLInputElement).value.trim();
  const urls = (document.getElementById("srcUrls") as HTMLTextAreaElement).value
    .split("\n").map((u) => u.trim()).filter(Boolean);
  const label = (document.getElementById("srcLabel") as HTMLInputElement).value.trim();
  if (!name || urls.length === 0) {
    errEl.textContent = "A name and at least one URL are required.";
    errEl.classList.remove("hidden");
    return;
  }

  const submitBtn = document.getElementById("addSourceSubmit") as HTMLButtonElement;
  submitBtn.disabled = true;
  try {
    const res = await authFetch("/admin/sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, label: label || undefined, urls }),
    });
    if (!res.ok) {
      let msg = "Failed to start ingest";
      try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
      errEl.textContent = msg; errEl.classList.remove("hidden");
      return;
    }
    (document.getElementById("addSourceForm") as HTMLFormElement).reset();
    await loadAdminSources(); // new source shows 'ingesting' → starts polling
    loadRags();
  } catch (err) {
    errEl.textContent = (err as Error).message;
    errEl.classList.remove("hidden");
  } finally {
    submitBtn.disabled = false;
  }
});

// Promise-based confirm modal (resolves true on OK, false on Cancel). Reused by the admin
// refresh/delete actions and the guest-chat-save prompt (T21).
function confirmDialog(opts: { title: string; message: string; okLabel?: string; cancelLabel?: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = document.getElementById("adminConfirmModal")!;
    (document.getElementById("adminConfirmTitle") as HTMLElement).textContent = opts.title;
    (document.getElementById("adminConfirmMessage") as HTMLElement).textContent = opts.message;
    const ok = document.getElementById("adminConfirmOk") as HTMLButtonElement;
    const cancel = document.getElementById("adminConfirmCancel") as HTMLButtonElement;
    ok.textContent = opts.okLabel || "Confirm";
    cancel.textContent = opts.cancelLabel || "Cancel";
    ok.className = `modal-btn ${opts.danger ? "danger" : "primary"}`;
    modal.classList.remove("hidden");
    const done = (val: boolean) => { modal.classList.add("hidden"); ok.onclick = null; cancel.onclick = null; resolve(val); };
    ok.onclick = () => done(true);
    cancel.onclick = () => done(false);
  });
}

// Per-source "Configure" editor (playground head + suggestions, with grounded auto-generate).
function buildConfigEditor(s: any): HTMLDetailsElement {
  const cfg = s.config || {};
  const details = document.createElement("details");
  details.className = "admin-config";
  const summary = document.createElement("summary");
  summary.textContent = "Configure";
  details.appendChild(summary);

  const body = document.createElement("div");
  body.className = "admin-config-body";

  // Playground <head>
  const headLabel = document.createElement("label");
  headLabel.className = "admin-cfg-label";
  headLabel.appendChild(document.createTextNode("Playground <head> HTML"));
  const headTa = document.createElement("textarea");
  headTa.className = "modal-input";
  headTa.rows = 2;
  headTa.placeholder = '<script src="https://cdn..."></script>';
  headTa.value = cfg.playground?.head || "";
  headLabel.appendChild(headTa);

  // Suggestion chips + auto-generate (grounded in this source's chunks)
  const sugField = document.createElement("div");
  sugField.className = "admin-field";
  const sugHead = document.createElement("div");
  sugHead.className = "admin-sug-head";
  const sugTitle = document.createElement("span");
  sugTitle.textContent = "Suggestion chips (Label | prompt)";
  const genBtn = document.createElement("button");
  genBtn.type = "button";
  genBtn.className = "admin-gen-btn";
  genBtn.textContent = "✨ Auto-generate";
  sugHead.append(sugTitle, genBtn);
  const sugTa = document.createElement("textarea");
  sugTa.className = "modal-input";
  sugTa.rows = 3;
  sugTa.value = (cfg.suggestions || []).map((x: any) => `${x.label} | ${x.prompt}`).join("\n");
  sugField.append(sugHead, sugTa);

  const err = document.createElement("div");
  err.className = "auth-error hidden";
  const showErr = (m: string) => { err.textContent = m; err.classList.remove("hidden"); };

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "modal-btn primary small";
  saveBtn.textContent = "Save config";

  genBtn.onclick = async () => {
    err.classList.add("hidden");
    const prev = genBtn.textContent; genBtn.disabled = true; genBtn.textContent = "Generating…";
    try {
      const res = await authFetch("/admin/suggest", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: s.name, label: s.label || undefined }),
      });
      const d = await res.json();
      if (!res.ok) { showErr(d.error || "Generation failed"); return; }
      const sugs: any[] = Array.isArray(d.suggestions) ? d.suggestions : [];
      if (sugs.length === 0) { showErr("No suggestions generated."); return; }
      sugTa.value = sugs.map((x) => `${x.label} | ${x.prompt}`).join("\n");
    } catch (e) { showErr((e as Error).message); }
    finally { genBtn.disabled = false; genBtn.textContent = prev; }
  };

  saveBtn.onclick = async () => {
    err.classList.add("hidden");
    const head = headTa.value.trim();
    const suggestions = parseSuggestions(sugTa.value);
    const config: any = {};
    if (head) config.playground = { enabled: true, head };
    if (suggestions.length) config.suggestions = suggestions;
    const prev = saveBtn.textContent; saveBtn.disabled = true; saveBtn.textContent = "Saving…";
    try {
      const res = await authFetch(`/admin/sources/${encodeURIComponent(s.name)}`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config }),
      });
      const d = await res.json();
      if (!res.ok) { showErr(d.error || "Save failed"); saveBtn.disabled = false; saveBtn.textContent = prev; return; }
      saveBtn.textContent = "Saved ✓";
      loadRags(); // chat dropdown picks up the new playground/suggestions
      setTimeout(() => { saveBtn.textContent = prev; saveBtn.disabled = false; }, 1200);
    } catch (e) { showErr((e as Error).message); saveBtn.disabled = false; saveBtn.textContent = prev; }
  };

  body.append(headLabel, sugField, err, saveBtn);
  details.appendChild(body);
  return details;
}

// Profile modal
const profileModal = document.getElementById("profileModal") as HTMLDivElement;
const profileForm = document.getElementById("profileForm") as HTMLFormElement;
const profileNameInput = document.getElementById("profileName") as HTMLInputElement;
const profileUsernameInput = document.getElementById("profileUsername") as HTMLInputElement;
const profileEmailInput = document.getElementById("profileEmail") as HTMLInputElement;
const profileError = document.getElementById("profileError") as HTMLDivElement;
const profileSuccess = document.getElementById("profileSuccess") as HTMLDivElement;
const profileSubmitBtn = document.getElementById("profileSubmit") as HTMLButtonElement;

function showProfileModal(): void {
  if (!authState.user) return;

  profileNameInput.value = authState.user.name || "";
  profileUsernameInput.value = authState.user.username || "";
  profileEmailInput.value = authState.user.email;
  profileError.classList.add("hidden");
  profileSuccess.classList.add("hidden");
  profileModal.classList.remove("hidden");
  setTimeout(() => profileNameInput.focus(), 50);
}

function hideProfileModal(): void {
  profileModal.classList.add("hidden");
}

profileForm.onsubmit = async (e) => {
  e.preventDefault();

  const name = profileNameInput.value.trim();
  const username = profileUsernameInput.value.trim();

  if (!name || !username) {
    profileError.textContent = "Please fill in all fields";
    profileError.classList.remove("hidden");
    profileSuccess.classList.add("hidden");
    return;
  }

  profileSubmitBtn.disabled = true;
  profileSubmitBtn.textContent = "Saving...";

  const result = await updateProfile(name, username);

  profileSubmitBtn.disabled = false;
  profileSubmitBtn.textContent = "Save Changes";

  if (result.success) {
    profileSuccess.textContent = "Profile updated successfully";
    profileSuccess.classList.remove("hidden");
    profileError.classList.add("hidden");
    updateAuthUI();
  } else {
    profileError.textContent = result.error || "Failed to update profile";
    profileError.classList.remove("hidden");
    profileSuccess.classList.add("hidden");
  }
};

profileModal.onclick = (e) => {
  if (e.target === profileModal) hideProfileModal();
};

document.getElementById("closeProfileModal")?.addEventListener("click", hideProfileModal);

async function updateProfile(name: string, username: string): Promise<{ success: boolean; error?: string }> {
  try {
    const res = await authFetch("/auth/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, username })
    });

    const data = await res.json();

    if (!res.ok) {
      return { success: false, error: data.error || "Failed to update profile" };
    }

    // Update local auth state
    if (authState.user) {
      authState.user.name = name;
      authState.user.username = username;
    }

    return { success: true };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

// Initial login button listener (for the button in HTML before updateAuthUI runs)
document.getElementById("loginBtn")?.addEventListener("click", showAuthModal);

// Context menu for chat items
const contextMenu = document.getElementById("chatContextMenu") as HTMLDivElement;
const archiveLabel = contextMenu.querySelector(".archive-label") as HTMLSpanElement;
const pinLabel = contextMenu.querySelector(".pin-label") as HTMLSpanElement;
const folderActionLabel = contextMenu.querySelector(".folder-action-label") as HTMLSpanElement;
const removeFolderAction = document.getElementById("removeFolderAction") as HTMLButtonElement;
let contextMenuChatId: string | null = null;

function showContextMenu(e: MouseEvent, chatItem: HTMLElement): void {
  // Close folder context menu if open
  hideFolderContextMenu();

  const chatId = chatItem.dataset.id;
  const isArchived = chatItem.dataset.archived === "true";
  const isPinned = chatItem.dataset.pinned === "true";
  const folderValue = chatItem.dataset.folder || "";
  const hasFolder = folderValue.length > 0;
  if (!chatId) return;

  contextMenuChatId = chatId;
  archiveLabel.textContent = isArchived ? "Unarchive" : "Archive";
  pinLabel.textContent = isPinned ? "Unpin" : "Pin";

  // Update folder action based on whether chat is in a folder
  if (hasFolder) {
    folderActionLabel.textContent = "Move to folder";
    removeFolderAction.classList.remove("hidden");
  } else {
    folderActionLabel.textContent = "Add to folder";
    removeFolderAction.classList.add("hidden");
  }

  // Position the menu
  contextMenu.style.left = `${e.clientX}px`;
  contextMenu.style.top = `${e.clientY}px`;
  contextMenu.classList.remove("hidden");

  // Adjust if menu would go off screen
  const rect = contextMenu.getBoundingClientRect();
  if (rect.right > window.innerWidth) {
    contextMenu.style.left = `${window.innerWidth - rect.width - 10}px`;
  }
  if (rect.bottom > window.innerHeight) {
    contextMenu.style.top = `${window.innerHeight - rect.height - 10}px`;
  }
}

function hideContextMenu(): void {
  contextMenu.classList.add("hidden");
  contextMenuChatId = null;
}

// Hide context menu on click outside
document.addEventListener("click", hideContextMenu);
document.addEventListener("contextmenu", (e) => {
  if (!(e.target as HTMLElement).closest(".chat-item")) {
    hideContextMenu();
  }
});

// Context menu actions
contextMenu.querySelectorAll("button").forEach(btn => {
  btn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const action = (btn as HTMLElement).dataset.action;
    const chatId = contextMenuChatId; // Store before any async operations
    if (!chatId || !action) return;

    hideContextMenu();

    if (action === "rename") {
      const chat = chatList.find(c => c.id === chatId);
      if (chat) {
        const newName = await showRenameModal(chat.title);
        if (newName) {
          await authFetch("/chats", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: chatId, title: newName })
          });
          if (chatId === currentChatId) setDocTitle(newName);
          await loadChatList();
        }
      }
    } else if (action === "duplicate") {
      await authFetch(`/chats/${chatId}/duplicate`, { method: "POST" });
      await loadChatList();
    } else if (action === "pin") {
      const chat = chatList.find(c => c.id === chatId);
      if (chat) {
        const newPinned = !chat.pinned;
        await authFetch("/chats", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: chatId,
            pinned: newPinned,
            pinnedAt: newPinned ? new Date().toISOString() : null
          })
        });
        await loadChatList();
      }
    } else if (action === "folder") {
      const chat = chatList.find(c => c.id === chatId);
      if (chat) {
        const newFolder = await showFolderModal(chat.folder);
        if (newFolder !== undefined) {
          await authFetch("/chats", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: chatId, folder: newFolder })
          });
          await loadChatList();
        }
      }
    } else if (action === "removeFolder") {
      await authFetch("/chats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: chatId, folder: null })
      });
      await loadChatList();
    } else if (action === "tags") {
      const chat = chatList.find(c => c.id === chatId);
      if (chat) {
        const newTags = await showTagsModal(chat.tags);
        if (newTags !== undefined) {
          await authFetch("/chats", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: chatId, tags: newTags })
          });
          await loadChatList();
        }
      }
    } else if (action === "archive") {
      const chat = chatList.find(c => c.id === chatId);
      if (chat) {
        await authFetch("/chats", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: chatId, archived: !chat.archived })
        });
        // Clear screen if archiving current chat (it will disappear from view)
        if (currentChatId === chatId && !showArchived) {
          startNewChat();
        }
        await loadChatList();
      }
    } else if (action === "delete") {
      const confirmed = await showDeleteModal();
      if (confirmed) {
        await authFetch(`/chats/${chatId}`, { method: "DELETE" });
        if (currentChatId === chatId) {
          startNewChat();
        }
        await loadChatList();
      }
    }
  });
});

// Folder context menu
const folderContextMenu = document.getElementById("folderContextMenu") as HTMLDivElement;
let folderContextMenuName: string | null = null;

function showFolderContextMenu(e: MouseEvent, folderName: string): void {
  // Close chat context menu if open
  hideContextMenu();

  folderContextMenuName = folderName;

  // Position the menu
  folderContextMenu.style.left = `${e.clientX}px`;
  folderContextMenu.style.top = `${e.clientY}px`;
  folderContextMenu.classList.remove("hidden");

  // Adjust if menu would go off screen
  const rect = folderContextMenu.getBoundingClientRect();
  if (rect.right > window.innerWidth) {
    folderContextMenu.style.left = `${window.innerWidth - rect.width - 10}px`;
  }
  if (rect.bottom > window.innerHeight) {
    folderContextMenu.style.top = `${window.innerHeight - rect.height - 10}px`;
  }
}

function hideFolderContextMenu(): void {
  folderContextMenu.classList.add("hidden");
  folderContextMenuName = null;
}

// Hide folder context menu on click outside
document.addEventListener("click", hideFolderContextMenu);

// Folder rename modal
const renameFolderModal = document.getElementById("renameFolderModal") as HTMLDivElement;
const renameFolderInput = document.getElementById("renameFolderInput") as HTMLInputElement;
const confirmRenameFolderBtn = document.getElementById("confirmRenameFolder") as HTMLButtonElement;
const cancelRenameFolderBtn = document.getElementById("cancelRenameFolder") as HTMLButtonElement;
let renameFolderResolve: ((name: string | null) => void) | null = null;

function showRenameFolderModal(currentName: string): Promise<string | null> {
  renameFolderInput.value = currentName;
  renameFolderModal.classList.remove("hidden");
  setTimeout(() => {
    renameFolderInput.focus();
    renameFolderInput.select();
  }, 50);
  return new Promise(resolve => {
    renameFolderResolve = resolve;
  });
}

function hideRenameFolderModal(name: string | null): void {
  renameFolderModal.classList.add("hidden");
  if (renameFolderResolve) {
    renameFolderResolve(name);
    renameFolderResolve = null;
  }
}

confirmRenameFolderBtn.onclick = () => {
  const name = renameFolderInput.value.trim();
  if (!name) return;
  // Check for duplicate (case-insensitive)
  const existing = getExistingFolders().filter(f => f !== folderContextMenuName).map(f => f.toLowerCase());
  if (existing.includes(name.toLowerCase())) {
    renameFolderInput.classList.add('error');
    setTimeout(() => renameFolderInput.classList.remove('error'), 500);
    return;
  }
  hideRenameFolderModal(name);
};
cancelRenameFolderBtn.onclick = () => hideRenameFolderModal(null);
renameFolderModal.onclick = (e) => {
  if (e.target === renameFolderModal) hideRenameFolderModal(null);
};
renameFolderInput.onkeydown = (e) => {
  if (e.key === "Enter") {
    confirmRenameFolderBtn.click();
  } else if (e.key === "Escape") {
    hideRenameFolderModal(null);
  }
};

// Folder delete modal
const deleteFolderModal = document.getElementById("deleteFolderModal") as HTMLDivElement;
const deleteFolderName = document.getElementById("deleteFolderName") as HTMLSpanElement;
const deleteChatsCheckbox = document.getElementById("deleteChatsCheckbox") as HTMLInputElement;
const deleteFolderNote = document.getElementById("deleteFolderNote") as HTMLParagraphElement;
const confirmDeleteFolderBtn = document.getElementById("confirmDeleteFolder") as HTMLButtonElement;
const cancelDeleteFolderBtn = document.getElementById("cancelDeleteFolder") as HTMLButtonElement;
let deleteFolderResolve: ((result: { confirmed: boolean; deleteChats: boolean } | null) => void) | null = null;

function showDeleteFolderModal(folderName: string): Promise<{ confirmed: boolean; deleteChats: boolean } | null> {
  deleteFolderName.textContent = folderName;
  deleteChatsCheckbox.checked = false;
  updateDeleteFolderNote();
  deleteFolderModal.classList.remove("hidden");
  return new Promise(resolve => {
    deleteFolderResolve = resolve;
  });
}

function updateDeleteFolderNote(): void {
  if (deleteChatsCheckbox.checked) {
    deleteFolderNote.textContent = "Warning: All chats in this folder will be permanently deleted.";
    deleteFolderNote.style.color = "#ef4444";
  } else {
    deleteFolderNote.textContent = "Chats will be moved out of the folder but kept.";
    deleteFolderNote.style.color = "#666";
  }
}

deleteChatsCheckbox.onchange = updateDeleteFolderNote;

function hideDeleteFolderModal(result: { confirmed: boolean; deleteChats: boolean } | null): void {
  deleteFolderModal.classList.add("hidden");
  if (deleteFolderResolve) {
    deleteFolderResolve(result);
    deleteFolderResolve = null;
  }
}

confirmDeleteFolderBtn.onclick = () => {
  hideDeleteFolderModal({ confirmed: true, deleteChats: deleteChatsCheckbox.checked });
};
cancelDeleteFolderBtn.onclick = () => hideDeleteFolderModal(null);
deleteFolderModal.onclick = (e) => {
  if (e.target === deleteFolderModal) hideDeleteFolderModal(null);
};

// Folder context menu actions
folderContextMenu.querySelectorAll("button").forEach(btn => {
  btn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const action = (btn as HTMLElement).dataset.action;
    const folderName = folderContextMenuName;
    if (!folderName || !action) return;

    hideFolderContextMenu();

    if (action === "renameFolder") {
      const newName = await showRenameFolderModal(folderName);
      if (newName && newName !== folderName) {
        // Update all chats in this folder to the new folder name
        const chatsInFolder = chatList.filter(c => c.folder === folderName);
        for (const chat of chatsInFolder) {
          await authFetch("/chats", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: chat.id, folder: newName })
          });
        }
        await loadChatList();
      }
    } else if (action === "deleteFolder") {
      const result = await showDeleteFolderModal(folderName);
      if (result?.confirmed) {
        const chatsInFolder = chatList.filter(c => c.folder === folderName);
        if (result.deleteChats) {
          // Delete all chats in the folder
          for (const chat of chatsInFolder) {
            await authFetch(`/chats/${chat.id}`, { method: "DELETE" });
            if (currentChatId === chat.id) {
              startNewChat();
            }
          }
        } else {
          // Just remove folder from chats (keep the chats)
          for (const chat of chatsInFolder) {
            await authFetch("/chats", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ id: chat.id, folder: null })
            });
          }
        }
        await loadChatList();
      }
    }
  });
});

// Chat filter dropdown
const chatFilterBtn = document.getElementById("chatFilterBtn") as HTMLButtonElement;
const chatFilterMenu = document.getElementById("chatFilterMenu") as HTMLDivElement;
const chatFilterLabel = document.getElementById("chatFilterLabel") as HTMLSpanElement;
const chatFilterDropdown = chatFilterBtn.parentElement as HTMLDivElement;

chatFilterBtn.onclick = (e) => {
  e.stopPropagation();
  chatFilterMenu.classList.toggle("hidden");
  chatFilterDropdown.classList.toggle("open");
};

// Close dropdown when clicking outside
document.addEventListener("click", () => {
  chatFilterMenu.classList.add("hidden");
  chatFilterDropdown.classList.remove("open");
});

// Filter options
chatFilterMenu.querySelectorAll("button").forEach(btn => {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const filter = (btn as HTMLElement).dataset.filter;
    showArchived = filter === "archived";

    // Update active state
    chatFilterMenu.querySelectorAll("button").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");

    // Update label
    chatFilterLabel.textContent = showArchived ? "Archived" : "Chats";

    // Close dropdown and reload the list for the selected view (T51: each view paginates).
    chatFilterMenu.classList.add("hidden");
    chatFilterDropdown.classList.remove("open");
    loadChatList();
  });
});

// Handle auth redirect (email confirmation, OAuth, etc.)
// Hide the page loader
function hidePageLoader(): void {
  const pageLoader = document.getElementById("pageLoader");
  if (pageLoader) {
    pageLoader.classList.add("hidden");
  }
}

// Fetch available RAGs and populate dropdown
async function loadRags() {
  try {
    const res = await fetch("/rags");
    ragConfigs = await res.json() as RagConfig[];

    ragEl.innerHTML = ragConfigs.map(({ name, label }) =>
      `<option value="${htmlEscape(name)}">${htmlEscape(label)}</option>`
    ).join("");

    // Update UI after RAGs are loaded
    updateSuggestions();
    updatePlaygroundVisibility();

    // Resolve the session from the httpOnly cookie (T5).
    await checkAuthStatus();
    updateSuggestions(); // the first-run message depends on whether you're an admin

    // Load chat list
    await loadChatList();

    // Route to the current URL (/admin, /{chatId}, or /) before revealing the app — once, on boot.
    if (!initialRouteDone) { initialRouteDone = true; await syncRoute(); }

    // Hide the page loader now that auth is determined
    hidePageLoader();
  } catch (err) {
    console.error("Failed to load RAGs:", err);
    // Still hide the loader even on error
    hidePageLoader();
  }
}

// Load RAGs on page load
loadRags();

// Global keyboard shortcuts
document.addEventListener("keydown", (e) => {
  // Escape - close all modals and menus
  if (e.key === "Escape") {
    // Close delete modal
    if (!deleteModal.classList.contains("hidden")) {
      hideDeleteModal(false);
      return;
    }
    // Close rename modal
    if (!renameModal.classList.contains("hidden")) {
      hideRenameModal(null);
      return;
    }
    // Close folder modal
    if (!folderModal.classList.contains("hidden")) {
      hideFolderModal(undefined);
      return;
    }
    // Close tags modal
    if (!tagsModal.classList.contains("hidden")) {
      hideTagsModal(undefined);
      return;
    }
    // Close search modal
    if (!searchModal.classList.contains("hidden")) {
      hideSearchModal();
      return;
    }
    // Close help modal
    if (!helpModal.classList.contains("hidden")) {
      hideHelpModal();
      return;
    }
    // Close auth modal
    if (!authModal.classList.contains("hidden")) {
      hideAuthModal();
      return;
    }
    // Close profile modal
    if (!profileModal.classList.contains("hidden")) {
      hideProfileModal();
      return;
    }
    // Close folder rename modal
    if (!renameFolderModal.classList.contains("hidden")) {
      hideRenameFolderModal(null);
      return;
    }
    // Close folder delete modal
    if (!deleteFolderModal.classList.contains("hidden")) {
      hideDeleteFolderModal(null);
      return;
    }
    // Close context menu
    if (!contextMenu.classList.contains("hidden")) {
      hideContextMenu();
      return;
    }
    // Close folder context menu
    if (!folderContextMenu.classList.contains("hidden")) {
      hideFolderContextMenu();
      return;
    }
    // Close filter dropdown
    if (!chatFilterMenu.classList.contains("hidden")) {
      chatFilterMenu.classList.add("hidden");
      chatFilterDropdown.classList.remove("open");
      return;
    }
    // Close playground if open
    if (!playground.classList.contains("hidden")) {
      closePlaygroundPanel();
      return;
    }
  }

  // Ctrl+Shift+O - new chat (like ChatGPT)
  if (e.key && e.key.toLowerCase() === "o" && e.ctrlKey && e.shiftKey) {
    e.preventDefault();
    startNewChat();
  }

  // Ctrl+K - open search
  if (e.key && e.key.toLowerCase() === "k" && e.ctrlKey && !e.shiftKey) {
    e.preventDefault();
    showSearchModal();
  }

  // ? - open help (only when not typing in an input)
  if (e.key === "?" && !e.ctrlKey && !e.altKey) {
    const activeEl = document.activeElement;
    const isTyping = activeEl instanceof HTMLInputElement ||
                     activeEl instanceof HTMLTextAreaElement;
    if (!isTyping) {
      e.preventDefault();
      showHelpModal();
    }
  }
});

// Hide suggestions when there are messages
function hideSuggestions() {
  if (suggestions) {
    suggestions.style.display = "none";
  }
}

// Enter to submit, Shift+Enter for new line
questionEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (!isStreaming) ask();
  }
});

// Playground functions
function openPlayground(code: string = "") {
  playgroundCode.value = code;
  playground.classList.remove("hidden");
  appWrapper.classList.add("playground-open");
  updatePreview();
}

function closePlaygroundPanel() {
  playground.classList.add("hidden");
  playground.classList.remove("fullscreen");
  appWrapper.classList.remove("playground-open");

  // Reset fullscreen icon
  fullscreenPlayground.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;

  // Reset resizer position
  playgroundEditor.style.flex = "";
  playgroundPreview.style.flex = "";
}

// Toggle playground button
togglePlayground.onclick = () => {
  if (playground.classList.contains("hidden")) {
    openPlayground();
  } else {
    closePlaygroundPanel();
  }
};

function updatePreview() {
  const code = playgroundCode.value;
  const config = getCurrentRagConfig();

  // Show loader
  previewLoader.classList.add("visible");

  // Get playground head from config
  const frameworkHead = config?.playground?.head || "";

  const html = `<!DOCTYPE html>
<html>
<head>
  ${frameworkHead}
  <style>
    body { padding: 1rem; background: #fff; }
  </style>
</head>
<body>${code}</body>
</html>`;

  // Render via a POST into the sandboxed iframe (not srcdoc): the iframe then loads from
  // /preview, which carries its own relaxed CSP, so the strict app policy doesn't block the
  // CDN/inline code the preview needs (T47).
  const form = document.createElement("form");
  form.method = "POST";
  form.action = "/preview";
  form.target = "previewFrame";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "html";
  input.value = html;
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
  form.remove();
}

let previewTimer: number | undefined;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = window.setTimeout(updatePreview, 150);
}

// Hide loader when iframe loads
previewFrame.onload = () => {
  previewLoader.classList.remove("visible");
};

// Fullscreen toggle
fullscreenPlayground.onclick = () => {
  playground.classList.toggle("fullscreen");

  // Update icon based on state
  const isFullscreen = playground.classList.contains("fullscreen");
  if (isFullscreen) {
    // Minimize/exit fullscreen icon
    fullscreenPlayground.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/></svg>`;
  } else {
    // Expand/fullscreen icon
    fullscreenPlayground.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;
    // Reset resizer position when exiting fullscreen
    playgroundEditor.style.flex = "";
    playgroundPreview.style.flex = "";
  }
};

// Resizer drag functionality
let isResizing = false;

playgroundResizer.addEventListener("mousedown", (e) => {
  if (!playground.classList.contains("fullscreen")) return;
  isResizing = true;
  playgroundResizer.classList.add("dragging");
  document.body.style.cursor = "col-resize";
  document.body.style.userSelect = "none";
  e.preventDefault();
});

document.addEventListener("mousemove", (e) => {
  if (!isResizing) return;

  const contentRect = playgroundContent.getBoundingClientRect();
  const minWidth = 200;
  const maxWidth = contentRect.width - 200;

  let editorWidth = e.clientX - contentRect.left;
  editorWidth = Math.max(minWidth, Math.min(maxWidth, editorWidth));

  const editorPercent = (editorWidth / contentRect.width) * 100;
  playgroundEditor.style.flex = `0 0 ${editorPercent}%`;
  playgroundPreview.style.flex = "1";
});

document.addEventListener("mouseup", () => {
  if (isResizing) {
    isResizing = false;
    playgroundResizer.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }
});

// Playground event listeners
closePlayground.onclick = closePlaygroundPanel;
playgroundCode.oninput = schedulePreview;

copyCode.onclick = () => {
  navigator.clipboard.writeText(playgroundCode.value);
  copyCode.textContent = "Copied!";
  setTimeout(() => copyCode.textContent = "Copy Code", 1500);
};

clearCode.onclick = () => {
  playgroundCode.value = "";
  updatePreview();
};

// (Escape-to-close-playground is handled by the main keydown listener, after modals — see
// above. A separate listener here used to also fire, closing the playground at the same time
// as an open modal; consolidated to fix that. T25)

function addMessage(role: "user" | "assistant", content: string, timestamp?: string): HTMLDivElement {
  const msg = document.createElement("div");
  msg.className = `message ${role}`;
  const timeHtml = timestamp ? `<div class="message-time">${formatMessageTime(timestamp)}</div>` : "";
  msg.innerHTML = `${content}${timeHtml}`;
  chatEl.appendChild(msg);
  chatEl.scrollTop = chatEl.scrollHeight;
  return msg;
}

// Add "Try it" buttons to code blocks
function addCodeButtons(container: HTMLElement) {
  const config = getCurrentRagConfig();
  const playgroundEnabled = config?.playground?.enabled ?? false;

  container.querySelectorAll("pre").forEach((pre) => {
    // Skip if already has buttons
    if (pre.querySelector(".code-btn")) return;

    const code = pre.querySelector("code");
    if (!code) return;

    const text = code.textContent || "";
    if (!text.trim()) return;

    pre.style.position = "relative";

    // Create button container
    const btnContainer = document.createElement("div");
    btnContainer.className = "code-btn-container";

    // Check if it's HTML-like code (for playground)
    const isHtmlCode = text.includes("<") && text.includes(">");

    if (playgroundEnabled && isHtmlCode) {
      // Show "Try it" button for playground-enabled RAGs with HTML code
      const tryBtn = document.createElement("button");
      tryBtn.className = "code-btn";
      tryBtn.title = "Try in playground";
      tryBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>`;
      tryBtn.onclick = (e) => {
        e.stopPropagation();
        openPlayground(text);
      };
      btnContainer.appendChild(tryBtn);
    }

    // Always show Copy button
    const copyBtn = document.createElement("button");
    copyBtn.className = "code-btn";
    copyBtn.title = "Copy code";
    copyBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
    copyBtn.onclick = (e) => {
      e.stopPropagation();
      navigator.clipboard.writeText(text);
      copyBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>`;
      setTimeout(() => {
        copyBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
      }, 1500);
    };
    btnContainer.appendChild(copyBtn);

    pre.appendChild(btnContainer);
  });
}

// Shared streaming core for one assistant turn (T55 + regenerate). Streams /ask into the given
// placeholder, finalizes on success or user-stop (keeping the partial), and calls `rollback` on
// error / empty-stop. `replaceSave` overwrites the chat instead of appending — used by
// regenerate, which replaces the last answer rather than extending the conversation.
async function streamTurn(assistantMsg: HTMLDivElement, rollback: () => void, replaceSave: boolean): Promise<void> {
  askController = new AbortController();
  setStreaming(true);

  let fullText = "";
  let confidence: number | null = null;
  let sources: string[] = [];
  let followUpQuestions: string[] = [];

  // Coalesce per-token re-parses into at most one render per animation frame (T14).
  let rafId = 0;
  const scheduleRender = () => {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      assistantMsg.innerHTML = renderMarkdown(fullText);
      chatEl.scrollTop = chatEl.scrollHeight;
    });
  };

  // Finalize the assistant turn: highlight, timestamp, follow-ups, persist. Shared by a normal
  // completion and a user-stopped one — `stopped` keeps the partial text + skips follow-ups.
  const finalizeTurn = async (stopped: boolean) => {
    if (rafId) cancelAnimationFrame(rafId);
    const confidenceHtml = confidence !== null ? buildConfidenceIndicator(confidence) : "";
    const assistantTimestamp = new Date().toISOString();
    const stoppedNote = stopped ? `<div class="stopped-note">Stopped</div>` : "";
    assistantMsg.innerHTML = `${confidenceHtml}${renderMarkdown(fullText)}${stoppedNote}${buildSources(sources, fullText)}<div class="message-time">${formatMessageTime(assistantTimestamp)}</div>`;
    assistantMsg.querySelectorAll("pre code").forEach((block) => hljs.highlightElement(block as HTMLElement));
    addCodeButtons(assistantMsg);
    linkCitations(assistantMsg, sources);

    const followups = stopped ? [] : followUpQuestions;
    if (followups.length > 0) renderFollowups(followups);

    conversationHistory.push({ role: "assistant", content: fullText, timestamp: assistantTimestamp, confidence: confidence ?? undefined, sources: sources.length ? sources : undefined, stopped: stopped || undefined, followups: followups.length ? followups : undefined });
    await saveCurrentChat(replaceSave);
  };

  try {
    const res = await fetch("/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: conversationHistory, model: MODEL, rag: ragEl.value }),
      signal: askController.signal,
    });

    if (!res.ok) {
      if (res.status === 429) {
        const retry = res.headers.get("Retry-After");
        throw new Error(`You're sending messages too fast. Please wait ${retry ? retry + "s" : "a moment"} and try again.`);
      }
      const reason = res.status === 400 || res.status === 502 ? (await res.json().catch(() => null))?.error : null;
      throw new Error(reason || `Request failed (${res.status})`);
    }

    let streamError = "";
    const completed = await readSSE(res, (data) => {
      if (data && typeof data === "object" && data.type === "error") {
        streamError = data.error || "The answer was interrupted. Please try again.";
        return;
      }
      if (data && typeof data === "object" && data.type === "metadata") {
        confidence = data.confidence;
        sources = data.sources ?? [];
        return;
      }
      if (data && typeof data === "object" && data.type === "followups") {
        followUpQuestions = data.questions || [];
        return;
      }
      fullText += data;
      scheduleRender();
    });

    // Never save a failed, cut-off, or empty answer as if it were complete.
    if (streamError) throw new Error(streamError);
    if (!completed) throw new Error("The connection dropped before the answer finished. Please try again.");
    if (!fullText.trim()) throw new Error("The model returned an empty answer. Please try again.");

    await finalizeTurn(false);
  } catch (err) {
    if (rafId) cancelAnimationFrame(rafId);
    if ((err as Error).name === "AbortError") {
      // User hit Stop: keep whatever streamed, or roll back if nothing arrived yet.
      if (fullText.trim()) await finalizeTurn(true);
      else rollback();
    } else {
      rollback();
      const errEl = document.createElement("div");
      errEl.className = "context-warning ask-error";
      errEl.textContent = `Error: ${(err as Error).message}`;
      chatEl.appendChild(errEl);
    }
  } finally {
    setStreaming(false);
    askController = null;
    attachRegenerateButton();
    chatEl.scrollTop = chatEl.scrollHeight;
  }
}

async function ask() {
  const question = questionEl.value.trim();
  if (!question || isStreaming) return;

  // Hide suggestions on first message
  hideSuggestions();

  // Remove previous follow-up chips
  chatEl.querySelectorAll(".follow-ups").forEach(el => el.remove());

  // Lock RAG selector after conversation starts
  if (!conversationStarted) {
    conversationStarted = true;
    ragEl.disabled = true;
    ragEl.title = "Cannot change documentation source during conversation. Clear chat to switch.";
  }

  // Brand-new chat: mint the (client-side UUID) id and reflect it in the URL up front, so the URL
  // updates the moment you send rather than after the answer + save round-trip. The first save
  // then creates the chat with this id. Reset on rollback if the turn produced nothing.
  const wasNew = !currentChatId;
  if (wasNew) {
    currentChatId = crypto.randomUUID();
    reflectChatUrl(currentChatId);
  }

  // Add to conversation history with timestamp
  const userTimestamp = new Date().toISOString();
  conversationHistory.push({ role: "user", content: question, timestamp: userTimestamp });

  // Clear any error banner left by a previous failed send.
  chatEl.querySelectorAll(".ask-error").forEach((el) => el.remove());

  // Check context length and warn
  let warningEl: HTMLDivElement | null = null;
  const totalChars = conversationHistory.reduce((sum, m) => sum + m.content.length, 0);
  if (totalChars > CONTEXT_WARNING_CHARS) {
    warningEl = document.createElement("div");
    warningEl.className = "context-warning";
    warningEl.textContent = "Warning: Conversation is getting long. Consider clearing chat to avoid context limits.";
    chatEl.appendChild(warningEl);
  }

  // Add user message to UI (escape — it lands in innerHTML via addMessage)
  const userMsg = addMessage("user", htmlEscape(question), userTimestamp);
  questionEl.value = "";

  // Add assistant message placeholder
  const assistantMsg = addMessage("assistant", "<span class='thinking'>Thinking...</span>");

  // Roll the failed/empty turn back from BOTH history and the DOM so they can't drift (T12),
  // and restore the typed question so the user can retry.
  const rollback = () => {
    conversationHistory.pop();
    userMsg.remove();
    assistantMsg.remove();
    warningEl?.remove();
    if (!questionEl.value) questionEl.value = question;
    // The new chat never persisted (errored / stopped with no output) — undo the id + URL.
    if (wasNew) {
      currentChatId = null;
      if (location.pathname !== "/") history.replaceState({}, "", "/");
      setDocTitle();
    }
  };

  await streamTurn(assistantMsg, rollback, false);
}

// Re-run the model on the last user message, replacing the last assistant answer (T55). The old
// answer is restored if the regeneration errors or is stopped before producing anything.
async function regenerate() {
  if (isStreaming) return;
  const last = conversationHistory[conversationHistory.length - 1];
  if (!last || last.role !== "assistant") return;

  const previousAnswer = conversationHistory.pop()!;
  chatEl.querySelectorAll(".ask-error, .follow-ups").forEach((el) => el.remove());
  renderMessages();   // rebuild the transcript up to the user message
  const assistantMsg = addMessage("assistant", "<span class='thinking'>Thinking...</span>");

  const rollback = () => {
    conversationHistory.push(previousAnswer);
    renderMessages();
  };

  await streamTurn(assistantMsg, rollback, true);
}

// Render the follow-up suggestion chips below the transcript (clicking one asks it). Shared by
// the live stream finalize and transcript re-render, so suggestions survive a reload.
function renderFollowups(questions: string[]): void {
  chatEl.querySelectorAll(".follow-ups").forEach((el) => el.remove());
  if (questions.length === 0) return;
  const followUps = document.createElement("div");
  followUps.className = "follow-ups";
  for (const q of questions) {
    const chip = document.createElement("button");
    chip.className = "follow-up-chip";
    chip.textContent = q;
    chip.addEventListener("click", () => { questionEl.value = q; ask(); });
    followUps.appendChild(chip);
  }
  chatEl.appendChild(followUps);
  chatEl.scrollTop = chatEl.scrollHeight;
}

// Show a "Regenerate" control on the latest assistant answer while idle (removed during a stream
// by setStreaming, and re-added in streamTurn's finally / on transcript render).
function attachRegenerateButton(): void {
  document.querySelectorAll(".regenerate-btn").forEach((el) => el.remove());
  if (isStreaming) return;
  const last = conversationHistory[conversationHistory.length - 1];
  if (!last || last.role !== "assistant") return;
  const assistantEls = chatEl.querySelectorAll(".message.assistant");
  const lastEl = assistantEls[assistantEls.length - 1] as HTMLElement | undefined;
  if (!lastEl) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "regenerate-btn";
  btn.title = "Regenerate this answer";
  btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg> Regenerate`;
  btn.addEventListener("click", () => regenerate());
  lastEl.appendChild(btn);
}
