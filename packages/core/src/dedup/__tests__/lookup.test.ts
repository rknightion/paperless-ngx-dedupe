import { expect, it } from 'vitest';
import { createDatabaseWithHandle, type AppDatabase } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { document, documentContent, documentSignature } from '../../schema/sqlite/documents.js';
import { normalizeText } from '../../sync/normalize.js';
import { computeAnalysisConfigHash, saveAnalysisConfigHash } from '../analysis-hash.js';
import { ALGORITHM_VERSION } from '../types.js';
import { runAnalysis } from '../analyze.js';
import { getDedupConfig, setDedupConfig } from '../config.js';
import {
  SimilarDocumentValidationError,
  SimilarDocumentNotFoundError,
  findSimilarDocuments,
} from '../lookup.js';
import { MinHash } from '../minhash.js';
import { recordPairDecisions } from '../pair-decisions.js';
import { textToShingles } from '../shingles.js';

const lookupText = 'synthetic document with matching words';

function seedIdenticalSignatures(db: AppDatabase, tagsById: Record<number, string[]> = {}) {
  const numPermutations = 32;
  const ngramSize = 2;
  const minWords = 3;
  setDedupConfig(db, { numPermutations, numBands: 8, ngramSize, minWords, excludedTagNames: [] });
  const signature = new MinHash(numPermutations);
  signature.update(textToShingles(lookupText, ngramSize, minWords)!);
  for (const paperlessId of [1, 2, 3, 4]) {
    const documentId = `doc-${paperlessId}`;
    db.insert(document)
      .values({
        id: documentId,
        paperlessId,
        title: `Synthetic document ${paperlessId}`,
        tagsJson: tagsById[paperlessId] ? JSON.stringify(tagsById[paperlessId]) : null,
        syncedAt: '2026-01-01',
      })
      .run();
    db.insert(documentSignature)
      .values({
        documentId,
        minhashSignature: signature.serialize(),
        algorithmVersion: ALGORITHM_VERSION,
        numPermutations,
        createdAt: '2026-01-01',
      })
      .run();
  }
}

it('finds an identical stored document first without writing or returning the id source itself', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    const text = Array.from({ length: 45 }, (_, index) => `synthetic${index}`).join(' ');
    for (const [id, content] of [
      [1, text],
      [2, `${text} extra words`],
      [3, Array.from({ length: 45 }, (_, index) => `different${index}`).join(' ')],
    ] as const) {
      db.insert(document)
        .values({
          id: `doc-${id}`,
          paperlessId: id,
          title: `Synthetic document ${id}`,
          syncedAt: '2026-01-01',
        })
        .run();
      const normalized = normalizeText(content);
      db.insert(documentContent)
        .values({ documentId: `doc-${id}`, fullText: content, ...normalized })
        .run();
    }
    await runAnalysis(db);
    const before = sqlite.prepare('SELECT total_changes() AS count').get();
    const byText = findSimilarDocuments(db, { text: text.toUpperCase(), limit: 1 });
    expect(byText).toEqual({
      data: [{ documentId: 'doc-1', paperlessId: 1, title: 'Synthetic document 1', jaccard: 1 }],
      compared: 3,
    });
    const byId = findSimilarDocuments(db, { paperlessId: 1, limit: 2, minSimilarity: 0.5 });
    expect(byId.compared).toBe(2);
    expect(byId.data.map((result) => result.paperlessId)).toEqual([2]);
    expect(byId.data[0].jaccard).toBeGreaterThanOrEqual(0.5);
    expect(sqlite.prepare('SELECT total_changes() AS count').get()).toEqual(before);
  } finally {
    sqlite.close();
  }
});

it('orders a streamed set by score, applies the requested limit and ignores incompatible signatures', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    for (let id = 1; id <= 66; id++) {
      const size = id === 66 ? 32 : 64;
      const values = new Uint32Array(size).fill(1);
      values.fill(0, 0, id === 65 ? 64 : id);
      sqlite
        .prepare(
          "INSERT INTO document (id, paperless_id, title, synced_at) VALUES (?, ?, 'Synthetic document', '2026-01-01')",
        )
        .run(`rank-${id}`, id);
      sqlite
        .prepare(
          "INSERT INTO document_signature (id, document_id, minhash_signature, algorithm_version, num_permutations, created_at) VALUES (?, ?, ?, 'synthetic', ?, '2026-01-01')",
        )
        .run(`sig-${id}`, `rank-${id}`, Buffer.from(values.buffer), size);
    }
    saveAnalysisConfigHash(db, computeAnalysisConfigHash(getDedupConfig(db)));
    const result = findSimilarDocuments(db, { paperlessId: 65, minSimilarity: 0.5, limit: 3 });
    expect(result.compared).toBe(64);
    expect(result.data.map(({ paperlessId, jaccard }) => ({ paperlessId, jaccard }))).toEqual([
      { paperlessId: 64, jaccard: 1 },
      { paperlessId: 63, jaccard: 63 / 64 },
      { paperlessId: 62, jaccard: 62 / 64 },
    ]);
    expect(
      findSimilarDocuments(db, { paperlessId: 65, minSimilarity: 1 }).data.map(
        (row) => row.paperlessId,
      ),
    ).toEqual([64]);
  } finally {
    sqlite.close();
  }
});

it('omits candidates carrying an excluded tag in text and ID lookups', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    seedIdenticalSignatures(db, { 2: ['ÄRCHIVE, KEEP'], 3: ['Ärchive, Keep'], 4: ['ärchive'] });
    setDedupConfig(db, { excludedTagNames: ['ärchive, keep'] });
    saveAnalysisConfigHash(db, computeAnalysisConfigHash(getDedupConfig(db)));

    for (const input of [{ text: lookupText }, { paperlessId: 2 }]) {
      const result = findSimilarDocuments(db, { ...input, minSimilarity: 1 });
      expect(result.data.map((row) => row.paperlessId)).toEqual([1, 4]);
      expect(result.compared).toBe(2);
    }
  } finally {
    sqlite.close();
  }
});

it('omits remembered not-duplicate pairs only in ID lookups', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    seedIdenticalSignatures(db);
    saveAnalysisConfigHash(db, computeAnalysisConfigHash(getDedupConfig(db)));
    recordPairDecisions(db, [2, 1], 'manual');
    recordPairDecisions(db, [2, 3], 'manual');
    recordPairDecisions(db, [1, 4], 'manual');

    expect(findSimilarDocuments(db, { paperlessId: 2, minSimilarity: 1 })).toEqual({
      data: [{ documentId: 'doc-4', paperlessId: 4, title: 'Synthetic document 4', jaccard: 1 }],
      compared: 1,
    });
    const byText = findSimilarDocuments(db, { text: lookupText, minSimilarity: 1 });
    expect(byText.data.map((row) => row.paperlessId)).toEqual([1, 2, 3, 4]);
    expect(byText.compared).toBe(4);
  } finally {
    sqlite.close();
  }
});

it('compares pasted text only with current algorithms and IDs only with their own version', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    seedIdenticalSignatures(db);
    saveAnalysisConfigHash(db, computeAnalysisConfigHash(getDedupConfig(db)));
    sqlite.exec(
      "UPDATE document_signature SET algorithm_version = 'older' WHERE document_id IN ('doc-1', 'doc-2')",
    );
    const before = sqlite.prepare('SELECT total_changes()').get();
    expect(
      findSimilarDocuments(db, { text: lookupText }).data.map((row) => row.paperlessId),
    ).toEqual([3, 4]);
    expect(findSimilarDocuments(db, { paperlessId: 1 }).data.map((row) => row.paperlessId)).toEqual(
      [2],
    );
    expect(sqlite.prepare('SELECT total_changes()').get()).toEqual(before);
  } finally {
    sqlite.close();
  }
});

it('does not compare pasted text or IDs after a shingle-size change until analysis finishes', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    seedIdenticalSignatures(db);
    for (const { id } of db.select().from(document).all()) {
      db.insert(documentContent)
        .values({ documentId: id, fullText: lookupText, ...normalizeText(lookupText) })
        .run();
    }
    await runAnalysis(db);
    setDedupConfig(db, { ngramSize: 3 });
    const check = () => {
      const before = sqlite.prepare('SELECT total_changes()').get();
      for (const input of [{ text: lookupText }, { paperlessId: 1 }]) {
        expect(findSimilarDocuments(db, input)).toEqual({ data: [], compared: 0 });
      }
      expect(sqlite.prepare('SELECT total_changes()').get()).toEqual(before);
    };
    check();
    let checked = false;
    await runAnalysis(db, {
      onProgress: async (_, message) => {
        if (message?.startsWith('Processing signatures:')) {
          check();
          checked = true;
        }
      },
    });
    expect(checked).toBe(true);
    expect(
      findSimilarDocuments(db, { text: lookupText, minSimilarity: 1 }).data.map(
        (row) => row.paperlessId,
      ),
    ).toEqual([1, 2, 3, 4]);
  } finally {
    sqlite.close();
  }
});

it('reads legacy band settings without migrating them during lookup', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    sqlite.exec(
      `INSERT INTO app_config (key, value, updated_at) VALUES ('dedup.numPermutations','256','2026-01-01'), ('dedup.numBands','32','2026-01-01')`,
    );
    const before = sqlite.prepare('SELECT total_changes()').get();
    findSimilarDocuments(db, { text: lookupText.repeat(30) });
    expect(sqlite.prepare('SELECT total_changes()').get()).toEqual(before);
  } finally {
    sqlite.close();
  }
});

it('rejects short text, invalid bounds and unprocessed ids without writing', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    const before = sqlite.prepare('SELECT total_changes() AS count').get();
    expect(() => findSimilarDocuments(db, { text: 'too short' })).toThrow(
      SimilarDocumentValidationError,
    );
    expect(() => findSimilarDocuments(db, { paperlessId: 999 })).toThrow(
      SimilarDocumentNotFoundError,
    );
    for (const input of [
      { text: 'x'.repeat(500_001) },
      { paperlessId: 1, limit: 51 },
      { paperlessId: 1, limit: 0 },
      { paperlessId: 1, minSimilarity: 1.1 },
      { paperlessId: 1, minSimilarity: -0.1 },
      { paperlessId: 1, text: 'ambiguous' },
    ])
      expect(() => findSimilarDocuments(db, input)).toThrow();
    expect(sqlite.prepare('SELECT total_changes() AS count').get()).toEqual(before);
  } finally {
    sqlite.close();
  }
});
