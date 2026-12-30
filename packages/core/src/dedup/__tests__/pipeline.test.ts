import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createDatabaseWithHandle } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import type { AppDatabase } from '../../db/client.js';
import { document, documentContent, documentSignature } from '../../schema/sqlite/documents.js';
import { duplicateGroup, duplicateMember } from '../../schema/sqlite/duplicates.js';
import { appConfig } from '../../schema/sqlite/app.js';
import { eq } from 'drizzle-orm';
import { normalizeText } from '../../sync/normalize.js';
import { setGroupStatus, removeMemberFromGroup } from '../../queries/duplicates.js';
import { loadSuppressedPairSet, recordPairDecisions } from '../pair-decisions.js';
import { runAnalysis } from '../analyze.js';
import { checkAnalysisStaleness } from '../analysis-hash.js';
import { setDedupConfig } from '../config.js';
import { findSimilarDocuments } from '../lookup.js';
import { LSHIndex } from '../lsh.js';
import { MinHash } from '../minhash.js';
import { textToShingles } from '../shingles.js';
import { ALGORITHM_VERSION, DEFAULT_DEDUP_CONFIG } from '../types.js';

let db: AppDatabase;

beforeEach(async () => {
  const handle = createDatabaseWithHandle(':memory:');
  db = handle.db;
  await migrateDatabase(handle.sqlite);
});

function seedDocument(
  db: AppDatabase,
  paperlessId: number,
  title: string,
  text: string,
  opts?: { processingStatus?: string },
): string {
  const now = new Date().toISOString();
  const words = text.split(/\s+/).filter((w) => w.length > 0);

  const result = db
    .insert(document)
    .values({
      paperlessId,
      title,
      processingStatus: opts?.processingStatus ?? 'pending',
      syncedAt: now,
    })
    .returning({ id: document.id })
    .get();

  db.insert(documentContent)
    .values({
      documentId: result.id,
      normalizedText: text,
      wordCount: words.length,
    })
    .run();

  return result.id;
}

// Generate a long text with many words to exceed minWords threshold
function generateText(basePhrase: string, repetitions: number): string {
  const words: string[] = [];
  for (let i = 0; i < repetitions; i++) {
    words.push(`${basePhrase} section ${i}`);
  }
  return words.join(' ');
}

describe('runAnalysis pipeline', () => {
  it('connects a 60-document template cluster while skipping redundant scoring', async () => {
    const ids = Array.from({ length: 60 }, (_, i) =>
      seedDocument(
        db,
        i + 1,
        `Synthetic template ${i}`,
        generateText('synthetic invoice services payment terms monthly statement', 30) +
          ` variant${i}`,
      ),
    );
    const result = await runAnalysis(db, { force: true });
    const signatures = db
      .select()
      .from(documentSignature)
      .all()
      .map((row) => {
        const bytes = row.minhashSignature!;
        return new Uint32Array(
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        );
      });
    let passingFilter = 0;
    for (let i = 0; i < signatures.length; i++) {
      for (let j = i + 1; j < signatures.length; j++) {
        if (MinHash.jaccardFromArrays(signatures[i], signatures[j]) >= 0.75 * 0.8) passingFilter++;
      }
    }
    expect(passingFilter).toBe(1770);
    expect(result.candidatePairsScored + result.candidatePairsSkippedConnected).toBe(passingFilter);
    expect(result.candidatePairsSkippedConnected).toBeGreaterThan(1000);
    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(1);
    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, groups[0].id))
      .all();
    expect(members.map((member) => member.documentId).sort()).toEqual(ids.sort());
  });

  it('counts all template candidates without retaining below-filter pair keys', async () => {
    setDedupConfig(db, {
      numPermutations: 64,
      numBands: 64,
      similarityThreshold: 0.8,
      confidenceWeightJaccard: 100,
      confidenceWeightFuzzy: 0,
      discriminativePenaltyStrength: 0,
    });
    for (let i = 0; i < 400; i++) {
      const changed = i < 300 ? 16 : 120;
      const text = Array.from({ length: 400 }, (_, word) =>
        word < changed ? `variant${i}word${word}` : `templateword${word}`,
      ).join(' ');
      seedDocument(db, i + 1, `Template ${i}`, text);
    }
    let searching = false;
    let retainedPairKeys = 0;
    const originalSet = Map.prototype.set;
    const spy = vi.spyOn(Map.prototype, 'set').mockImplementation(function (
      this: Map<unknown, unknown>,
      key,
      value,
    ) {
      if (searching && typeof key === 'string' && /^[A-Za-z0-9_-]+\|[A-Za-z0-9_-]+$/.test(key))
        retainedPairKeys++;
      return originalSet.call(this, key, value);
    });
    let result;
    try {
      result = await runAnalysis(db, {
        force: true,
        onProgress: async (_progress, message) => {
          if (message === 'Finding candidate pairs...') searching = true;
          if (message === 'Scoring candidate pairs...') searching = false;
        },
      });
    } finally {
      spy.mockRestore();
    }
    const index = new LSHIndex(64, 64);
    const signatures = new Map<string, Uint32Array>();
    for (const row of db.select().from(documentSignature).all()) {
      const bytes = row.minhashSignature!;
      const signature = new Uint32Array(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      );
      signatures.set(row.documentId, signature);
      index.insert(row.documentId, signature);
    }
    let count = 0;
    let passingFilter = 0;
    for (const [id, signature] of signatures) {
      for (const candidate of index.getCandidates(signature)) {
        if (candidate <= id) continue;
        count++;
        if (MinHash.jaccardFromArrays(signature, signatures.get(candidate)!) >= 0.8 * 0.8)
          passingFilter++;
      }
    }
    expect(passingFilter).toBeGreaterThan(0);
    expect(passingFilter).toBeLessThan(count);
    expect(result.candidatePairsFound).toBe(count);
    expect(retainedPairKeys).toBe(0);
  }, 30_000);

  it('preserves candidate counts and group scores when incremental closure expands backwards', async () => {
    const text = (offset: number) =>
      Array.from({ length: 400 }, (_, i) => `word${(i + offset).toString(36)}`).join(' ');
    const ids = [0, 40, 80].map((offset, i) =>
      seedDocument(db, i + 1, `Document ${i + 1}`, text(offset)),
    );
    const forced = await runAnalysis(db, { force: true });
    const snapshot = () =>
      db
        .select()
        .from(duplicateGroup)
        .all()
        .map((group) => ({
          members: db
            .select()
            .from(duplicateMember)
            .where(eq(duplicateMember.groupId, group.id))
            .all()
            .map((member) => member.documentId)
            .sort(),
          confidenceScore: group.confidenceScore,
          jaccardSimilarity: group.jaccardSimilarity,
          fuzzyTextRatio: group.fuzzyTextRatio,
          status: group.status,
        }));
    const expected = snapshot();
    expect(expected).toHaveLength(1);
    expect(expected[0].members).toEqual([...ids].sort());
    db.update(document)
      .set({ processingStatus: 'pending' })
      .where(eq(document.id, [...ids].sort().at(-1)!))
      .run();
    const incremental = await runAnalysis(db);
    expect(incremental.candidatePairsFound).toBe(forced.candidatePairsFound);
    expect(incremental.candidatePairsScored).toBe(forced.candidatePairsScored);
    expect(snapshot()).toEqual(expected);
    await runAnalysis(db, { force: true });
    expect(snapshot()).toEqual(expected);
  });

  it('should return zeroed result for empty database', async () => {
    const result = await runAnalysis(db);

    expect(result.totalDocuments).toBe(0);
    expect(result.documentsAnalyzed).toBe(0);
    expect(result.signaturesGenerated).toBe(0);
    expect(result.candidatePairsFound).toBe(0);
    expect(result.groupsCreated).toBe(0);
    expect(result.groupsUpdated).toBe(0);
    expect(result.groupsRemoved).toBe(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('should skip documents with fewer than minWords words', async () => {
    // Default minWords is 20, seed a doc with only 5 words
    seedDocument(db, 1, 'Short Doc', 'only five words here total');

    const result = await runAnalysis(db);

    expect(result.totalDocuments).toBe(1);
    expect(result.signaturesGenerated).toBe(0);

    // No signatures should exist
    const sigs = db.select().from(documentSignature).all();
    expect(sigs).toHaveLength(0);
  });

  it('should detect two identical documents as duplicates', async () => {
    const text = generateText('the quick brown fox jumps over the lazy dog', 10);

    seedDocument(db, 1, 'Document A', text);
    seedDocument(db, 2, 'Document B', text);

    const result = await runAnalysis(db);

    expect(result.totalDocuments).toBe(2);
    expect(result.signaturesGenerated).toBe(2);
    expect(result.candidatePairsFound).toBeGreaterThanOrEqual(1);
    expect(result.groupsCreated).toBe(1);

    // Verify group structure
    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(1);
    expect(groups[0].confidenceScore).toBeGreaterThan(0.5);

    const members = db.select().from(duplicateMember).all();
    expect(members).toHaveLength(2);

    // Primary should be the one with lowest paperlessId
    const primary = members.find((m) => m.isPrimary);
    expect(primary).toBeDefined();
    const primaryDoc = db.select().from(document).where(eq(document.id, primary!.documentId)).get();
    expect(primaryDoc?.paperlessId).toBe(1);
  });

  it.each([
    {
      language: 'Japanese',
      text:
        'この資料は試験用の文書保管手順を説明するために作成した見本です。' +
        '作業を始める前に、棚の封筒と点検表が揃っていることを確認してください。' +
        '記録用の紙は青い箱に入れ、湿気を避けて風通しのよい場所に保管します。' +
        '利用した資料は元の順番に戻し、破損や不足があれば別の用紙に記入します。' +
        '作業が終わったら窓を閉め、机の上に残った備品を片付けてください。',
      ocrError: ['記録', '記緑'],
    },
    {
      language: 'Chinese',
      text:
        '这份说明是测试用的资料保管流程样本，供整理虚构档案时参考。' +
        '每次开始作业之前，请先检查架子上的信封与登记表是否齐全。' +
        '请将用来记录的纸张放入蓝色盒子，并将盒子存放在干燥通风的地方。' +
        '使用完毕后，应当按照原来的顺序放回资料，如有缺损则在另一张表上注明。' +
        '结束检查以后，请关闭窗户，把遗留在桌面上的用品放回收纳柜。',
      ocrError: ['记录', '记绿'],
    },
  ])('script-aware deduplication groups exact and OCR copies in $language', async (fixture) => {
    const raw = fixture.text;
    const ocr = raw.replace(fixture.ocrError[0], fixture.ocrError[1]);
    const canonical = raw.normalize('NFKC');
    const contentHash = createHash('sha256').update(canonical).digest('hex');
    const now = '2026-01-01T00:00:00.000Z';
    db.insert(appConfig)
      .values({ key: 'dedup.normalizationVersion', value: '2', updatedAt: now })
      .run();

    // The old normaliser counted each unspaced document as one word and analysis skipped it.
    const exactIds = [1, 2].map((paperlessId) => {
      const id = seedDocument(db, paperlessId, 'Stored copy', canonical, {
        processingStatus: 'skipped',
      });
      db.update(documentContent)
        .set({ fullText: raw, contentHash })
        .where(eq(documentContent.documentId, id))
        .run();
      return id;
    });
    const ocrId = seedDocument(db, 3, 'New OCR copy', ocr);
    db.update(documentContent)
      .set({ fullText: ocr, ...normalizeText(ocr) })
      .where(eq(documentContent.documentId, ocrId))
      .run();

    const result = await runAnalysis(db);
    expect(result.groupsCreated).toBe(1);
    expect(result.signaturesGenerated).toBe(3);
    expect(
      db
        .select({ id: duplicateMember.documentId })
        .from(duplicateMember)
        .all()
        .map(({ id }) => id)
        .sort(),
    ).toEqual([...exactIds, ocrId].sort());

    for (const id of exactIds) {
      const row = db.select().from(documentContent).where(eq(documentContent.documentId, id)).get();
      expect(row?.wordCount).toBeGreaterThan(20);
      expect(row?.normalizedText).toBe(canonical);
      expect(row?.contentHash).toBe(contentHash);
    }

    // Lookup must build the same signature from pasted text that analysis wrote to storage.
    const lookup = findSimilarDocuments(db, { text: raw });
    expect(lookup.data.map(({ paperlessId }) => paperlessId)).toEqual([1, 2, 3]);
    expect(lookup.data.slice(0, 2).map(({ jaccard }) => jaccard)).toEqual([1, 1]);
    expect(lookup.data[2].jaccard).toBeLessThan(1);
  });

  it('should detect three transitively similar documents as one group', async () => {
    // A and B are similar, B and C are similar, A and C might not directly match but should be grouped
    const baseText = generateText('invoice for services rendered payment due immediately', 10);
    const textA = baseText;
    const textB = baseText + ' additional notes for variant b';
    const textC = baseText + ' extra details for version c';

    seedDocument(db, 1, 'Invoice A', textA);
    seedDocument(db, 2, 'Invoice B', textB);
    seedDocument(db, 3, 'Invoice C', textC);

    const result = await runAnalysis(db);

    expect(result.totalDocuments).toBe(3);
    expect(result.signaturesGenerated).toBe(3);

    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(1);

    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, groups[0].id))
      .all();
    expect(members).toHaveLength(3);
  });

  it('should not group very different documents', async () => {
    const textA = generateText('the quick brown fox jumps over the lazy dog near the river', 10);
    const textB = generateText(
      'quantum physics explains the fundamental nature of particles and waves',
      10,
    );

    seedDocument(db, 1, 'Fox Story', textA);
    seedDocument(db, 2, 'Physics Paper', textB);

    const result = await runAnalysis(db);

    expect(result.totalDocuments).toBe(2);
    expect(result.groupsCreated).toBe(0);

    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(0);
  });

  it('keeps every member of a chained group when one member changes', async () => {
    const text = (offset: number) =>
      Array.from({ length: 400 }, (_, i) => `word${(i + offset).toString(36)}`).join(' ');
    const ids = [0, 40, 80].map((offset, i) =>
      seedDocument(db, i + 1, `Document ${i + 1}`, text(offset)),
    );
    await runAnalysis(db);
    const members = () =>
      db
        .select()
        .from(duplicateGroup)
        .all()
        .map((group) =>
          db
            .select()
            .from(duplicateMember)
            .where(eq(duplicateMember.groupId, group.id))
            .all()
            .map((member) => member.documentId)
            .sort(),
        )
        .sort();
    expect(members()).toEqual([[...ids].sort()]);
    db.update(document).set({ processingStatus: 'pending' }).where(eq(document.id, ids[2])).run();
    await runAnalysis(db);
    expect(members()).toEqual([[...ids].sort()]);
    const incremental = members();
    await runAnalysis(db, { force: true });
    expect(members()).toEqual(incremental);
  });

  it('merges a new document into an existing group instead of creating an overlapping one', async () => {
    const text = (offset: number) =>
      Array.from({ length: 400 }, (_, i) => `word${(i + offset).toString(36)}`).join(' ');
    const ids = [0, 40].map((offset, i) =>
      seedDocument(db, i + 1, `Document ${i + 1}`, text(offset)),
    );
    await runAnalysis(db);
    ids.push(seedDocument(db, 3, 'Document 3', text(80)));
    const members = () =>
      db
        .select()
        .from(duplicateGroup)
        .all()
        .map((group) =>
          db
            .select()
            .from(duplicateMember)
            .where(eq(duplicateMember.groupId, group.id))
            .all()
            .map((member) => member.documentId)
            .sort(),
        )
        .sort();
    await runAnalysis(db);
    expect(members()).toEqual([[...ids].sort()]);
    const incremental = members();
    await runAnalysis(db, { force: true });
    expect(members()).toEqual(incremental);
  });

  it.each(['false_positive', 'ignored'] as const)(
    'preserves a %s group during incremental analysis',
    async (status) => {
      const text = generateText('synthetic repeated document content for analysis', 20);
      const ids = [1, 2].map((id) => seedDocument(db, id, `Document ${id}`, text));
      await runAnalysis(db);
      const group = db.select().from(duplicateGroup).get()!;
      db.update(duplicateGroup).set({ status }).where(eq(duplicateGroup.id, group.id)).run();
      const before = db
        .select()
        .from(duplicateMember)
        .where(eq(duplicateMember.groupId, group.id))
        .all();
      db.update(document).set({ processingStatus: 'pending' }).where(eq(document.id, ids[0])).run();
      await runAnalysis(db);
      expect(
        db.select().from(duplicateGroup).where(eq(duplicateGroup.id, group.id)).get()?.status,
      ).toBe(status);
      expect(
        db.select().from(duplicateMember).where(eq(duplicateMember.groupId, group.id)).all(),
      ).toEqual(before);
    },
  );

  it('should reuse existing signatures in incremental mode', async () => {
    const text1 = generateText('the quick brown fox jumps over the lazy dog near the river', 10);
    const text2 = generateText('the quick brown fox jumps over the lazy dog near the river', 10);

    seedDocument(db, 1, 'Doc 1', text1);
    seedDocument(db, 2, 'Doc 2', text2);

    // First run
    const result1 = await runAnalysis(db);
    expect(result1.signaturesGenerated).toBe(2);
    expect(result1.signaturesReused).toBe(0);

    // Add a new pending document
    seedDocument(
      db,
      3,
      'Doc 3',
      generateText('completely different document about space travel exploration', 10),
    );

    // Second run (incremental - only pending docs)
    const result2 = await runAnalysis(db);
    expect(result2.signaturesGenerated).toBe(1); // only the new one
    expect(result2.signaturesReused).toBe(0); // docs 1 and 2 are 'completed', not in pending set
  });

  it.each([
    { setting: 'ngramSize', next: { ngramSize: 5 }, status: 'ignored' },
    { setting: 'numPermutations', next: { numPermutations: 128 }, status: 'false_positive' },
  ] as const)(
    'rebuilds signatures after a $setting change on an incremental request',
    async ({ next, status }) => {
      const base = { ngramSize: 3, numPermutations: 256, numBands: 16, minWords: 12 };
      setDedupConfig(db, { ...base, excludedTagNames: ['skip'] });
      const reviewedText = generateText('synthetic invoice payment monthly services', 12);
      const newMatchText = generateText('fictional astronomy telescope observation schedule', 12);
      const reviewedIds = [1, 2].map((id) => seedDocument(db, id, 'Invoice', reviewedText));
      const oldMatchId = seedDocument(db, 3, 'Observation', newMatchText);
      const excludedText = generateText('alternate mineral composition laboratory notes', 12);
      const excludedId = seedDocument(db, 4, 'To exclude', excludedText);

      expect((await runAnalysis(db)).isFullRebuild).toBe(false);
      const reviewedGroup = db.select().from(duplicateGroup).get()!;
      expect(setGroupStatus(db, reviewedGroup.id, status)).toBe(true);
      const newMatchId = seedDocument(db, 5, 'Observation copy', newMatchText);
      db.update(document).set({ tagsJson: '["skip"]' }).where(eq(document.id, excludedId)).run();
      setDedupConfig(db, next);
      expect(checkAnalysisStaleness(db).isStale).toBe(true);

      const rebuilt = await runAnalysis(db, { force: false });
      expect(rebuilt.isFullRebuild, 'changed settings require a full rebuild').toBe(true);
      expect(rebuilt.signaturesGenerated).toBe(4);
      expect(rebuilt.signaturesReused).toBe(0);

      const { ngramSize, numPermutations, minWords } = { ...base, ...next };
      const expectedSignatures = [
        ...reviewedIds.map((id) => [id, reviewedText] as const),
        [oldMatchId, newMatchText] as const,
        [newMatchId, newMatchText] as const,
      ].map(([id, text]) => {
        const minhash = new MinHash(numPermutations);
        minhash.update(textToShingles(text, ngramSize, minWords)!);
        return { documentId: id, numPermutations, minhashSignature: minhash.serialize() };
      });
      expect(
        db
          .select({
            documentId: documentSignature.documentId,
            numPermutations: documentSignature.numPermutations,
            minhashSignature: documentSignature.minhashSignature,
          })
          .from(documentSignature)
          .all(),
      ).toEqual(expect.arrayContaining(expectedSignatures));
      expect(
        db
          .select()
          .from(documentSignature)
          .where(eq(documentSignature.documentId, excludedId))
          .get(),
      ).toBeUndefined();

      expect(
        db.select().from(duplicateGroup).where(eq(duplicateGroup.id, reviewedGroup.id)).get()
          ?.status,
      ).toBe(status);
      const pendingGroups = db
        .select()
        .from(duplicateGroup)
        .where(eq(duplicateGroup.status, 'pending'))
        .all();
      expect(pendingGroups).toHaveLength(1);
      const members = db
        .select()
        .from(duplicateMember)
        .where(eq(duplicateMember.groupId, pendingGroups[0].id))
        .all();
      expect(members.map((member) => member.documentId).sort()).toEqual(
        [oldMatchId, newMatchId].sort(),
      );
      expect(checkAnalysisStaleness(db).isStale).toBe(false);
    },
  );

  it.each(['interrupted first run', 'overwritten legacy hash'])(
    'recovers incompatible signatures after an %s on ordinary analysis',
    async (scenario) => {
      const text = generateText('synthetic invoice payment monthly services', 12);
      setDedupConfig(db, { ngramSize: 2, minWords: 10, numPermutations: 64, numBands: 16 });
      seedDocument(db, 1, 'Original', text);
      if (scenario === 'interrupted first run') {
        await expect(
          runAnalysis(db, {
            onProgress: async (_, message) => {
              if (message?.startsWith('Processing signatures:'))
                throw new Error('First batch written');
            },
          }),
        ).rejects.toThrow('First batch written');
      } else {
        await runAnalysis(db);
      }
      const old = db.select().from(documentSignature).get()!.minhashSignature;
      setDedupConfig(db, { ngramSize: 4 });
      const copy = seedDocument(db, 2, 'Copy', text);
      const current = new MinHash(64);
      current.update(textToShingles(text, 4, 10)!);
      expect(old).not.toEqual(current.serialize());
      if (scenario === 'overwritten legacy hash') {
        db.insert(documentSignature)
          .values({
            documentId: copy,
            algorithmVersion: ALGORITHM_VERSION,
            minhashSignature: current.serialize(),
            numPermutations: 64,
            createdAt: '2026-01-01',
          })
          .run();
        db.update(document).set({ processingStatus: 'completed' }).run();
        db.update(appConfig)
          .set({ value: checkAnalysisStaleness(db).currentHash })
          .where(eq(appConfig.key, 'dedup.lastAnalysisConfigHash'))
          .run();
      }
      expect.soft(findSimilarDocuments(db, { text })).toEqual({ data: [], compared: 0 });
      expect
        .soft(await runAnalysis(db))
        .toMatchObject({ isFullRebuild: true, signaturesGenerated: 2, signaturesReused: 0 });
      expect(
        findSimilarDocuments(db, { text, minSimilarity: 1 }).data.map((row) => row.paperlessId),
      ).toEqual([1, 2]);
      expect(await runAnalysis(db)).toMatchObject({ isFullRebuild: false, signaturesGenerated: 0 });
    },
  );

  it('rebuilds signatures again when settings are reverted after an interrupted rebuild', async () => {
    const base = { ngramSize: 3, numPermutations: 64, numBands: 16, minWords: 12 };
    setDedupConfig(db, base);
    const text = generateText('synthetic invoice payment monthly services', 12);
    seedDocument(db, 1, 'Invoice', text);
    await runAnalysis(db);
    const originalSignature = db.select().from(documentSignature).get()?.minhashSignature;

    seedDocument(db, 2, 'Invoice copy', text);
    setDedupConfig(db, { ngramSize: 5 });
    await expect(
      runAnalysis(db, {
        onProgress: async (_progress, message) => {
          if (message?.startsWith('Processing signatures:'))
            throw new Error('Stop after a signature batch');
        },
      }),
    ).rejects.toThrow('Stop after a signature batch');
    expect(checkAnalysisStaleness(db).isStale).toBe(true);

    setDedupConfig(db, { ngramSize: base.ngramSize });
    expect(checkAnalysisStaleness(db).isStale).toBe(true);
    expect((await runAnalysis(db)).isFullRebuild).toBe(true);
    expect(
      db
        .select({ signature: documentSignature.minhashSignature })
        .from(documentSignature)
        .all()
        .map((row) => row.signature),
    ).toEqual([originalSignature, originalSignature]);
    expect(checkAnalysisStaleness(db).isStale).toBe(false);
  });

  it('should preserve existing groups during incremental analysis with new docs', async () => {
    // Set up two duplicate documents and run initial analysis
    const text = generateText('the quick brown fox jumps over the lazy dog near the river', 10);
    seedDocument(db, 1, 'Doc A', text);
    seedDocument(db, 2, 'Doc B', text);

    const result1 = await runAnalysis(db);
    expect(result1.groupsCreated).toBe(1);
    expect(result1.groupsRemoved).toBe(0);

    // Verify the group exists
    const groupsBefore = db.select().from(duplicateGroup).all();
    expect(groupsBefore).toHaveLength(1);
    expect(groupsBefore[0].status).toBe('pending');

    // Add a completely different document (not a duplicate of anything)
    seedDocument(
      db,
      3,
      'Unrelated Doc',
      generateText('quantum physics explains the fundamental nature of particles and waves', 10),
    );

    // Run incremental analysis (only the new doc is pending)
    const result2 = await runAnalysis(db);

    // The new doc should not form any groups
    expect(result2.groupsCreated).toBe(0);
    // The existing group should NOT be removed
    expect(result2.groupsRemoved).toBe(0);

    // Verify the original group is still intact
    const groupsAfter = db.select().from(duplicateGroup).all();
    expect(groupsAfter).toHaveLength(1);
    expect(groupsAfter[0].id).toBe(groupsBefore[0].id);

    // Verify members are still intact
    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, groupsAfter[0].id))
      .all();
    expect(members).toHaveLength(2);
  });

  it('should remove subsumed group when new doc expands it', async () => {
    // Set up two duplicate documents and run initial analysis
    const text = generateText('the quick brown fox jumps over the lazy dog near the river', 10);
    seedDocument(db, 1, 'Doc A', text);
    seedDocument(db, 2, 'Doc B', text);

    const result1 = await runAnalysis(db);
    expect(result1.groupsCreated).toBe(1);

    const groupsBefore = db.select().from(duplicateGroup).all();
    expect(groupsBefore).toHaveLength(1);

    // Add a third document that is similar to the existing pair
    seedDocument(db, 3, 'Doc C', text + ' with minor variation added');

    // Run incremental analysis
    const result2 = await runAnalysis(db);

    // The old {A, B} group should be subsumed by the new {A, B, C} group
    const groupsAfter = db.select().from(duplicateGroup).all();
    expect(groupsAfter).toHaveLength(1);

    // The new group should have 3 members
    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, groupsAfter[0].id))
      .all();
    expect(members).toHaveLength(3);

    // Old group should have been removed and new one created
    expect(result2.groupsRemoved).toBe(1);
    expect(result2.groupsCreated).toBe(1);
  });

  it('should still delete stale groups when their members are re-analyzed with force', async () => {
    // Set up two duplicate documents and run initial analysis
    const text = generateText('the quick brown fox jumps over the lazy dog near the river', 10);
    seedDocument(db, 1, 'Doc A', text);
    seedDocument(db, 2, 'Doc B', text);

    const result1 = await runAnalysis(db);
    expect(result1.groupsCreated).toBe(1);

    // Change doc B's content so it's no longer a duplicate
    const docB = db.select().from(document).where(eq(document.paperlessId, 2)).get()!;
    db.update(documentContent)
      .set({
        normalizedText: generateText(
          'quantum physics explains the fundamental nature of particles and waves',
          10,
        ),
        wordCount: 100,
      })
      .where(eq(documentContent.documentId, docB.id))
      .run();
    // Delete its signature so it gets regenerated with new content
    db.delete(documentSignature).where(eq(documentSignature.documentId, docB.id)).run();

    // Force re-analysis — all docs are in search scope
    const result2 = await runAnalysis(db, { force: true });

    // The old group should be removed since docs are no longer similar
    expect(result2.groupsRemoved).toBe(1);
    expect(result2.groupsCreated).toBe(0);

    const groupsAfter = db.select().from(duplicateGroup).all();
    expect(groupsAfter).toHaveLength(0);
  });

  it('should regenerate all signatures with force=true', async () => {
    const text = generateText('the quick brown fox jumps over the lazy dog near the river', 10);

    seedDocument(db, 1, 'Doc 1', text);
    seedDocument(db, 2, 'Doc 2', text);

    // First run
    await runAnalysis(db);

    // Force rebuild
    const result2 = await runAnalysis(db, { force: true });
    expect(result2.signaturesGenerated).toBe(2);
    expect(result2.signaturesReused).toBe(0);
  });

  it('should set primary document to the one with lowest paperlessId', async () => {
    const text = generateText('the quick brown fox jumps over the lazy dog near the river', 10);

    // Insert with paperlessId=5 first, then paperlessId=2
    seedDocument(db, 5, 'Doc High', text);
    seedDocument(db, 2, 'Doc Low', text);

    const result = await runAnalysis(db);
    expect(result.groupsCreated).toBe(1);

    const members = db.select().from(duplicateMember).all();
    const primary = members.find((m) => m.isPrimary);
    expect(primary).toBeDefined();

    const primaryDoc = db.select().from(document).where(eq(document.id, primary!.documentId)).get();
    expect(primaryDoc?.paperlessId).toBe(2);
  });

  it('should call progress callback with increasing values from 0 to 1', async () => {
    const text = generateText('the quick brown fox jumps over the lazy dog near the river', 10);
    seedDocument(db, 1, 'Doc 1', text);
    seedDocument(db, 2, 'Doc 2', text);

    const progressValues: number[] = [];
    await runAnalysis(db, {
      onProgress: async (progress) => {
        progressValues.push(progress);
      },
    });

    expect(progressValues.length).toBeGreaterThan(0);
    expect(progressValues[0]).toBeLessThanOrEqual(0.05);
    expect(progressValues[progressValues.length - 1]).toBe(1.0);

    // Values should be non-decreasing
    for (let i = 1; i < progressValues.length; i++) {
      expect(progressValues[i]).toBeGreaterThanOrEqual(progressValues[i - 1]);
    }
  });

  it('finds synthetic OCR-noise and punctuation-variant near-copies under default LSH settings without altering contentHash', async () => {
    const seedNormalizedDoc = (paperlessId: number, title: string, rawText: string) => {
      const now = new Date().toISOString();
      const normalized = normalizeText(rawText);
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
          fullText: rawText,
          normalizedText: normalized.normalizedText,
          wordCount: normalized.wordCount,
          contentHash: normalized.contentHash,
        })
        .run();

      return { id: row.id, normalized };
    };

    // Deterministic seeded PRNG for synthetic OCR-noise pairs
    let state = 20261226;
    const rand = () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 0x100000000;
    };

    const pairDocs: Array<{ pairIdx: number; idA: string; idB: string }> = [];

    for (let pairIdx = 0; pairIdx < 12; pairIdx++) {
      const baseWords = Array.from({ length: 140 }, (_, wIdx) => {
        const token = `p${pairIdx}tok${wIdx}`;
        const r = rand();
        if (r < 0.08) return `${token},`;
        if (r < 0.14) return `${token}.`;
        if (r < 0.18) return `${token}:`;
        if (r < 0.22) return `${token}-ref`;
        return token;
      });
      const rawA = baseWords.join(' ');

      // Pairs 0..3: pure punctuation & OCR typography/spacing variants
      // Pairs 4..11: punctuation variants + ~6% spaced OCR typos (Jaccard ~0.65, overall >= 0.76)
      const noisyWords = baseWords.map((tok, idx) => {
        let updated =
          idx % 3 !== 0 ? tok.replace(/[.,:]/g, '').replace(/-/g, ' ') : tok.replace(/-/g, ' — ');
        if (pairIdx >= 4 && idx % 17 === pairIdx % 17) {
          updated = `${updated}q`;
        }
        return updated;
      });
      const rawB = noisyWords.join(' ');

      const docA = seedNormalizedDoc(pairIdx * 2 + 1, `Pair ${pairIdx} A`, rawA);
      const docB = seedNormalizedDoc(pairIdx * 2 + 2, `Pair ${pairIdx} B`, rawB);

      // Exact contentHash must remain bound to exact normalizedText (including punctuation)
      const expectedHashA = createHash('sha256')
        .update(rawA.toLowerCase().replace(/\s+/g, ' ').trim())
        .digest('hex');
      expect(docA.normalized.contentHash).toBe(expectedHashA);
      expect(docA.normalized.contentHash).not.toBe(docB.normalized.contentHash);

      pairDocs.push({ pairIdx, idA: docA.id, idB: docB.id });
    }

    await runAnalysis(db);

    const groups = db.select().from(duplicateGroup).all();
    const membersByGroup = new Map<string, Set<string>>();
    for (const member of db.select().from(duplicateMember).all()) {
      let set = membersByGroup.get(member.groupId);
      if (!set) {
        set = new Set<string>();
        membersByGroup.set(member.groupId, set);
      }
      set.add(member.documentId);
    }

    const matchedPairs = pairDocs.filter(({ idA, idB }) =>
      groups.some((g) => {
        const members = membersByGroup.get(g.id);
        return members?.has(idA) && members?.has(idB);
      }),
    );

    // Every punctuation-only variant pair must match
    for (const { pairIdx, idA, idB } of pairDocs.slice(0, 4)) {
      const found = matchedPairs.some((p) => p.pairIdx === pairIdx);
      expect(found, `Punctuation-variant pair ${pairIdx} (${idA}, ${idB}) should be grouped`).toBe(
        true,
      );
    }

    // High recall across all 12 synthetic OCR-noise near-copy pairs under default LSH settings
    expect(matchedPairs.length).toBeGreaterThanOrEqual(11);
  });

  it('rebuilds stored signatures automatically when algorithmVersion changes', async () => {
    const text = generateText('synthetic document archive summary review clause', 15);
    const variantText = text.replace(/clause/g, 'clause,').replace(/review/g, '(review)');

    const docAId = seedDocument(db, 1, 'Completed Doc A', text, { processingStatus: 'completed' });
    const docBId = seedDocument(db, 2, 'Completed Doc B', variantText, {
      processingStatus: 'completed',
    });
    const docCId = seedDocument(
      db,
      3,
      'Pending Unrelated Doc C',
      generateText('quantum astrophysics orbital mechanics telescope observation', 15),
      { processingStatus: 'pending' },
    );

    const sigByteLength = DEFAULT_DEDUP_CONFIG.numPermutations * 4;
    const staleSigA = Buffer.alloc(sigByteLength, 0);
    const staleSigB = Buffer.alloc(sigByteLength, 1);
    const staleSigC = Buffer.alloc(sigByteLength, 2);

    db.insert(documentSignature)
      .values([
        {
          documentId: docAId,
          minhashSignature: staleSigA,
          algorithmVersion: '0.9.0-stale',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: '2025-01-01T00:00:00.000Z',
        },
        {
          documentId: docBId,
          minhashSignature: staleSigB,
          algorithmVersion: '0.9.0-stale',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: '2025-01-01T00:00:00.000Z',
        },
        {
          documentId: docCId,
          minhashSignature: staleSigC,
          algorithmVersion: '0.9.0-stale',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: '2025-01-01T00:00:00.000Z',
        },
      ])
      .run();

    // Incremental analysis (force = false) must rebuild all stale-version signatures
    const firstResult = await runAnalysis(db);

    expect(firstResult.signaturesReused).toBe(0);
    expect(firstResult.signaturesGenerated).toBe(3);
    expect(firstResult.groupsCreated).toBe(1);

    const rebuiltSigs = db.select().from(documentSignature).all();
    expect(rebuiltSigs).toHaveLength(3);
    for (const sig of rebuiltSigs) {
      expect(sig.algorithmVersion).toBe(ALGORITHM_VERSION);
      expect(sig.algorithmVersion).not.toBe('0.9.0-stale');
    }
    expect(
      Buffer.compare(
        rebuiltSigs.find((s) => s.documentId === docAId)!.minhashSignature!,
        staleSigA,
      ),
    ).not.toBe(0);
    expect(
      Buffer.compare(
        rebuiltSigs.find((s) => s.documentId === docBId)!.minhashSignature!,
        staleSigB,
      ),
    ).not.toBe(0);

    // Once rebuilt to current ALGORITHM_VERSION, marking a doc pending reuses its signature
    db.update(document).set({ processingStatus: 'pending' }).where(eq(document.id, docCId)).run();
    const secondResult = await runAnalysis(db);
    expect(secondResult.signaturesReused).toBe(1);
    expect(secondResult.signaturesGenerated).toBe(0);
  });

  it('invalidates stale signatures and removes pending groups when punctuation stripping makes members ineligible', async () => {
    // 15 alphanumeric words + 7 standalone punctuation tokens = 22 whitespace tokens (>= minWords 20),
    // but only 15 words after punctuation-only tokens are stripped (< minWords 20).
    const punctuationPaddedText =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron . , ; : ! ? -';
    expect(textToShingles(punctuationPaddedText, 3, 20)).toBeNull();

    const docAId = seedDocument(db, 1, 'Stale Short Doc A', punctuationPaddedText, {
      processingStatus: 'completed',
    });
    const docBId = seedDocument(db, 2, 'Stale Short Doc B', punctuationPaddedText, {
      processingStatus: 'completed',
    });

    const staleSig = Buffer.alloc(DEFAULT_DEDUP_CONFIG.numPermutations * 4, 7);
    const now = '2025-01-01T00:00:00.000Z';
    db.insert(documentSignature)
      .values([
        {
          documentId: docAId,
          minhashSignature: staleSig,
          algorithmVersion: '1.5.0',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
        {
          documentId: docBId,
          minhashSignature: staleSig,
          algorithmVersion: '1.5.0',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
      ])
      .run();

    db.insert(duplicateGroup)
      .values({
        id: 'stale-punctuation-group',
        confidenceScore: 0.95,
        algorithmVersion: '1.5.0',
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(duplicateMember)
      .values([
        { groupId: 'stale-punctuation-group', documentId: docAId, isPrimary: true },
        { groupId: 'stale-punctuation-group', documentId: docBId, isPrimary: false },
      ])
      .run();

    const firstResult = await runAnalysis(db);
    expect(firstResult.documentsSkipped).toBe(2);
    expect(firstResult.skipReasons?.shinglesFailed).toBe(2);
    expect(firstResult.signaturesGenerated).toBe(0);
    expect(firstResult.groupsRemoved).toBe(1);

    expect(db.select().from(documentSignature).all()).toEqual([]);
    expect(db.select().from(duplicateGroup).all()).toEqual([]);
    expect(db.select().from(duplicateMember).all()).toEqual([]);

    // Second incremental run must not re-attempt rebuilding the invalidated documents.
    const secondResult = await runAnalysis(db);
    expect(secondResult.documentsAnalyzed).toBe(0);
    expect(secondResult.documentsSkipped).toBe(0);
    expect(secondResult.skipReasons?.shinglesFailed).toBe(0);
    expect(secondResult.signaturesGenerated).toBe(0);
    expect(secondResult.signaturesReused).toBe(0);
    expect(secondResult.groupsRemoved).toBe(0);
  });

  it('shrinks a pending group when one stale-version member becomes ineligible and others remain eligible', async () => {
    const punctuationPaddedText =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron . , ; : ! ? -';
    const eligibleText = generateText('synthetic billing statement monthly invoice summary', 8);

    const docAId = seedDocument(db, 1, 'Stale Ineligible Doc A', punctuationPaddedText, {
      processingStatus: 'completed',
    });
    const docBId = seedDocument(db, 2, 'Eligible Doc B', eligibleText, {
      processingStatus: 'completed',
    });
    const docCId = seedDocument(db, 3, 'Eligible Doc C', eligibleText, {
      processingStatus: 'completed',
    });

    const staleSig = Buffer.alloc(DEFAULT_DEDUP_CONFIG.numPermutations * 4, 7);
    const eligibleMh = new MinHash(DEFAULT_DEDUP_CONFIG.numPermutations);
    eligibleMh.update(
      textToShingles(eligibleText, DEFAULT_DEDUP_CONFIG.ngramSize, DEFAULT_DEDUP_CONFIG.minWords)!,
    );
    const eligibleSig = eligibleMh.serialize();
    const now = '2025-01-01T00:00:00.000Z';

    db.insert(documentSignature)
      .values([
        {
          documentId: docAId,
          minhashSignature: staleSig,
          algorithmVersion: '1.5.0',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
        {
          documentId: docBId,
          minhashSignature: eligibleSig,
          algorithmVersion: ALGORITHM_VERSION,
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
        {
          documentId: docCId,
          minhashSignature: eligibleSig,
          algorithmVersion: ALGORITHM_VERSION,
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
      ])
      .run();

    db.insert(duplicateGroup)
      .values({
        id: 'stale-mixed-group',
        confidenceScore: 0.9,
        algorithmVersion: '1.5.0',
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(duplicateMember)
      .values([
        { groupId: 'stale-mixed-group', documentId: docAId, isPrimary: true },
        { groupId: 'stale-mixed-group', documentId: docBId, isPrimary: false },
        { groupId: 'stale-mixed-group', documentId: docCId, isPrimary: false },
      ])
      .run();

    const result = await runAnalysis(db);
    expect(result.skipReasons?.shinglesFailed).toBe(1);
    expect(result.groupsRemoved).toBe(1);
    expect(result.groupsCreated).toBe(1);

    const remainingSigs = db
      .select({ documentId: documentSignature.documentId })
      .from(documentSignature)
      .all()
      .map((row) => row.documentId)
      .sort();
    expect(remainingSigs).toEqual([docBId, docCId].sort());

    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(1);
    expect(groups[0].id).not.toBe('stale-mixed-group');
    const members = db
      .select({ documentId: duplicateMember.documentId })
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, groups[0].id))
      .all()
      .map((row) => row.documentId)
      .sort();
    expect(members).toEqual([docBId, docCId].sort());
  });

  it('retains version-rebuild reconciliation scope when cancelled after Stage 3 signature commits', async () => {
    const duplicateText = generateText('synthetic upgrade duplicate statement invoice', 12);
    const duplicateVariant = duplicateText.replace(/statement/g, 'statement,');
    const punctuationPaddedText =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron . , ; : ! ? -';

    const dupAId = seedDocument(db, 1, 'Completed Dup A', duplicateText, {
      processingStatus: 'completed',
    });
    const dupBId = seedDocument(db, 2, 'Completed Dup B', duplicateVariant, {
      processingStatus: 'completed',
    });
    const ineligibleAId = seedDocument(db, 3, 'Completed Ineligible A', punctuationPaddedText, {
      processingStatus: 'completed',
    });
    const ineligibleBId = seedDocument(db, 4, 'Completed Ineligible B', punctuationPaddedText, {
      processingStatus: 'completed',
    });

    const sigBytes = DEFAULT_DEDUP_CONFIG.numPermutations * 4;
    const now = '2025-01-01T00:00:00.000Z';
    db.insert(documentSignature)
      .values([
        {
          documentId: dupAId,
          minhashSignature: Buffer.alloc(sigBytes, 1),
          algorithmVersion: '1.5.0',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
        {
          documentId: dupBId,
          minhashSignature: Buffer.alloc(sigBytes, 2),
          algorithmVersion: '1.5.0',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
        {
          documentId: ineligibleAId,
          minhashSignature: Buffer.alloc(sigBytes, 3),
          algorithmVersion: '1.5.0',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
        {
          documentId: ineligibleBId,
          minhashSignature: Buffer.alloc(sigBytes, 4),
          algorithmVersion: '1.5.0',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
      ])
      .run();

    db.insert(duplicateGroup)
      .values({
        id: 'stale-upgrade-group',
        confidenceScore: 0.92,
        algorithmVersion: '1.5.0',
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(duplicateMember)
      .values([
        { groupId: 'stale-upgrade-group', documentId: ineligibleAId, isPrimary: true },
        { groupId: 'stale-upgrade-group', documentId: ineligibleBId, isPrimary: false },
      ])
      .run();

    class Stage3CancelledError extends Error {}

    await expect(
      runAnalysis(db, {
        onProgress: async (_progress, message) => {
          if (message?.startsWith('Signatures:')) {
            throw new Stage3CancelledError('Cancelled after Stage 3 signature commits');
          }
        },
      }),
    ).rejects.toThrow(Stage3CancelledError);

    // Stage 3 committed signature updates/deletes before cancellation, and Stage 8 has not run yet.
    const sigsAfterCancel = db.select().from(documentSignature).all();
    expect(sigsAfterCancel.map((s) => s.documentId).sort()).toEqual([dupAId, dupBId].sort());
    for (const sig of sigsAfterCancel) {
      expect(sig.algorithmVersion).toBe(ALGORITHM_VERSION);
    }
    expect(
      db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'stale-upgrade-group')).get(),
    ).toBeDefined();

    // Subsequent normal incremental run must still discover {dupA, dupB} and remove stale-upgrade-group.
    const recovery = await runAnalysis(db);
    expect(recovery.groupsCreated).toBe(1);
    expect(recovery.groupsRemoved).toBe(1);

    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(1);
    expect(groups[0].id).not.toBe('stale-upgrade-group');

    const members = db
      .select({ documentId: duplicateMember.documentId })
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, groups[0].id))
      .all()
      .map((row) => row.documentId)
      .sort();
    expect(members).toEqual([dupAId, dupBId].sort());

    const finalDocs = db
      .select({ id: document.id, processingStatus: document.processingStatus })
      .from(document)
      .all();
    expect(finalDocs).toHaveLength(4);
    for (const doc of finalDocs) {
      expect(doc.processingStatus).toBe('completed');
    }
  });

  it('matches synthetic native PDF and OCR copies with ligatures, NFD accents, and line-wrap hyphens', async () => {
    const pdfParagraph =
      'Of\uFB01cial \uFB02owchart con\uFB01dentiality agreement dated 2025-01-01 reference 12-34 ' +
      'between café partners regarding infrastructure maintenance verification compliance ' +
      'schedule documentation audit trail summary deliverable';
    const ocrParagraph =
      'Official flowchart con-\nfidentiality agree-\r\nment dated 2025-01-01 reference 12-34 ' +
      'between cafe\u0301 part-\nners regarding infra\u2010\nstructure main-\ntenance veri\u00AD\nfication ' +
      'compli-\nance schedule docu-\nmentation audit trail summary deliv-\nerable';

    const pdfFullText = Array.from({ length: 4 }, (_, i) => `${pdfParagraph} section${i}`).join(
      '\n',
    );
    const ocrFullText = Array.from({ length: 4 }, (_, i) => `${ocrParagraph} section${i}`).join(
      '\n',
    );

    const normPdf = normalizeText(pdfFullText);
    const normOcr = normalizeText(ocrFullText);
    expect(normPdf.normalizedText).toBe(normOcr.normalizedText);
    expect(normPdf.contentHash).toBe(normOcr.contentHash);
    expect(normPdf.normalizedText).toContain('2025-01-01');
    expect(normPdf.normalizedText).toContain('12-34');

    const now = new Date().toISOString();
    const docPdf = db
      .insert(document)
      .values({ paperlessId: 101, title: 'PDF Copy', processingStatus: 'pending', syncedAt: now })
      .returning({ id: document.id })
      .get();
    db.insert(documentContent)
      .values({
        documentId: docPdf.id,
        fullText: pdfFullText,
        normalizedText: normPdf.normalizedText,
        wordCount: normPdf.wordCount,
        contentHash: normPdf.contentHash,
      })
      .run();

    const docOcr = db
      .insert(document)
      .values({ paperlessId: 102, title: 'OCR Copy', processingStatus: 'pending', syncedAt: now })
      .returning({ id: document.id })
      .get();
    db.insert(documentContent)
      .values({
        documentId: docOcr.id,
        fullText: ocrFullText,
        normalizedText: normOcr.normalizedText,
        wordCount: normOcr.wordCount,
        contentHash: normOcr.contentHash,
      })
      .run();

    const result = await runAnalysis(db);
    expect(result.groupsCreated).toBe(1);

    const members = db
      .select({ documentId: duplicateMember.documentId })
      .from(duplicateMember)
      .all()
      .map((m) => m.documentId)
      .sort();
    expect(members).toEqual([docPdf.id, docOcr.id].sort());
  });

  it('backfills stale normalizedText from full_text and clears stale signatures for already-synced rows', async () => {
    const pdfParagraph =
      'Of\uFB01cial \uFB02owchart con\uFB01dentiality agreement dated 2025-01-01 reference 12-34 ' +
      'between café partners regarding infrastructure maintenance verification compliance ' +
      'schedule documentation audit trail summary deliverable';
    const ocrParagraph =
      'Official flowchart con-\nfidentiality agree-\r\nment dated 2025-01-01 reference 12-34 ' +
      'between cafe\u0301 part-\nners regarding infra\u2010\nstructure main-\ntenance veri\u00AD\nfication ' +
      'compli-\nance schedule docu-\nmentation audit trail summary deliv-\nerable';

    const pdfFullText = Array.from({ length: 4 }, (_, i) => `${pdfParagraph} part${i}`).join('\n');
    const ocrFullText = Array.from({ length: 4 }, (_, i) => `${ocrParagraph} part${i}`).join('\n');

    const legacyNormalize = (text: string) => {
      const normalizedText = text.toLowerCase().replace(/\s+/g, ' ').trim();
      const wordCount = normalizedText === '' ? 0 : normalizedText.split(' ').length;
      const contentHash = createHash('sha256').update(normalizedText).digest('hex');
      return { normalizedText, wordCount, contentHash };
    };

    const oldPdf = legacyNormalize(pdfFullText);
    const oldOcr = legacyNormalize(ocrFullText);
    expect(oldPdf.contentHash).not.toBe(oldOcr.contentHash);

    const now = '2025-01-01T00:00:00.000Z';
    const docPdf = db
      .insert(document)
      .values({
        paperlessId: 201,
        title: 'Synced PDF',
        processingStatus: 'completed',
        syncedAt: now,
      })
      .returning({ id: document.id })
      .get();
    db.insert(documentContent)
      .values({
        documentId: docPdf.id,
        fullText: pdfFullText,
        normalizedText: oldPdf.normalizedText,
        wordCount: oldPdf.wordCount,
        contentHash: oldPdf.contentHash,
      })
      .run();

    const docOcr = db
      .insert(document)
      .values({
        paperlessId: 202,
        title: 'Synced OCR',
        processingStatus: 'completed',
        syncedAt: now,
      })
      .returning({ id: document.id })
      .get();
    db.insert(documentContent)
      .values({
        documentId: docOcr.id,
        fullText: ocrFullText,
        normalizedText: oldOcr.normalizedText,
        wordCount: oldOcr.wordCount,
        contentHash: oldOcr.contentHash,
      })
      .run();

    // Legacy row without fullText must remain untouched.
    const legacyNullText = generateText('unrelated legacy row without stored full text', 10);
    const docLegacy = db
      .insert(document)
      .values({
        paperlessId: 203,
        title: 'Legacy No FullText',
        processingStatus: 'completed',
        syncedAt: now,
      })
      .returning({ id: document.id })
      .get();
    db.insert(documentContent)
      .values({
        documentId: docLegacy.id,
        fullText: null,
        normalizedText: legacyNullText,
        wordCount: legacyNullText.split(' ').length,
        contentHash: createHash('sha256').update(legacyNullText).digest('hex'),
      })
      .run();

    const sigBytes = DEFAULT_DEDUP_CONFIG.numPermutations * 4;
    db.insert(documentSignature)
      .values([
        {
          documentId: docPdf.id,
          minhashSignature: Buffer.alloc(sigBytes, 1),
          algorithmVersion: '1.6.0',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
        {
          documentId: docOcr.id,
          minhashSignature: Buffer.alloc(sigBytes, 2),
          algorithmVersion: '1.6.0',
          numPermutations: DEFAULT_DEDUP_CONFIG.numPermutations,
          createdAt: now,
        },
      ])
      .run();

    const first = await runAnalysis(db);
    expect(first.groupsCreated).toBe(1);

    const expected = normalizeText(pdfFullText);
    const pdfRow = db
      .select()
      .from(documentContent)
      .where(eq(documentContent.documentId, docPdf.id))
      .get()!;
    const ocrRow = db
      .select()
      .from(documentContent)
      .where(eq(documentContent.documentId, docOcr.id))
      .get()!;
    const legacyRow = db
      .select()
      .from(documentContent)
      .where(eq(documentContent.documentId, docLegacy.id))
      .get()!;

    expect(pdfRow.normalizedText).toBe(expected.normalizedText);
    expect(pdfRow.wordCount).toBe(expected.wordCount);
    expect(pdfRow.contentHash).toBe(expected.contentHash);
    expect(ocrRow.normalizedText).toBe(expected.normalizedText);
    expect(ocrRow.wordCount).toBe(expected.wordCount);
    expect(ocrRow.contentHash).toBe(expected.contentHash);
    expect(legacyRow.normalizedText).toBe(legacyNullText);

    const members = db
      .select({ documentId: duplicateMember.documentId })
      .from(duplicateMember)
      .all()
      .map((m) => m.documentId)
      .sort();
    expect(members).toEqual([docPdf.id, docOcr.id].sort());

    // Subsequent incremental run should not re-backfill or regenerate signatures.
    const second = await runAnalysis(db);
    expect(second.signaturesGenerated).toBe(0);
  });
});

describe('remembered pair decisions', () => {
  it('suppresses an explicitly recorded identical pair without changing candidate counts', async () => {
    const text = generateText('synthetic duplicate invoice line items payment reference', 30);
    seedDocument(db, 1, 'First', text);
    seedDocument(db, 2, 'Second', text);
    await runAnalysis(db, { force: true });
    expect(db.select().from(duplicateGroup).all()).toHaveLength(1);
    recordPairDecisions(db, [1, 2], 'manual');
    const result = await runAnalysis(db, { force: true });
    expect(result.candidatePairsFound).toBe(1);
    expect(result.pairsSuppressed).toBe(1);
    expect(result.groupsRemoved).toBe(1);
    expect(db.select().from(duplicateGroup).all()).toEqual([]);
  });
  it('allows an indirect connection through a third similar document', async () => {
    const text = generateText('synthetic duplicate invoice line items payment reference', 30);
    const ids = [1, 2, 3].map((id) => seedDocument(db, id, `Synthetic ${id}`, text));
    recordPairDecisions(db, [1, 2], 'manual');
    await runAnalysis(db, { force: true });
    const groups = db.select().from(duplicateGroup).all();
    expect(groups).toHaveLength(1);
    expect(
      db
        .select()
        .from(duplicateMember)
        .where(eq(duplicateMember.groupId, groups[0].id))
        .all()
        .map((member) => member.documentId)
        .sort(),
    ).toEqual(ids.sort());
  });
});

it.each([false, true])(
  'keeps a reviewed pair suppressed when a third document matches both: %s',
  async (matchesBoth) => {
    const text = generateText('synthetic original invoice services payment reference', 30);
    const ids = [1, 2].map((id) => seedDocument(db, id, `Synthetic ${id}`, text));
    await runAnalysis(db, { force: true });
    const original = db.select().from(duplicateGroup).get()!;
    setGroupStatus(db, original.id, 'false_positive');
    expect(loadSuppressedPairSet(db)).toEqual(new Set(['1|2']));
    ids.push(
      seedDocument(
        db,
        3,
        'Synthetic third',
        matchesBoth
          ? text
          : generateText('unrelated garden plants weather flowers seasonal maintenance', 30),
      ),
    );
    await runAnalysis(db, { force: true });
    expect(
      db.select().from(duplicateGroup).where(eq(duplicateGroup.id, original.id)).get()?.status,
    ).toBe('false_positive');
    const pending = db
      .select()
      .from(duplicateGroup)
      .where(eq(duplicateGroup.status, 'pending'))
      .all();
    if (matchesBoth) {
      expect(pending).toHaveLength(1);
      expect(
        db
          .select()
          .from(duplicateMember)
          .where(eq(duplicateMember.groupId, pending[0].id))
          .all()
          .map((member) => member.documentId)
          .sort(),
      ).toEqual(ids.sort());
    } else expect(pending).toEqual([]);
  },
);

it('does not regroup a removed member after forced analysis', async () => {
  const text = generateText('synthetic invoice services payment reference', 30);
  const ids = [1, 2, 3].map((id) => seedDocument(db, id, `Synthetic ${id}`, text));
  await runAnalysis(db, { force: true });
  const group = db.select().from(duplicateGroup).get()!;
  const removed = db
    .select()
    .from(duplicateMember)
    .where(eq(duplicateMember.documentId, ids[2]))
    .get()!;
  expect(removed.isPrimary).toBe(false);
  removeMemberFromGroup(db, group.id, removed.id);
  await runAnalysis(db, { force: true });
  const pending = db
    .select()
    .from(duplicateGroup)
    .where(eq(duplicateGroup.status, 'pending'))
    .all();
  expect(pending).toHaveLength(1);
  expect(
    db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, pending[0].id))
      .all()
      .map((member) => member.documentId)
      .sort(),
  ).toEqual(ids.slice(0, 2).sort());
  expect(loadSuppressedPairSet(db)).toEqual(new Set(['1|3', '2|3']));
});
