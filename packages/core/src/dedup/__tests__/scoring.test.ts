import { describe, it, expect, vi } from 'vitest';
import { computeSimilarityScore } from '../scoring.js';
import { extractDiscriminativeTokens } from '../discriminative.js';
import type { DocumentScoringData, SimilarityWeights } from '../types.js';

const defaultWeights: SimilarityWeights = {
  jaccard: 60,
  fuzzy: 40,
  discriminativePenaltyStrength: 50,
};

function makeDoc(overrides: Partial<DocumentScoringData> = {}): DocumentScoringData {
  return {
    id: 'doc1',
    title: 'Test Document',
    normalizedText: 'this is a test document with some content',
    ...overrides,
  };
}

describe('computeSimilarityScore', () => {
  describe('quick mode', () => {
    it('returns only jaccard similarity', () => {
      const doc1 = makeDoc();
      const doc2 = makeDoc({ id: 'doc2' });
      const result = computeSimilarityScore(doc1, doc2, 0.85, defaultWeights, {
        quickMode: true,
      });

      expect(result.overall).toBe(0.85);
      expect(result.jaccard).toBe(0.85);
      expect(result.fuzzy).toBe(0);
      expect(result.discriminative).toBe(0);
    });
  });

  describe('full mode', () => {
    it('computes base score from jaccard and fuzzy with penalty applied', () => {
      const doc1 = makeDoc();
      const doc2 = makeDoc({ id: 'doc2' });

      const result = computeSimilarityScore(doc1, doc2, 0.8, defaultWeights);
      expect(result.jaccard).toBe(0.8);
      expect(result.overall).toBeGreaterThan(0);
      expect(result.overall).toBeLessThanOrEqual(1);
    });

    it('excludes zero-weight components from base score', () => {
      const doc1 = makeDoc();
      const doc2 = makeDoc({ id: 'doc2', title: 'Totally Different Title' });

      const weightsJaccardOnly: SimilarityWeights = {
        jaccard: 100,
        fuzzy: 0,
        discriminativePenaltyStrength: 0,
      };

      const result = computeSimilarityScore(doc1, doc2, 0.8, weightsJaccardOnly);
      // Fuzzy should still be computed but not affect base
      expect(result.fuzzy).toBeDefined();
      // With penalty strength 0, overall = base = jaccard only
      expect(result.overall).toBeCloseTo(0.8);
    });

    it('computes identical docs with score close to 1', () => {
      const doc1 = makeDoc();
      const doc2 = makeDoc({ id: 'doc2' });

      const result = computeSimilarityScore(doc1, doc2, 1.0, defaultWeights);
      expect(result.overall).toBeGreaterThan(0.9);
      expect(result.fuzzy).toBe(1.0);
    });

    it('always computes discriminative score even when penalty strength is 0', () => {
      const doc1 = makeDoc({
        normalizedText: 'statement date 01/15/2024 balance $1,234.56',
      });
      const doc2 = makeDoc({
        id: 'doc2',
        normalizedText: 'statement date 01/15/2024 balance $1,234.56',
      });

      const weightsNoPenalty: SimilarityWeights = {
        jaccard: 55,
        fuzzy: 45,
        discriminativePenaltyStrength: 0,
      };

      const result = computeSimilarityScore(doc1, doc2, 0.9, weightsNoPenalty);
      // Discriminative score should still be computed (1.0 for identical content)
      expect(result.discriminative).toBe(1.0);
      // With penalty strength 0, overall = base (no penalty applied)
      const expectedBase = (0.9 * 55 + result.fuzzy * 45) / 100;
      expect(result.overall).toBeCloseTo(expectedBase, 5);
    });

    it('penalizes overall when discriminative score is low', () => {
      const doc1 = makeDoc({
        normalizedText: 'statement 01/15/2024 balance $1,000.00 account 123456',
      });
      const doc2 = makeDoc({
        id: 'doc2',
        normalizedText: 'statement 06/30/2025 balance $9,999.00 account 654321',
      });

      const weightsWithPenalty: SimilarityWeights = {
        jaccard: 60,
        fuzzy: 40,
        discriminativePenaltyStrength: 50,
      };

      const result = computeSimilarityScore(doc1, doc2, 0.9, weightsWithPenalty);
      // Discriminative score should be low (different dates/amounts/refs)
      expect(result.discriminative).toBeLessThan(0.3);
      // Overall should be significantly penalized
      const base = (0.9 * 60 + result.fuzzy * 40) / 100;
      expect(result.overall).toBeLessThan(base);
    });

    it('penalty has no effect when discriminative score is 1.0', () => {
      const doc1 = makeDoc({
        normalizedText: 'statement 01/15/2024 balance $1,000.00 account 123456',
      });
      const doc2 = makeDoc({
        id: 'doc2',
        normalizedText: 'statement 01/15/2024 balance $1,000.00 account 123456',
      });

      const weightsMaxPenalty: SimilarityWeights = {
        jaccard: 60,
        fuzzy: 40,
        discriminativePenaltyStrength: 100,
      };

      const result = computeSimilarityScore(doc1, doc2, 0.9, weightsMaxPenalty);
      expect(result.discriminative).toBe(1.0);
      // With D=1.0, penalty multiplier = 1 - strength*(1-1) = 1, so overall = base
      const base = (0.9 * 60 + result.fuzzy * 40) / 100;
      expect(result.overall).toBeCloseTo(base, 5);
    });

    it('penalty strength 0 produces same result as base score', () => {
      const doc1 = makeDoc({
        normalizedText: 'statement 01/15/2024 balance $1,000.00',
      });
      const doc2 = makeDoc({
        id: 'doc2',
        normalizedText: 'statement 06/30/2025 balance $9,999.00',
      });

      const noPenalty: SimilarityWeights = {
        jaccard: 60,
        fuzzy: 40,
        discriminativePenaltyStrength: 0,
      };
      const withPenalty: SimilarityWeights = {
        jaccard: 60,
        fuzzy: 40,
        discriminativePenaltyStrength: 80,
      };

      const resultNoPenalty = computeSimilarityScore(doc1, doc2, 0.9, noPenalty);
      const resultWithPenalty = computeSimilarityScore(doc1, doc2, 0.9, withPenalty);

      // Same base, but penalty reduces the overall
      const base = (0.9 * 60 + resultNoPenalty.fuzzy * 40) / 100;
      expect(resultNoPenalty.overall).toBeCloseTo(base, 5);
      expect(resultWithPenalty.overall).toBeLessThan(resultNoPenalty.overall);
    });
  });
});

it('preserves similarity scores when the sampled token strings are precomputed', () => {
  const left = { id: 'left', title: 'Left', normalizedText: 'gamma alpha beta trailing text' };
  const right = { id: 'right', title: 'Right', normalizedText: 'alpha delta beta other text' };
  const options = { fuzzySampleSize: 17 };
  const weights = { jaccard: 60, fuzzy: 40, discriminativePenaltyStrength: 70 };
  const sorted = (text: string) =>
    text.slice(0, options.fuzzySampleSize).split(/\s+/).filter(Boolean).sort().join(' ');
  expect(
    computeSimilarityScore(
      { ...left, sortedTokens: sorted(left.normalizedText) },
      { ...right, sortedTokens: sorted(right.normalizedText) },
      0.8,
      weights,
      options,
    ),
  ).toEqual(computeSimilarityScore(left, right, 0.8, weights, options));
});

it('preserves scores with precomputed discriminativeTokens across accepted, rejected, and mixed inputs without running regexes', () => {
  const options = { fuzzySampleSize: 5000 };
  const weights: SimilarityWeights = {
    jaccard: 60,
    fuzzy: 40,
    discriminativePenaltyStrength: 70,
  };
  const sorted = (text: string) =>
    text.slice(0, options.fuzzySampleSize).split(/\s+/).filter(Boolean).sort().join(' ');

  const pairs: {
    leftText: string;
    rightText: string;
    jaccard: number;
    expectAccepted: boolean;
  }[] = [
    {
      leftText: 'invoice inv-2024-001 date 01/15/2024 total $1,200.00 account 123456',
      rightText: 'invoice inv-2024-001 date 01/15/2024 total $1,200.00 account 123456',
      jaccard: 0.95,
      expectAccepted: true,
    },
    {
      leftText: 'monthly bank statement date 01/15/2024 balance $1,000.00 account 111111',
      rightText: 'monthly bank statement date 02/15/2024 balance $2,500.00 account 222222',
      jaccard: 0.88,
      expectAccepted: false,
    },
  ];

  for (const pair of pairs) {
    const rawLeft = makeDoc({ id: 'left', normalizedText: pair.leftText });
    const rawRight = makeDoc({ id: 'right', normalizedText: pair.rightText });
    const cachedLeft: DocumentScoringData = {
      ...rawLeft,
      sortedTokens: sorted(rawLeft.normalizedText),
      discriminativeTokens: extractDiscriminativeTokens(rawLeft.normalizedText),
    };
    const cachedRight: DocumentScoringData = {
      ...rawRight,
      sortedTokens: sorted(rawRight.normalizedText),
      discriminativeTokens: extractDiscriminativeTokens(rawRight.normalizedText),
    };

    const baseline = computeSimilarityScore(rawLeft, rawRight, pair.jaccard, weights, options);
    const leftOnly = computeSimilarityScore(cachedLeft, rawRight, pair.jaccard, weights, options);
    const rightOnly = computeSimilarityScore(rawLeft, cachedRight, pair.jaccard, weights, options);

    const execSpy = vi.spyOn(RegExp.prototype, 'exec');
    let bothCached;
    try {
      bothCached = computeSimilarityScore(cachedLeft, cachedRight, pair.jaccard, weights, options);
      expect(execSpy).not.toHaveBeenCalled();
    } finally {
      execSpy.mockRestore();
    }

    for (const variant of [bothCached, leftOnly, rightOnly]) {
      expect(Object.is(variant.overall, baseline.overall)).toBe(true);
      expect(Object.is(variant.jaccard, baseline.jaccard)).toBe(true);
      expect(Object.is(variant.fuzzy, baseline.fuzzy)).toBe(true);
      expect(Object.is(variant.discriminative, baseline.discriminative)).toBe(true);
    }

    expect(bothCached.overall >= 0.75).toBe(pair.expectAccepted);
  }
});
