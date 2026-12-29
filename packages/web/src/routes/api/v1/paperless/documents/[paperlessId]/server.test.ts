import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabaseWithHandle,
  document,
  duplicateGroup,
  duplicateMember,
  migrateDatabase,
} from '@paperless-dedupe/core';
import { eq } from 'drizzle-orm';
import { DELETE } from './+server';

const date = '2026-01-01T00:00:00.000Z';
const config = {
  PAPERLESS_URL: 'https://paperless.example.invalid',
  PAPERLESS_API_TOKEN: 'synthetic-test-token',
  PAPERLESS_READ_ONLY: false,
};

let database: ReturnType<typeof createDatabaseWithHandle>;
const upstreamFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));

function addGroup(id: string, status: string, targetIsPrimary: boolean) {
  const { db } = database;
  db.insert(duplicateGroup)
    .values({
      id,
      status,
      confidenceScore: 0.95,
      algorithmVersion: 'test',
      createdAt: date,
      updatedAt: date,
    })
    .run();
  db.insert(duplicateMember)
    .values([
      { groupId: id, documentId: 'target', isPrimary: targetIsPrimary },
      { groupId: id, documentId: 'other', isPrimary: !targetIsPrimary },
    ])
    .run();
}

function deleteTarget() {
  return DELETE({ params: { paperlessId: '42' }, locals: { db: database.db, config } } as never);
}

function targetDocument() {
  return database.db.select().from(document).where(eq(document.id, 'target')).get();
}

describe('Single Paperless document deletion', () => {
  beforeEach(async () => {
    upstreamFetch.mockClear();
    vi.stubGlobal('fetch', upstreamFetch);
    database = createDatabaseWithHandle(':memory:');
    await migrateDatabase(database.sqlite);
    database.db
      .insert(document)
      .values([
        { id: 'target', paperlessId: 42, title: 'Target document', syncedAt: date },
        { id: 'other', paperlessId: 43, title: 'Other document', syncedAt: date },
      ])
      .run();
  });

  afterEach(() => {
    database.sqlite.close();
    vi.unstubAllGlobals();
  });

  it.each(['pending', 'ignored', 'false_positive'])(
    'refuses a primary in a %s group even when it is secondary elsewhere',
    async (status) => {
      addGroup('secondary-group', 'pending', false);
      addGroup('keeper-group', status, true);

      const response = await deleteTarget();

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: 'CONFLICT', retryable: false },
      });
      expect(upstreamFetch).not.toHaveBeenCalled();
      expect(targetDocument()?.paperlessId).toBe(42);
    },
  );

  it.each(['ignored', 'false_positive'])(
    'allows a secondary in a %s group even when it was primary in a deleted group',
    async (status) => {
      addGroup('secondary-group', status, false);
      addGroup('archived-group', 'deleted', true);

      const response = await deleteTarget();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        data: { deleted: true, alreadyMissing: false },
      });
      expect(upstreamFetch).toHaveBeenCalledExactlyOnceWith(
        'https://paperless.example.invalid/api/documents/42/',
        expect.objectContaining({ method: 'DELETE' }),
      );
      expect(targetDocument()).toBeUndefined();
    },
  );
});
