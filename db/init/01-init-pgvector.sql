-- Runs once when the Postgres data volume is first initialized (T30).
-- Guarantees the pgvector extension is present before the app connects.
-- The app's initDb() also runs `CREATE EXTENSION IF NOT EXISTS vector` (T31),
-- so this is belt-and-suspenders, but it makes a fresh container immediately ready.
CREATE EXTENSION IF NOT EXISTS vector;

-- Sanity check that halfvec (pgvector >= 0.7) is usable on this image.
DO $$
BEGIN
  PERFORM '[1,2,3]'::halfvec(3);
  RAISE NOTICE 'pgvector ready: halfvec available (version %)',
    (SELECT extversion FROM pg_extension WHERE extname = 'vector');
END $$;
