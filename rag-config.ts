// rag-config.ts — shared RAG-name helper.
//
// Source naming, labels, playground config, and suggestion chips all live in the
// `rag_sources` table now (managed via the admin panel). This module only keeps the slug
// normalizer used by the read/write/remove paths. (The old hardcoded `ragConfigs` map and
// the LanceDB table-name helpers were removed when the RAG layer moved to Postgres/pgvector.)

// Normalize a RAG name to the slug used as the source key (lowercase, alphanumerics + `_`).
export function normalizeRagName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "_");
}
