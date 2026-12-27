/**
 * Multi-factor similarity scoring with discriminative penalty.
 *
 * Base score = weighted average of Jaccard + Fuzzy.
 * Discriminative acts as a multiplicative penalty:
 *   overall = base × (1 - strength × (1 - D))
 */

import { tokenSortRatio, tokenSortRatioSorted, sampleText } from './fuzzy.js';
import {
  computeDiscriminativeScoreFromTokens,
  extractDiscriminativeTokens,
  MAX_DISCRIMINATIVE_TEXT_CHARS,
} from './discriminative.js';
import type {
  DocumentScoringData,
  SimilarityResult,
  SimilarityWeights,
  ScoringOptions,
} from './types.js';

export function computeSimilarityScore(
  doc1: DocumentScoringData,
  doc2: DocumentScoringData,
  jaccardSimilarity: number,
  weights: SimilarityWeights,
  options?: ScoringOptions,
): SimilarityResult {
  if (options?.quickMode) {
    return {
      overall: jaccardSimilarity,
      jaccard: jaccardSimilarity,
      fuzzy: 0,
      discriminative: 0,
    };
  }

  const maxChars = options?.fuzzySampleSize ?? 5000;
  const fuzzyScore =
    doc1.sortedTokens !== undefined && doc2.sortedTokens !== undefined
      ? tokenSortRatioSorted(doc1.sortedTokens, doc2.sortedTokens)
      : tokenSortRatio(
          sampleText(doc1.normalizedText, maxChars),
          sampleText(doc2.normalizedText, maxChars),
        );

  // Always compute discriminative score for UI visibility
  const discriminativeMaxChars = Math.max(maxChars, MAX_DISCRIMINATIVE_TEXT_CHARS);
  const tokens1 =
    doc1.discriminativeTokens ??
    extractDiscriminativeTokens(sampleText(doc1.normalizedText, discriminativeMaxChars));
  const tokens2 =
    doc2.discriminativeTokens ??
    extractDiscriminativeTokens(sampleText(doc2.normalizedText, discriminativeMaxChars));
  const discriminativeScore = computeDiscriminativeScoreFromTokens(tokens1, tokens2);

  // 2-component weighted average for base score
  const components: { score: number; weight: number }[] = [];
  if (weights.jaccard > 0) components.push({ score: jaccardSimilarity, weight: weights.jaccard });
  if (weights.fuzzy > 0) components.push({ score: fuzzyScore, weight: weights.fuzzy });

  let base = 0;
  if (components.length > 0) {
    const totalWeight = components.reduce((sum, c) => sum + c.weight, 0);
    base = components.reduce((sum, c) => sum + c.score * c.weight, 0) / totalWeight;
  }

  // Apply discriminative penalty
  const strength = weights.discriminativePenaltyStrength / 100;
  const overall = base * (1 - strength * (1 - discriminativeScore));

  return {
    overall,
    jaccard: jaccardSimilarity,
    fuzzy: fuzzyScore,
    discriminative: discriminativeScore,
  };
}
