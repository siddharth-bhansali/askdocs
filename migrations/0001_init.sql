-- 0001_init — baseline schema (auth, chats, refresh tokens, pgvector RAG store).
--
-- This is the single source of truth for the schema. It is idempotent (IF NOT EXISTS) so it
-- safely baselines a database that already had the old in-code initDb() applied. Future schema
-- changes go in new numbered files (0002_*.sql, …) as plain forward DDL — do NOT edit this one.
--
-- Note: the rag_chunks.embedding dimension is fixed here at halfvec(1536) to match the default
-- EMBED_MODEL (text-embedding-3-small). Changing EMBED_DIM/EMBED_MODEL requires a new migration
-- that resizes the column and clears + re-ingests the chunks.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name          TEXT,
  username      TEXT UNIQUE,
  is_admin      BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chats (
  id         TEXT PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL DEFAULT 'New Chat',
  rag        TEXT NOT NULL DEFAULT '',
  model      TEXT DEFAULT 'gpt-5.5',
  messages   JSONB NOT NULL DEFAULT '[]'::jsonb,
  archived   BOOLEAN NOT NULL DEFAULT false,
  pinned     BOOLEAN NOT NULL DEFAULT false,
  pinned_at  TIMESTAMPTZ,
  folder     TEXT,
  tags       TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chats_user_id ON chats(user_id);
CREATE INDEX IF NOT EXISTS idx_chats_updated_at ON chats(updated_at DESC);
-- Keyset pagination of the sidebar (T51): newest-first per user/view.
CREATE INDEX IF NOT EXISTS idx_chats_user_archived_updated ON chats(user_id, archived, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id  UUID,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON refresh_tokens(family_id);

CREATE TABLE IF NOT EXISTS rag_sources (
  name        TEXT PRIMARY KEY,
  label       TEXT NOT NULL DEFAULT '',
  urls        TEXT[] NOT NULL DEFAULT '{}',
  config      JSONB NOT NULL DEFAULT '{}'::jsonb,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'ready',
  progress    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Embeddings: halfvec(1536) at fp16, HNSW cosine index. halfvec (vs plain `vector`) is what
-- lets dims > 2000 be HNSW-indexed if a future migration raises the dimension.
CREATE TABLE IF NOT EXISTS rag_chunks (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source      TEXT NOT NULL REFERENCES rag_sources(name) ON DELETE CASCADE,
  url         TEXT,
  chunk_index INTEGER NOT NULL,
  text        TEXT NOT NULL,
  embedding   halfvec(1536) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_source ON rag_chunks(source);
-- The opclass (halfvec_cosine_ops) MUST match the `<=>` operator in getContextChunks, or
-- Postgres silently falls back to a sequential scan.
CREATE INDEX IF NOT EXISTS idx_rag_chunks_hnsw
  ON rag_chunks USING hnsw (embedding halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- Raw scraped pages — kept so extraction/chunking can be re-run without re-crawling.
-- UNIQUE(source, url) lets a re-scrape upsert a page in place.
CREATE TABLE IF NOT EXISTS rag_pages (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source       TEXT NOT NULL REFERENCES rag_sources(name) ON DELETE CASCADE,
  url          TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'html',
  raw          TEXT NOT NULL,
  scraped_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, url)
);
CREATE INDEX IF NOT EXISTS idx_rag_pages_source ON rag_pages(source);
