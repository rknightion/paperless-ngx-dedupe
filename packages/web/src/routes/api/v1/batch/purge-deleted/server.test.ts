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

  it('purges all deleted groups when no duplicate mutation lease is active', async () => {
    const response = await POST({ locals: { db } } as never);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ data: { purged: 2 } });

    const remaining = db.select().from(duplicateGroup).all();
    expect(remaining.map((group) => group.id)).toEqual(['group-pending-1']);
  });

  it('returns 409 CONFLICT without purging when another duplicate mutation lease is active', async () => {
    acquireOperation(sqlite, 'duplicate_delete', 'active-duplicate-mutation');
    try {
      const response = await POST({ locals: { db } } as never);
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
