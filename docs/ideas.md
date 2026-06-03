# AskDocs - Ideas & Roadmap

## RAG Sources

### Available
- [x] Tailwind CSS
- [x] Bootstrap
- [x] Laravel
- [x] React
- [x] Vue.js
- [x] Supabase
- [x] Bun
- [x] ESLint

### Planned
- [ ] Next.js - React framework for SSR/SSG
- [ ] Nuxt - Vue framework for SSR/SSG
- [ ] TypeScript - Type system documentation
- [ ] Prisma - Database ORM
- [ ] Astro - Content-focused framework
- [ ] Svelte/SvelteKit - Reactive framework

---

## Features

### Quick Wins
(none currently)

### Medium Effort
- [ ] Vue playground - Enable with Vue CDN

### Bigger Features
- [ ] Multi-source query - Query multiple docs at once (e.g., "Tailwind with Vue")
- [ ] Snippets library - Save useful code snippets from responses
- [ ] Share chat - Generate shareable link
- [ ] Light theme - Theme toggle (currently dark only)
- [ ] Export chat - Download conversation as markdown/PDF
- [ ] Voice input - Speech to text for questions

---

## Completed Features

### February 2026
- [x] **Suggested follow-ups** - AI suggests 3 clickable follow-up questions after each response (gpt-4o-mini)
- [x] **Improved relevance scoring** - Embedding search now uses recent conversation context, fixing low scores on follow-up questions
- [x] **Smarter code output** - AI no longer includes empty `<script>` tags for non-interactive components

### January 2026
- [x] **Authentication & Supabase DB** - User accounts with Supabase Auth, anonymous guest mode (chats in memory only), persistent storage in Supabase when logged in
- [x] Bun's modern routing API - Refactored server.ts to use `routes` object instead of fetch-based if/else chains
- [x] Resume support for ingest pipeline - Extraction, chunking, and embedding now skip already-processed files
- [x] MDX file support - Ingest pipeline now handles .mdx files (Markdown with JSX)
- [x] Comprehensive knowledge.md - Full documentation for AI assistants to understand the codebase
- [x] Supabase RAG - Added with suggestions (client init, auth, queries, realtime)
- [x] Bun RAG - Added with suggestions (HTTP server, file ops, shell, SQLite)
- [x] ESLint RAG - Added with suggestions (config, custom rules, TypeScript, ignore files)
- [x] Relevance indicator - Shows confidence score (High/Medium/Low) with color-coded badge on responses
- [x] Chat search (Ctrl+K) - Search through chats by title, RAG, or tags with keyboard navigation
- [x] Sidebar filter - Filter chats in real-time directly in the sidebar
- [x] Help modal (?) - Shows all keyboard shortcuts, accessible from sidebar button or ? key

### Earlier
- [x] Chat folders/tags - Organize chats with drag-drop, folder context menu (rename/delete), tags with suggestions
- [x] Pin/favorite chats - Keep important ones at top of sidebar
- [x] Keyboard shortcuts - Escape closes modals/menus, Ctrl+Shift+O new chat
- [x] Code copy button on code blocks
- [x] Chat persistence with JSON storage
- [x] Context menu (rename, duplicate, archive, delete)
- [x] AI-generated chat titles
- [x] Custom modals for delete/rename
- [x] Collapsible sidebar with filter dropdown
- [x] Message timestamps
- [x] Recursive markdown file support for ingestion
- [x] Multiple URLs per RAG for scraping
- [x] RAG removal command
- [x] Strict context answering with general knowledge balance
