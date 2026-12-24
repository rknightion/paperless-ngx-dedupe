import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import type Database from 'better-sqlite3';
import { createDatabaseWithHandle, type AppDatabase } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { document, documentContent, documentSignature } from '../../schema/sqlite/documents.js';
import { duplicateGroup, duplicateMember } from '../../schema/sqlite/duplicates.js';
import { runAnalysis } from '../analyze.js';
import { setDedupConfig } from '../config.js';
import { MinHash } from '../minhash.js';
import { textToShingles } from '../shingles.js';

class TestCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TestCancelledError';
  }
}

function seedDocument(
  db: AppDatabase,
  paperlessId: number,
  title: string,
  text: string | null,
  opts?: { processingStatus?: string; wordCount?: number },
): string {
  const now = new Date().toISOString();
  const row = db
    .insert(document)
    .values({
      paperlessId,
      title,
      processingStatus: opts?.processingStatus ?? 'pending',
      syncedAt: now,
    })
    .returning({ id: document.id })
    .get();

  if (text !== null) {
    const words = text.split(/\s+/).filter((w) => w.length > 0);
    db.insert(documentContent)
      .values({
        documentId: row.id,
        normalizedText: text,
        wordCount: opts?.wordCount ?? words.length,
      })
      .run();
  }

  return row.id;
}

function uniqueWords(seed: number, count = 40): string {
  return Array.from({ length: count }, (_, idx) => `topic${seed}term${idx}`).join(' ');
}

function countSqlStatements(sqlite: Database.Database) {
  const counts = {
    contentSelects: 0,
    signatureWrites: 0,
    memberSelects: 0,
    groupWrites: 0,
  };
  const originalPrepare = sqlite.prepare.bind(sqlite);
  sqlite.prepare = ((sql: string, ...rest: unknown[]) => {
    const stmt = originalPrepare(sql, ...(rest as [])) as Database.Statement;
    const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    const record = () => {
      if (normalized.startsWith('select') && normalized.includes('from "document_content"')) {
        counts.contentSelects++;
      } else if (normalized.includes('into "document_signature"')) {
        counts.signatureWrites++;
      } else if (
        normalized.startsWith('select') &&
        normalized.includes('from "duplicate_member"')
      ) {
        counts.memberSelects++;
      } else if (
        normalized.includes('"duplicate_group"') ||
        normalized.includes('"duplicate_member"')
      ) {
        if (!normalized.startsWith('select')) {
          counts.groupWrites++;
        }
      }
    };
    for (const method of ['run', 'get', 'all'] as const) {
      const originalMethod = stmt[method].bind(stmt) as (...args: unknown[]) => unknown;
      (stmt[method] as unknown) = (...args: unknown[]) => {
        record();
        return originalMethod(...args);
      };
    }
    return stmt;
  }) as typeof sqlite.prepare;

  return {
    counts,
    restore: () => {
      sqlite.prepare = originalPrepare;
    },
  };
}

let db: AppDatabase;
let sqlite: Database.Database;

beforeEach(async () => {
  const handle = createDatabaseWithHandle(':memory:');
  db = handle.db;
  sqlite = handle.sqlite;
  await migrateDatabase(sqlite);
});

describe('runAnalysis batching and cancellation', () => {
  it('batches content reads, signature writes, and bulk-loads group members in O(batches) queries', async () => {
    setDedupConfig(db, {
      numPermutations: 64,
      numBands: 32,
      similarityThreshold: 0.8,
      confidenceWeightJaccard: 100,
      confidenceWeightFuzzy: 0,
      discriminativePenaltyStrength: 0,
    });

    // Seed 65 duplicate pairs (130 docs -> 65 groups) plus 20 unique docs = 150 docs.
    const pairDocIds: [string, string][] = [];
    for (let g = 0; g < 65; g++) {
      const sharedText = uniqueWords(g + 1, 35);
      const idA = seedDocument(db, g * 2 + 1, `Pair ${g} A`, sharedText);
      const idB = seedDocument(db, g * 2 + 2, `Pair ${g} B`, sharedText);
      pairDocIds.push([idA, idB]);
    }
    for (let u = 0; u < 20; u++) {
      seedDocument(db, 1000 + u, `Unique ${u}`, uniqueWords(5000 + u, 35));
    }

    // First run populates 150 signatures and 65 duplicate groups in bounded batches.
    const initialSpy = countSqlStatements(sqlite);
    let initial;
    try {
      initial = await runAnalysis(db, { force: true });
    } finally {
      initialSpy.restore();
    }
    expect(initial.signaturesGenerated).toBe(150);
    expect(initial.groupsCreated).toBe(65);
    expect(initialSpy.counts.contentSelects).toBeGreaterThan(0);
    expect(initialSpy.counts.contentSelects).toBeLessThanOrEqual(6);
    expect(initialSpy.counts.signatureWrites).toBeGreaterThan(0);
    expect(initialSpy.counts.signatureWrites).toBeLessThanOrEqual(6);
    expect(initialSpy.counts.memberSelects).toBe(0);
    expect(initialSpy.counts.groupWrites).toBeGreaterThan(0);
    expect(initialSpy.counts.groupWrites).toBeLessThanOrEqual(6);

    // Add one empty duplicate_group row (0 members) to ensure bulk member load handles empty sets.
    const now = new Date().toISOString();
    db.insert(duplicateGroup)
      .values({
        id: 'empty-group-edge',
        confidenceScore: 0.9,
        algorithmVersion: 'test',
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Force-rerun with SQL instrumentation to verify O(batches) reads/writes and 1 member query.
    const spy = countSqlStatements(sqlite);
    let rerun;
    try {
      rerun = await runAnalysis(db, { force: true });
    } finally {
      spy.restore();
    }

    // 150 docs in bounded batches (not 150 per-doc queries) and 1 bulk duplicate_member SELECT (not 66).
    expect(spy.counts.contentSelects).toBeGreaterThan(0);
    expect(spy.counts.contentSelects).toBeLessThanOrEqual(6);
    expect(spy.counts.signatureWrites).toBeGreaterThan(0);
    expect(spy.counts.signatureWrites).toBeLessThanOrEqual(6);
    expect(spy.counts.memberSelects).toBe(1);

    expect(rerun.signaturesGenerated).toBe(150);
    expect(rerun.groupsUpdated).toBe(65);
    expect(rerun.groupsCreated).toBe(0);
    expect(rerun.groupsRemoved).toBe(0);

    // Verify stored signatures match direct MinHash computation and groups retain their members.
    const sampleId = pairDocIds[0][0];
    const sigRow = db
      .select()
      .from(documentSignature)
      .where(eq(documentSignature.documentId, sampleId))
      .get();
    expect(sigRow?.minhashSignature).toBeTruthy();
    const expectedMh = new MinHash(64);
    expectedMh.update(textToShingles(uniqueWords(1, 35), 3, 20)!);
    expect(Buffer.compare(sigRow!.minhashSignature!, expectedMh.serialize())).toBe(0);

    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(66); // 65 active + 1 empty edge row
  });

  it('skips content reads for reused signatures and preserves mixed-batch skip reasons', async () => {
    setDedupConfig(db, {
      numPermutations: 64,
      numBands: 32,
      minWords: 20,
    });

    const reusableIds: string[] = [];
    for (let i = 0; i < 60; i++) {
      reusableIds.push(seedDocument(db, i + 1, `Reusable ${i}`, uniqueWords(i + 1, 35)));
    }
    const first = await runAnalysis(db);
    expect(first.signaturesGenerated).toBe(60);

    // Mark reusable docs pending again (simulating re-run with existing signatures) + add mixed edge docs.
    for (const id of reusableIds) {
      db.update(document).set({ processingStatus: 'pending' }).where(eq(document.id, id)).run();
    }
    seedDocument(db, 500, 'No Content', null);
    seedDocument(db, 501, 'Too Short', 'short text five words only', { wordCount: 5 });
    const newValidId = seedDocument(db, 502, 'New Valid', uniqueWords(999, 35));

    const spy = countSqlStatements(sqlite);
    let second;
    try {
      second = await runAnalysis(db);
    } finally {
      spy.restore();
    }

    expect(second.signaturesReused).toBe(60);
    expect(second.signaturesGenerated).toBe(1);
    expect(second.documentsAnalyzed).toBe(61);
    expect(second.documentsSkipped).toBe(2);
    expect(second.skipReasons).toEqual({
      excludedByTag: 0,
      noContent: 1,
      tooShort: 1,
      shinglesFailed: 0,
    });
    // Only the batch containing the 3 non-reused docs queried document_content and wrote 1 signature.
    expect(spy.counts.contentSelects).toBe(1);
    expect(spy.counts.signatureWrites).toBe(1);
    expect(spy.counts.memberSelects).toBe(0);

    const newSig = db
      .select()
      .from(documentSignature)
      .where(eq(documentSignature.documentId, newValidId))
      .get();
    expect(newSig).toBeDefined();
  });

  it('honours cancellation at signature batch boundaries and resumes cleanly with signature reuse', async () => {
    setDedupConfig(db, {
      numPermutations: 64,
      numBands: 32,
    });

    for (let i = 0; i < 120; i++) {
      seedDocument(db, i + 1, `Doc ${i + 1}`, uniqueWords(i + 1, 35));
    }

    // Cancel on the first signature batch boundary after the first batch commits.
    let signatureBatchProgressCount = 0;
    await expect(
      runAnalysis(db, {
        onProgress: async (_progress, message) => {
          if (message?.startsWith('Processing signatures:')) {
            signatureBatchProgressCount++;
            if (signatureBatchProgressCount === 1) {
              throw new TestCancelledError('Cancelled after first signature batch');
            }
          }
        },
      }),
    ).rejects.toThrow(TestCancelledError);

    // First batch was committed, remaining batches were not processed, and docs remain pending.
    const persistedAfterCancel = db.select().from(documentSignature).all();
    expect(persistedAfterCancel.length).toBeGreaterThan(0);
    expect(persistedAfterCancel.length).toBeLessThan(120);

    const completedDocsAfterCancel = db
      .select()
      .from(document)
      .where(eq(document.processingStatus, 'completed'))
      .all();
    expect(completedDocsAfterCancel).toHaveLength(0);

    // Resuming reuses the committed first batch and generates the remaining signatures.
    const resumed = await runAnalysis(db);
    expect(resumed.signaturesReused).toBe(persistedAfterCancel.length);
    expect(resumed.signaturesGenerated).toBe(120 - persistedAfterCancel.length);
    expect(resumed.documentsAnalyzed).toBe(120);

    const allCompleted = db
      .select()
      .from(document)
      .where(eq(document.processingStatus, 'completed'))
      .all();
    expect(allCompleted).toHaveLength(120);
  });

  it('honours cancellation at group persistence batch boundaries without partial groups', async () => {
    setDedupConfig(db, {
      numPermutations: 64,
      numBands: 32,
      similarityThreshold: 0.8,
      confidenceWeightJaccard: 100,
      confidenceWeightFuzzy: 0,
      discriminativePenaltyStrength: 0,
      primaryStrategy: 'most_text',
    });

    // Seed 75 distinct duplicate pairs so Stage 8 spans multiple group persistence batches.
    for (let g = 0; g < 75; g++) {
      const text = uniqueWords(g + 1, 35);
      seedDocument(db, g * 2 + 1, `Group ${g} A`, text);
      seedDocument(db, g * 2 + 2, `Group ${g} B`, text);
    }

    let groupBatchCalls = 0;
    await expect(
      runAnalysis(db, {
        onProgress: async (_progress, message) => {
          if (message?.startsWith('Writing group batches:')) {
            groupBatchCalls++;
            if (groupBatchCalls === 1) {
              throw new TestCancelledError('Cancelled after first group batch');
            }
          }
        },
      }),
    ).rejects.toThrow(TestCancelledError);

    // First group batch committed atomically with both members per group; second batch did not run.
    const partialGroups = db.select().from(duplicateGroup).all();
    const partialMembers = db.select().from(duplicateMember).all();
    expect(partialGroups.length).toBeGreaterThan(0);
    expect(partialGroups.length).toBeLessThan(75);
    expect(partialMembers).toHaveLength(partialGroups.length * 2);

    // Status update (Stage 9) did not run after cancellation.
    expect(
      db.select().from(document).where(eq(document.processingStatus, 'completed')).all(),
    ).toHaveLength(0);

    // Re-running completes all 75 groups, updating already-persisted ones and creating the rest.
    const resumed = await runAnalysis(db);
    expect(resumed.groupsUpdated).toBe(partialGroups.length);
    expect(resumed.groupsCreated).toBe(75 - partialGroups.length);
    expect(db.select().from(duplicateGroup).all()).toHaveLength(75);
    expect(db.select().from(duplicateMember).all()).toHaveLength(150);
  });

  it('deletes stale groups in bounded batches and honours cancellation between deletion batches', async () => {
    setDedupConfig(db, {
      numPermutations: 64,
      numBands: 32,
      similarityThreshold: 0.8,
      confidenceWeightJaccard: 100,
      confidenceWeightFuzzy: 0,
      discriminativePenaltyStrength: 0,
    });

    const secondIds: string[] = [];
    for (let g = 0; g < 65; g++) {
      const text = uniqueWords(g + 1, 35);
      seedDocument(db, g * 2 + 1, `Pair ${g} A`, text);
      secondIds.push(seedDocument(db, g * 2 + 2, `Pair ${g} B`, text));
    }
    const initial = await runAnalysis(db);
    expect(initial.groupsCreated).toBe(65);

    // Diverge the second doc in each pair so all 65 pending groups become stale.
    for (let g = 0; g < 65; g++) {
      const newText = uniqueWords(10_000 + g, 35);
      db.update(documentContent)
        .set({ normalizedText: newText, wordCount: 35 })
        .where(eq(documentContent.documentId, secondIds[g]))
        .run();
    }

    // Cancel after the first stale-group deletion batch.
    let deleteBatchCalls = 0;
    await expect(
      runAnalysis(db, {
        force: true,
        onProgress: async (_progress, message) => {
          if (message?.startsWith('Writing group batches:')) {
            deleteBatchCalls++;
            if (deleteBatchCalls === 1) {
              throw new TestCancelledError('Cancelled after first stale deletion batch');
            }
          }
        },
      }),
    ).rejects.toThrow(TestCancelledError);

    const remainingAfterCancel = db.select().from(duplicateGroup).all();
    expect(remainingAfterCancel.length).toBeGreaterThan(0);
    expect(remainingAfterCancel.length).toBeLessThan(65);

    // Resuming deletes the remaining stale groups in bounded SQL statements.
    const spy = countSqlStatements(sqlite);
    let resumed;
    try {
      resumed = await runAnalysis(db, { force: true });
    } finally {
      spy.restore();
    }

    expect(resumed.groupsRemoved).toBe(remainingAfterCancel.length);
    expect(db.select().from(duplicateGroup).all()).toHaveLength(0);
    expect(db.select().from(duplicateMember).all()).toHaveLength(0);
    expect(spy.counts.groupWrites).toBeLessThanOrEqual(4);
  });

  it('commits replacement groups atomically with their stale predecessors across Stage 8 batch boundaries', async () => {
    setDedupConfig(db, {
      numPermutations: 64,
      numBands: 64,
      similarityThreshold: 0.95,
      confidenceWeightJaccard: 100,
      confidenceWeightFuzzy: 0,
      discriminativePenaltyStrength: 0,
    });

    // Seed 60 identical pairs plus a 3rd near-duplicate doc for pair 0 that only matches after lowering threshold.
    const pair0BaseWords = Array.from({ length: 40 }, (_, idx) => `topic1term${idx}`);
    const pair0DocA = seedDocument(db, 1, 'Pair 0 A', pair0BaseWords.join(' '));
    const pair0DocB = seedDocument(db, 2, 'Pair 0 B', pair0BaseWords.join(' '));
    const pair0ExpandedText = pair0BaseWords
      .map((word, idx) => (idx < 3 ? `variant${idx}` : word))
      .join(' ');
    const pair0DocC = seedDocument(db, 3, 'Pair 0 C', pair0ExpandedText);

    for (let g = 1; g < 60; g++) {
      const text = uniqueWords(g + 100, 40);
      seedDocument(db, g * 2 + 10, `Pair ${g} A`, text);
      seedDocument(db, g * 2 + 11, `Pair ${g} B`, text);
    }

    const initial = await runAnalysis(db);
    expect(initial.groupsCreated).toBe(60);

    const oldPair0Member = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.documentId, pair0DocA))
      .get()!;
    const oldPair0GroupId = oldPair0Member.groupId;

    // Lower similarity threshold so forced rebuild expands {pair0DocA, pair0DocB} into {pair0DocA, pair0DocB, pair0DocC}.
    setDedupConfig(db, { similarityThreshold: 0.7 });

    let cancelledAfterReplacement = false;
    await expect(
      runAnalysis(db, {
        force: true,
        onProgress: async (_progress, message) => {
          if (message?.startsWith('Writing group batches:')) {
            const cMembership = db
              .select()
              .from(duplicateMember)
              .where(eq(duplicateMember.documentId, pair0DocC))
              .all();
            if (cMembership.length > 0) {
              cancelledAfterReplacement = true;
              throw new TestCancelledError('Cancelled right after replacement group batch');
            }
          }
        },
      }),
    ).rejects.toThrow(TestCancelledError);

    expect(cancelledAfterReplacement).toBe(true);

    // Replacement group is committed and its stale predecessor is already deleted in the same transaction.
    const oldPredecessor = db
      .select()
      .from(duplicateGroup)
      .where(eq(duplicateGroup.id, oldPair0GroupId))
      .get();
    expect(oldPredecessor).toBeUndefined();

    const aMemberships = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.documentId, pair0DocA))
      .all();
    const bMemberships = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.documentId, pair0DocB))
      .all();
    const cMemberships = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.documentId, pair0DocC))
      .all();

    expect(aMemberships).toHaveLength(1);
    expect(bMemberships).toHaveLength(1);
    expect(cMemberships).toHaveLength(1);
    expect(aMemberships[0].groupId).toBe(cMemberships[0].groupId);
    expect(bMemberships[0].groupId).toBe(cMemberships[0].groupId);
  });
});
