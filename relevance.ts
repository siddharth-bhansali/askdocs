// relevance.ts — calibrated confidence scoring for RAG retrieval.
//
// OpenAI embedding models return unit vectors. We store + query them in pgvector using the
// COSINE operator (`<=>`), whose distance = 1 − cosine_similarity (range 0..2).
//
// CALIBRATION (T53): these anchors were originally tuned for text-embedding-3-large@3072 and
// sanity-checked against text-embedding-3-small@1536 (the current default) on the bun corpus:
// strongly on-topic asks land ~0.27–0.32 (peg 100%/relevant) and off-topic lands ~0.87
// (0%/not-relevant), so the endpoints behave. -small clusters good matches a bit lower than
// -large, so STRONG_DISTANCE could be tightened toward ~0.30 to spread the mid-range — left as
// is for now. Re-verify if you swap EMBED_MODEL again.
//
// We score on the BEST hit and calibrate to the model's real distance range.

export const STRONG_DISTANCE = 0.425; // distance at/below which -> 100%
export const WEAK_DISTANCE = 0.725;   // distance at/above which -> 0%

// Best-hit distance at/above which we treat retrieval as low-relevance and warn the model.
export const RELEVANCE_THRESHOLD = 0.65;

// Map a (best-hit) cosine distance to a 0-100 confidence percentage.
export function scoreToConfidence(distance: number): number {
  const pct = ((WEAK_DISTANCE - distance) / (WEAK_DISTANCE - STRONG_DISTANCE)) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export const isRelevantDistance = (bestDistance: number): boolean =>
  bestDistance < RELEVANCE_THRESHOLD;
