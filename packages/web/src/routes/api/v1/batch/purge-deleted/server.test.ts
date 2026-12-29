import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireOperation,
  createDatabaseWithHandle,
  duplicateGroup,
  migrateDatabase,
  releaseOperation,
  type AppDatabase,
} from '@paperless-dedupe/core';
import type Database from 'better-sqlite3';

import { POST } from './+server';

describe('POST /api/v1/batch/purge-deleted', () => {
  let db: AppDatabase;
  let sqlite: Database.Database;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    sqlite = handle.sqlite;
    await migrateDatabase(sqlite);
    db.insert(duplicateGroup)
      .values([
        {
          id: 'group-deleted-1',
          confidenceScore: 0.96,
          algorithmVersion: 'v1',
          status: 'deleted',
          createdAt: '2026-07-24T09:00:00.000Z',
          updatedAt: '2026-07-24T09:00:00.000Z',
        },
        {
          id: 'group-deleted-2',
          confidenceScore: 0.72,
          algorithmVersion: 'v1',
          status: 'deleted',
          createdAt: '2026-07-24T09:05:00.000Z',
          updatedAt: '2026-07-24T09:05:00.000Z',
        },
        {
          id: 'group-pending-1',
          confidenceScore: 0.95,
          algorithmVersion: 'v1',
          status: 'pending',
          createdAt: '2026-07-24T09:10:00.000Z',
          updatedAt: '2026-07-24T09:10:00.000Z',
        },
      ])
      .run();
  });

  afterEach(() => {
    sqlite.close();
  });

  function purge(body?: string) {
    const request = new Request('http://localhost/api/v1/batch/purge-deleted', {
      method: 'POST',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body,
    });
    return POST({ request, locals: { db } } as never);
  }

  it.each([undefined, JSON.stringify({ expectedCount: 2 })])(
    'purges all deleted groups with a compatible request body: %s',
    async (body) => {
      const response = await purge(body);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ data: { purged: 2 } });

      const remaining = db.select().from(duplicateGroup).all();
      expect(remaining.map((group) => group.id)).toEqual(['group-pending-1']);
    },
  );

  it('reports the current count and leaves every group intact when the confirmed purge is stale', async () => {
    const response = await purge(JSON.stringify({ expectedCount: 1 }));

    expect(response.status, 'a stale purge must return a conflict').toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: 'CONFLICT',
        validationIssues: [
          { path: ['expectedCount'], message: expect.stringContaining('2 deleted groups') },
        ],
      },
    });
    expect(
      db
        .select({ id: duplicateGroup.id })
        .from(duplicateGroup)
        .all()
        .map(({ id }) => id)
        .sort(),
    ).toEqual(['group-deleted-1', 'group-deleted-2', 'group-pending-1']);
  });

  it.each(['{', '{"expectedCount":"2"}', '{"expectedCount":1,"expectedCount":2}'])(
    'leaves deleted groups intact when the purge body is invalid: %s',
    async (body) => {
      const response = await purge(body);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: 'VALIDATION_FAILED' },
      });
      expect(
        db
          .select()
          .from(duplicateGroup)
          .all()
          .filter((group) => group.status === 'deleted'),
      ).toHaveLength(2);
    },
  );

  it('returns 409 CONFLICT without purging when another duplicate mutation lease is active', async () => {
    acquireOperation(sqlite, 'duplicate_delete', 'active-duplicate-mutation');
    try {
      const response = await purge();
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body.error.code).toBe('CONFLICT');

      const remaining = db.select().from(duplicateGroup).all();
      expect(remaining.filter((group) => group.status === 'deleted')).toHaveLength(2);
    } finally {
      releaseOperation(sqlite, 'active-duplicate-mutation');
    }
  });
});
