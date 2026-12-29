import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createDatabaseWithHandle } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import type { AppDatabase } from '../../db/client.js';
import { document, documentContent } from '../../schema/sqlite/documents.js';
import { duplicateGroup } from '../../schema/sqlite/duplicates.js';
import { runAnalysis } from '../analyze.js';
import { setDedupConfig } from '../config.js';
import { computeSimilarityScore } from '../scoring.js';
import { extractDiscriminativeTokens } from '../discriminative.js';
import { sampleText } from '../fuzzy.js';
import { ALGORITHM_VERSION } from '../types.js';

let db: AppDatabase;

beforeEach(async () => {
  const handle = createDatabaseWithHandle(':memory:');
  db = handle.db;
  await migrateDatabase(handle.sqlite);
});

function seedDocument(db: AppDatabase, paperlessId: number, title: string, text: string): string {
  const now = new Date().toISOString();
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  const row = db
    .insert(document)
    .values({
      paperlessId,
      title,
      processingStatus: 'pending',
      syncedAt: now,
    })
    .returning({ id: document.id })
    .get();

  db.insert(documentContent)
    .values({
      documentId: row.id,
      normalizedText: text,
      wordCount: words.length,
    })
    .run();

  return row.id;
}

describe('runAnalysis discriminative token caching', () => {
  it('stores a perfect fuzzy score for punctuation-only differences', async () => {
    const text =
      'invoice for office supplies paid in full by bank transfer with delivery to the main warehouse as agreed under our standard terms and conditions';
    seedDocument(db, 1, 'Invoice', text);
    seedDocument(db, 2, 'Scan', text.replaceAll(' ', ', '));
    await runAnalysis(db, { force: true });
    expect(db.select().from(duplicateGroup).get()?.fuzzyTextRatio).toBe(1);
  });

  it('extracts discriminative tokens at most once per document across accepted and rejected pairs', async () => {
    setDedupConfig(db, {
      numPermutations: 256,
      numBands: 64,
      similarityThreshold: 0.75,
      confidenceWeightJaccard: 60,
      confidenceWeightFuzzy: 40,
      discriminativePenaltyStrength: 70,
      fuzzySampleSize: 10000,
    });

    const statementBoilerplate = Array.from(
      { length: 20 },
      (_, idx) =>
        `monthly bank checking account summary section ${idx} electronic transfers deposits withdrawals`,
    ).join(' ');

    const templateDocs = Array.from({ length: 6 }, (_, i) => {
      const text =
        `${statementBoilerplate} statement date 0${i + 1}/15/2024 ` +
        `account ${100000 + i} balance $${(i + 1) * 111}.00 invoice inv-2024-00${i + 1}`;
      return {
        id: seedDocument(db, i + 1, `Template Statement ${i + 1}`, text),
        text,
      };
    });

    const policyBoilerplate = Array.from(
      { length: 20 },
      (_, idx) =>
        `comprehensive homeowner property coverage endorsement schedule ${idx} terms conditions deductible`,
    ).join(' ');
    const duplicateText =
      `${policyBoilerplate} policy no. pol-999888 effective 09/15/2024 ` +
      `premium $999.00 reference 998877`;
    const dupDocs = [
      { id: seedDocument(db, 101, 'Policy Copy A', duplicateText), text: duplicateText },
      { id: seedDocument(db, 102, 'Policy Copy B', duplicateText), text: duplicateText },
    ];

    // Observe Stage 6 regex scans directly via RegExp.prototype.exec per unique pattern+text.
    let inScoringStage = false;
    const execCountsByText = new Map<string, Map<string, number>>();
    const originalExec = RegExp.prototype.exec;
    const execSpy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      this: RegExp,
      input: string,
    ) {
      if (inScoringStage && typeof input === 'string' && input.length > 100) {
        let byPattern = execCountsByText.get(input);
        if (!byPattern) {
          byPattern = new Map<string, number>();
          execCountsByText.set(input, byPattern);
        }
        // Count initial scans (when lastIndex === 0) to measure how many times extraction started on this text.
        if (this.lastIndex === 0) {
          byPattern.set(this.source, (byPattern.get(this.source) ?? 0) + 1);
        }
      }
      return originalExec.call(this, input);
    });

    let result;
    try {
      result = await runAnalysis(db, {
        force: true,
        onProgress: async (_progress, message) => {
          if (message === 'Scoring candidate pairs...') inScoringStage = true;
          if (message?.startsWith('Scored ')) inScoringStage = false;
        },
      });
    } finally {
      execSpy.mockRestore();
    }

    // All 15 template pairs + 1 duplicate pair are discovered; template pairs are rejected, duplicate pair is accepted.
    expect(result.candidatePairsFound).toBeGreaterThanOrEqual(16);
    expect(result.candidatePairsScored).toBe(1);
    expect(result.groupsCreated).toBe(1);

    // Every template document participates in 5 candidate pairs (all rejected), so without caching
    // each pattern starts 5 times per document. With per-run caching it starts at most once per text.
    expect(execCountsByText.size).toBeGreaterThan(0);
    for (const doc of templateDocs) {
      const patternStarts = execCountsByText.get(doc.text);
      expect(patternStarts).toBeDefined();
      for (const starts of patternStarts!.values()) {
        expect(starts).toBe(1);
      }
    }
    // Duplicate text is shared by 2 docs (so 2 extractions for identical text string, 1 per doc).
    const dupPatternStarts = execCountsByText.get(duplicateText);
    expect(dupPatternStarts).toBeDefined();
    for (const starts of dupPatternStarts!.values()) {
      expect(starts).toBeLessThanOrEqual(dupDocs.length);
    }

    // Verify accepted group scores match uncached computeSimilarityScore.
    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(1);
    const uncachedDuplicate = computeSimilarityScore(
      {
        id: dupDocs[0].id,
        title: 'Policy Copy A',
        normalizedText: sampleText(duplicateText, 10000),
      },
      {
        id: dupDocs[1].id,
        title: 'Policy Copy B',
        normalizedText: sampleText(duplicateText, 10000),
      },
      groups[0].jaccardSimilarity!,
      { jaccard: 60, fuzzy: 40, discriminativePenaltyStrength: 70 },
      { fuzzySampleSize: 10000 },
    );
    expect(groups[0].confidenceScore).toBe(uncachedDuplicate.overall);
    expect(groups[0].discriminativeScore).toBe(uncachedDuplicate.discriminative);

    // Verify rejected template pairs produce bit-for-bit identical scores with vs without precomputed tokens.
    for (let i = 0; i < templateDocs.length; i++) {
      for (let j = i + 1; j < templateDocs.length; j++) {
        const rawA = {
          id: templateDocs[i].id,
          title: `Template Statement ${i + 1}`,
          normalizedText: sampleText(templateDocs[i].text, 10000),
        };
        const rawB = {
          id: templateDocs[j].id,
          title: `Template Statement ${j + 1}`,
          normalizedText: sampleText(templateDocs[j].text, 10000),
        };
        const cachedA = {
          ...rawA,
          sortedTokens: rawA.normalizedText.split(/\s+/).filter(Boolean).sort().join(' '),
          discriminativeTokens: extractDiscriminativeTokens(rawA.normalizedText),
        };
        const cachedB = {
          ...rawB,
          sortedTokens: rawB.normalizedText.split(/\s+/).filter(Boolean).sort().join(' '),
          discriminativeTokens: extractDiscriminativeTokens(rawB.normalizedText),
        };
        const weights = { jaccard: 60, fuzzy: 40, discriminativePenaltyStrength: 70 };
        const options = { fuzzySampleSize: 10000 };
        const uncached = computeSimilarityScore(rawA, rawB, 0.9, weights, options);
        const cached = computeSimilarityScore(cachedA, cachedB, 0.9, weights, options);

        expect(Object.is(cached.overall, uncached.overall)).toBe(true);
        expect(Object.is(cached.jaccard, uncached.jaccard)).toBe(true);
        expect(Object.is(cached.fuzzy, uncached.fuzzy)).toBe(true);
        expect(Object.is(cached.discriminative, uncached.discriminative)).toBe(true);
        expect(cached.overall).toBeLessThan(0.75);
      }
    }
  });

  it('skips discriminative regex scans in Stage 6 when fuzzy and penalty strength are both 0', async () => {
    setDedupConfig(db, {
      numPermutations: 256,
      numBands: 64,
      similarityThreshold: 0.75,
      confidenceWeightJaccard: 100,
      confidenceWeightFuzzy: 0,
      discriminativePenaltyStrength: 0,
    });

    const text = Array.from(
      { length: 20 },
      (_, idx) => `monthly statement section ${idx} invoice inv-2024-001 date 01/15/2024 $500.00`,
    ).join(' ');
    seedDocument(db, 1, 'Doc 1', text);
    seedDocument(db, 2, 'Doc 2', text);

    let inScoringStage = false;
    let scoringExecCalls = 0;
    const originalExec = RegExp.prototype.exec;
    const execSpy = vi.spyOn(RegExp.prototype, 'exec').mockImplementation(function (
      this: RegExp,
      input: string,
    ) {
      if (inScoringStage && typeof input === 'string' && input.length > 100) {
        scoringExecCalls++;
      }
      return originalExec.call(this, input);
    });

    try {
      await runAnalysis(db, {
        force: true,
        onProgress: async (_progress, message) => {
          if (message === 'Scoring candidate pairs...') inScoringStage = true;
          if (message?.startsWith('Scored ')) inScoringStage = false;
        },
      });
    } finally {
      execSpy.mockRestore();
    }

    expect(scoringExecCalls).toBe(0);
    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(1);
    expect(groups[0].discriminativeScore).toBe(1.0);
  });

  it('extracts discriminative tokens past fuzzySampleSize up to the 50k discriminative scan bound', async () => {
    setDedupConfig(db, {
      numPermutations: 256,
      numBands: 64,
      similarityThreshold: 0.75,
      confidenceWeightJaccard: 60,
      confidenceWeightFuzzy: 40,
      discriminativePenaltyStrength: 70,
      fuzzySampleSize: 10000,
    });

    // ~10,800 chars of shared boilerplate with no discriminative tokens before char 10,500
    const sharedPrefix = Array.from(
      { length: 140 },
      (_, idx) =>
        `master services agreement clause ${idx} governing confidentiality indemnification liability terms`,
    ).join(' ');
    expect(sharedPrefix.length).toBeGreaterThan(10_500);
    expect(sharedPrefix.length).toBeLessThan(50_000);

    const docAText = `${sharedPrefix} appendix effective 2025-01-15 invoice inv-2025-101 retainer $1,200.00`;
    const docBText = `${sharedPrefix} appendix effective 2025-07-01 invoice inv-2025-202 retainer $2,400.00`;

    seedDocument(db, 1, 'Amended Contract A', docAText);
    seedDocument(db, 2, 'Amended Contract B', docBText);

    const result = await runAnalysis(db, { force: true });

    expect(result.candidatePairsFound).toBeGreaterThanOrEqual(1);
    expect(result.groupsCreated).toBe(0);
    expect(db.select().from(duplicateGroup).all()).toHaveLength(0);
    expect(ALGORITHM_VERSION).not.toBe('1.2.0');
  });

  it('bounds Stage 6 discriminative regex scanning at 50,000 characters', async () => {
    setDedupConfig(db, {
      numPermutations: 256,
      numBands: 64,
      similarityThreshold: 0.75,
      confidenceWeightJaccard: 60,
      confidenceWeightFuzzy: 40,
      discriminativePenaltyStrength: 70,
      fuzzySampleSize: 10000,
    });

    const longPrefix = Array.from(
      { length: 700 },
      (_, idx) =>
        `standard archival appendix clause ${idx} governing general archival retention procedures`,
    ).join(' ');
    expect(longPrefix.length).toBeGreaterThan(50_000);

    seedDocument(
      db,
      10,
      'Very Long Doc A',
      `${longPrefix} tail effective 2025-01-15 retainer $1,200.00`,
    );
    seedDocument(
      db,
      11,
      'Very Long Doc B',
      `${longPrefix} tail effective 2025-07-01 retainer $2,400.00`,
    );

    const result = await runAnalysis(db, { force: true });
    expect(result.candidatePairsFound).toBeGreaterThanOrEqual(1);
    expect(result.groupsCreated).toBe(1);
    expect(db.select().from(duplicateGroup).all()[0].discriminativeScore).toBe(1.0);
  });
});
