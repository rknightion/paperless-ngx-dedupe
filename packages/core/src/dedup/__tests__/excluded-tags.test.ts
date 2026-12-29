import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDatabaseWithHandle } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { document, documentContent } from '../../schema/sqlite/documents.js';
import { runAnalysis } from '../analyze.js';
import { setDedupConfig, getDedupConfig } from '../config.js';

let handle: ReturnType<typeof createDatabaseWithHandle>;
beforeEach(async () => {
  handle = createDatabaseWithHandle(':memory:');
  await migrateDatabase(handle.sqlite);
});
afterEach(() => handle.sqlite.close());

it('excludes tagged documents and cached signatures while removing stale pending groups', async () => {
  const text = Array.from({ length: 100 }, (_, i) => `syntheticword${i}`).join(' ');
  for (const id of [1, 2, 3]) {
    handle.db
      .insert(document)
      .values({
        id: `doc-${id}`,
        paperlessId: id,
        title: 'Synthetic duplicate',
        tagsJson: JSON.stringify(id === 1 ? ['Archive, keep'] : ['ordinary']),
        syncedAt: '2024-01-01',
      })
      .run();
    handle.db
      .insert(documentContent)
      .values({ documentId: `doc-${id}`, normalizedText: text, wordCount: 100 })
      .run();
  }
  const groups = () =>
    handle.sqlite
      .prepare(
        "SELECT d.paperless_id FROM duplicate_member m JOIN duplicate_group g ON g.id=m.group_id JOIN document d ON d.id=m.document_id WHERE g.status='pending' ORDER BY d.paperless_id",
      )
      .all();
  await runAnalysis(handle.db, { force: true });
  expect(groups()).toEqual([{ paperless_id: 1 }, { paperless_id: 2 }, { paperless_id: 3 }]);
  setDedupConfig(handle.db, { excludedTagNames: ['ARCHIVE, KEEP'] });
  const filtered = await runAnalysis(handle.db, { force: true });
  expect(groups()).toEqual([{ paperless_id: 2 }, { paperless_id: 3 }]);
  expect(filtered).toMatchObject({
    totalDocuments: 3,
    documentsAnalyzed: 2,
    documentsSkipped: 1,
    skipReasons: { excludedByTag: 1 },
  });
  expect(getDedupConfig(handle.db).excludedTagNames).toEqual(['ARCHIVE, KEEP']);
  setDedupConfig(handle.db, { excludedTagNames: ['archive, keep', 'ORDINARY'] });
  const excluded = await runAnalysis(handle.db, { force: true });
  expect(groups()).toEqual([]);
  expect(excluded).toMatchObject({
    documentsAnalyzed: 0,
    documentsSkipped: 3,
    skipReasons: { excludedByTag: 3 },
  });
  setDedupConfig(handle.db, { excludedTagNames: [] });
  await runAnalysis(handle.db, { force: true });
  expect(groups()).toEqual([{ paperless_id: 1 }, { paperless_id: 2 }, { paperless_id: 3 }]);
});

it('marks changed exclusions stale while preserving the current empty-exclusions hash', async () => {
  const { computeAnalysisConfigHash, saveAnalysisConfigHash, checkAnalysisStaleness } =
    await import('../analysis-hash.js');
  const config = setDedupConfig(handle.db, {
    excludedTagNames: [],
    confidenceWeightFuzzy: 40,
    confidenceWeightJaccard: 60,
    discriminativePenaltyStrength: 70,
    fuzzySampleSize: 10000,
    minWords: 20,
    ngramSize: 3,
    numBands: 32,
    numPermutations: 256,
    similarityThreshold: 0.75,
  });
  // The move from algorithm 1.9.0 to 1.10.0 invalidates existing analysis even without exclusions.
  const previousHash = '81f9b9a6ca1b6f9373871d7b00525fb433021578e3762d4b19f0485c8811e3c3';
  saveAnalysisConfigHash(handle.db, previousHash);
  expect(checkAnalysisStaleness(handle.db).isStale).toBe(true);
  const emptyExclusionsHash = '11d2f27c913e99d4db63a39bc8585617126a821b50e2a2c3abac7389c4697225';
  expect(computeAnalysisConfigHash(config)).toBe(emptyExclusionsHash);
  saveAnalysisConfigHash(handle.db, emptyExclusionsHash);
  expect(checkAnalysisStaleness(handle.db).isStale).toBe(false);
  setDedupConfig(handle.db, { excludedTagNames: ['Archive, Keep', 'ordinary'] });
  expect(checkAnalysisStaleness(handle.db).isStale).toBe(true);
  const changed = computeAnalysisConfigHash(getDedupConfig(handle.db));
  saveAnalysisConfigHash(handle.db, changed);
  setDedupConfig(handle.db, { excludedTagNames: ['ORDINARY', 'archive, keep', 'ordinary'] });
  expect(checkAnalysisStaleness(handle.db).isStale).toBe(false);
  setDedupConfig(handle.db, { excludedTagNames: ['archive', 'keep,ordinary'] });
  expect(checkAnalysisStaleness(handle.db).isStale).toBe(true);
  setDedupConfig(handle.db, { excludedTagNames: [] });
  expect(computeAnalysisConfigHash(getDedupConfig(handle.db))).toBe(emptyExclusionsHash);
});

it('keeps excluded cached documents out of incremental matching and preserves reviewed groups', async () => {
  setDedupConfig(handle.db, { excludedTagNames: ['SKIP'] });
  const text = Array.from({ length: 100 }, (_, i) => `syntheticword${i}`).join(' ');
  for (const id of [1, 2]) {
    handle.db
      .insert(document)
      .values({
        id: `doc-${id}`,
        paperlessId: id,
        title: 'Synthetic duplicate',
        tagsJson: '[]',
        syncedAt: '2024-01-01',
      })
      .run();
    handle.db
      .insert(documentContent)
      .values({ documentId: `doc-${id}`, normalizedText: text, wordCount: 100 })
      .run();
  }
  await runAnalysis(handle.db, { force: true });
  handle.sqlite.prepare('UPDATE document SET tags_json=? WHERE paperless_id=1').run('["skip"]');
  handle.sqlite
    .prepare("UPDATE document SET processing_status='pending' WHERE paperless_id=2")
    .run();
  const result = await runAnalysis(handle.db);
  expect(result).toMatchObject({
    candidatePairsFound: 0,
    signaturesReused: 1,
    skipReasons: { excludedByTag: 1 },
  });
  expect(handle.sqlite.prepare('SELECT id FROM duplicate_group').all()).toEqual([]);
  setDedupConfig(handle.db, { excludedTagNames: [] });
  await runAnalysis(handle.db, { force: true });
  handle.sqlite.prepare("UPDATE duplicate_group SET status='ignored'").run();
  const before = handle.sqlite.prepare('SELECT * FROM duplicate_group').all();
  setDedupConfig(handle.db, { excludedTagNames: ['skip'] });
  await runAnalysis(handle.db, { force: true });
  expect(handle.sqlite.prepare('SELECT * FROM duplicate_group').all()).toEqual(before);
});

it('preserves exclusion arrays through configuration backup import', async () => {
  const { exportConfig, importConfig } = await import('../../export/config.js');
  setDedupConfig(handle.db, { excludedTagNames: ['Archive, keep', 'Synthetic tag'] });
  const backup = exportConfig(handle.db);
  setDedupConfig(handle.db, { excludedTagNames: [] });
  importConfig(handle.db, backup);
  expect(getDedupConfig(handle.db).excludedTagNames).toEqual(['Archive, keep', 'Synthetic tag']);
  expect(exportConfig(handle.db).dedupConfig.excludedTagNames).toEqual([
    'Archive, keep',
    'Synthetic tag',
  ]);
});

it('preserves the remaining pair when one member of a 3-member pending group gets an excluded tag during incremental analysis', async () => {
  setDedupConfig(handle.db, { excludedTagNames: ['SKIP'] });
  const text = Array.from({ length: 100 }, (_, i) => `syntheticword${i}`).join(' ');
  for (const id of [1, 2, 3]) {
    handle.db
      .insert(document)
      .values({
        id: `doc-${id}`,
        paperlessId: id,
        title: 'Synthetic duplicate',
        tagsJson: '["ordinary"]',
        syncedAt: '2024-01-01',
      })
      .run();
    handle.db
      .insert(documentContent)
      .values({ documentId: `doc-${id}`, normalizedText: text, wordCount: 100 })
      .run();
  }

  const pendingPaperlessIds = () =>
    handle.sqlite
      .prepare(
        "SELECT d.paperless_id FROM duplicate_member m JOIN duplicate_group g ON g.id=m.group_id JOIN document d ON d.id=m.document_id WHERE g.status='pending' ORDER BY d.paperless_id",
      )
      .all();

  await runAnalysis(handle.db, { force: true });
  expect(pendingPaperlessIds()).toEqual([
    { paperless_id: 1 },
    { paperless_id: 2 },
    { paperless_id: 3 },
  ]);

  // Exclude doc-1 while doc-2 and doc-3 stay completed with valid cached signatures.
  handle.sqlite.prepare('UPDATE document SET tags_json=? WHERE paperless_id=1').run('["skip"]');
  const result = await runAnalysis(handle.db);
  expect(result).toMatchObject({
    isFullRebuild: false,
    groupsRemoved: 1,
    groupsCreated: 1,
    skipReasons: { excludedByTag: 1 },
  });
  expect(pendingPaperlessIds()).toEqual([{ paperless_id: 2 }, { paperless_id: 3 }]);
});
