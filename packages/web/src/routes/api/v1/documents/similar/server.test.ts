import { expect, it } from 'vitest';
import {
  createDatabaseWithHandle,
  document,
  documentContent,
  migrateDatabase,
  normalizeText,
  runAnalysis,
  setDedupConfig,
} from '@paperless-dedupe/core';
import { POST } from './+server';

it('distinguishes pending documents from processed exact matches without a MinHash signature', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    setDedupConfig(db, { minWords: 30 });
    const fullText = 'synthetic short exact match';
    for (const paperlessId of [1, 2]) {
      const id = `doc-${paperlessId}`;
      db.insert(document)
        .values({ id, paperlessId, title: 'Short document', syncedAt: '2026-01-01' })
        .run();
      db.insert(documentContent)
        .values({ documentId: id, fullText, ...normalizeText(fullText) })
        .run();
    }
    async function lookupError() {
      const before = sqlite.prepare('SELECT total_changes()').get();
      const response = await POST({
        locals: { db },
        request: new Request('http://localhost/api/v1/documents/similar', {
          method: 'POST',
          body: JSON.stringify({ paperlessId: 1 }),
        }),
      } as never);
      expect(response.status).toBe(404);
      expect(sqlite.prepare('SELECT total_changes()').get()).toEqual(before);
      const { error } = await response.json();
      expect(error).toMatchObject({
        code: 'NOT_FOUND',
        validationIssues: [{ path: ['paperlessId'] }],
      });
      return error.validationIssues[0].message;
    }
    expect(await lookupError()).toMatch(/not processed/);
    expect(await runAnalysis(db)).toMatchObject({ groupsCreated: 1, signaturesGenerated: 0 });
    expect(await lookupError()).toMatch(/processed but has no usable MinHash signature/);
  } finally {
    sqlite.close();
  }
});
