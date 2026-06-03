import { describe, expect, test } from "bun:test";
import {
  scoreToConfidence, isRelevantDistance,
  STRONG_DISTANCE, WEAK_DISTANCE, RELEVANCE_THRESHOLD,
} from "../relevance";

// Calibrated for pgvector COSINE distance (`<=>` = 1 − cosine). These are the original
// LanceDB squared-L2 fixtures halved (cosine_distance = squared_L2 / 2 for unit vectors).

describe("relevance: scoreToConfidence calibration (cosine)", () => {
  test("anchors: strong distance -> 100, weak distance -> 0", () => {
    expect(scoreToConfidence(STRONG_DISTANCE)).toBe(100);
    expect(scoreToConfidence(WEAK_DISTANCE)).toBe(0);
  });

  test("clamps beyond the calibrated range", () => {
    expect(scoreToConfidence(0.05)).toBe(100);   // closer than strong
    expect(scoreToConfidence(1.0)).toBe(0);       // worse than weak
    expect(scoreToConfidence(Infinity)).toBe(0);  // empty retrieval
  });

  test("is monotonically decreasing in distance", () => {
    const ds = [0.425, 0.475, 0.525, 0.575, 0.625, 0.675, 0.725];
    const scores = ds.map(scoreToConfidence);
    for (let i = 1; i < scores.length; i++) {
      expect(scores[i]).toBeLessThanOrEqual(scores[i - 1]);
    }
  });

  test("the measured 'How to run tests?' best hit now reads High (>=70)", () => {
    // Old L2 best hit was 0.9223 -> cosine distance 0.46115. (Old formula scored its
    // avg-of-5 at 59% Medium; best-hit + cosine calibration reads High.)
    expect(scoreToConfidence(0.46115)).toBeGreaterThanOrEqual(70);
    expect(scoreToConfidence(0.46115)).toBe(88);
  });

  test("a marginal match reads Medium and an off-topic one reads Low", () => {
    expect(scoreToConfidence(0.575)).toBeGreaterThanOrEqual(40); // Medium band
    expect(scoreToConfidence(0.575)).toBeLessThan(70);
    expect(scoreToConfidence(0.7)).toBeLessThan(40);             // Low band
  });
});

describe("relevance: isRelevantDistance (cosine)", () => {
  test("flags low relevance only past the threshold", () => {
    expect(isRelevantDistance(0.46)).toBe(true);
    expect(isRelevantDistance(RELEVANCE_THRESHOLD - 0.01)).toBe(true);
    expect(isRelevantDistance(RELEVANCE_THRESHOLD)).toBe(false);
    expect(isRelevantDistance(0.75)).toBe(false);
    expect(isRelevantDistance(Infinity)).toBe(false);
  });
});
