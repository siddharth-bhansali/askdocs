// Shared types across the server (db.ts/server.ts) and client (main.ts) so the two sides of the
// wire contract can't drift (T66). These are pure type declarations — `import type` from here
// erases at build time, so importing in the browser bundle adds no runtime code.

// A single chat message. role/content are the wire essentials; the rest are UI state persisted
// on the assistant turn (round-tripped through the messages JSONB blob) — the server stores them
// opaquely, the client renders them.
export interface Message {
  role: "user" | "assistant";
  content: string;
  timestamp?: string;
  confidence?: number;
  sources?: string[]; // cited doc URLs; [n] in content refers to sources[n - 1]
  stopped?: boolean;
  followups?: string[];
}

export interface Chat {
  id: string;
  title: string;
  rag: string;
  model: string;
  messages: Message[];
  createdAt: string;
  updatedAt: string;
  archived?: boolean;
  pinned?: boolean;
  pinnedAt?: string;
  folder?: string;
  tags?: string[];
}

// The lightweight row the sidebar lists (no messages payload).
export interface ChatSummary {
  id: string;
  title: string;
  rag: string;
  updatedAt: string;
  archived: boolean;
  pinned: boolean;
  pinnedAt: string | null;
  folder: string | null;
  tags: string[];
}

// RAG source config leaf shapes — shared so the admin editor (client) and the stored config
// (server) agree on the structure.
export interface PlaygroundConfig {
  enabled: boolean;
  head?: string;
}

export interface Suggestion {
  label: string;
  prompt: string;
}

export interface RagSourceConfig {
  playground?: PlaygroundConfig;
  suggestions?: Suggestion[];
}
