import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDatabaseWithHandle, duplicateGroup, migrateDatabase } from '@paperless-dedupe/core';

import { load } from './+page.server';

interface InboxPageData {
  groups: Array<{ id: string; status: string; confidenceScore: number }>;
  nextCursor: string | null;
  query: {
    queue: string;
    minConfidence?: number;
    limit: number;
    cursor?: string;
  };
}

describe('duplicate inbox page cursor integration', () => {
  it('keeps the queue and confidence filter across multiple pages', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE duplicate_group (
        id TEXT PRIMARY KEY NOT NULL,
        confidence_score REAL NOT NULL,
        jaccard_similarity REAL,
        fuzzy_text_ratio REAL,
        discriminative_score REAL,
        algorithm_version TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        primary_source TEXT NOT NULL DEFAULT 'auto',
        archived_member_count INTEGER,
        archived_primary_title TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE document (
        id TEXT PRIMARY KEY NOT NULL,
        paperless_id INTEGER NOT NULL,
        title TEXT NOT NULL
      );
      CREATE TABLE duplicate_member (
        id TEXT PRIMARY KEY NOT NULL,
        group_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        is_primary INTEGER DEFAULT 0
      );
    `);
    const db = drizzle(sqlite);
    db.insert(duplicateGroup)
      .values([
        ...Array.from({ length: 5 }, (_, index) => ({
          id: `pending-${index}`,
          confidenceScore: 0.99 - index / 1_000,
          algorithmVersion: 'v1',
          status: 'pending',
          createdAt: `2024-03-${String(10 + index).padStart(2, '0')}T00:00:00Z`,
          updatedAt: `2024-03-${String(10 + index).padStart(2, '0')}T00:00:00Z`,
        })),
        {
          id: 'below-filter',
          confidenceScore: 0.96,
          algorithmVersion: 'v1',
          status: 'pending',
          createdAt: '2024-04-01T00:00:00Z',
          updatedAt: '2024-04-01T00:00:00Z',
        },
        {
          id: 'wrong-status',
          confidenceScore: 1,
          algorithmVersion: 'v1',
          status: 'ignored',
          createdAt: '2024-04-02T00:00:00Z',
          updatedAt: '2024-04-02T00:00:00Z',
        },
      ])
      .run();

    const locals = {
      db,
      config: { PAPERLESS_URL: 'http://paperless.internal' },
    };
    const first = (await load({
      url: new URL('http://localhost/duplicates?queue=high-confidence&minConfidence=0.97&limit=2'),
      locals,
    } as never)) as InboxPageData;
    expect(first.groups).toHaveLength(2);
    expect(first.groups.every((group) => group.status === 'pending')).toBe(true);
    expect(first.groups.every((group) => group.confidenceScore >= 0.97)).toBe(true);
    expect(first.nextCursor).toEqual(expect.any(String));

    const secondUrl = new URL(
      'http://localhost/duplicates?queue=high-confidence&minConfidence=0.97&limit=2',
    );
    secondUrl.searchParams.set('cursor', first.nextCursor!);
    const second = (await load({ url: secondUrl, locals } as never)) as InboxPageData;

    expect(second.query).toMatchObject({
      queue: 'high-confidence',
      minConfidence: 0.97,
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.groups).toHaveLength(2);
    expect(second.groups.every((group) => group.status === 'pending')).toBe(true);
    expect(second.groups.every((group) => group.confidenceScore >= 0.97)).toBe(true);
    expect(second.groups.map((group) => group.id)).not.toEqual(
      first.groups.map((group) => group.id),
    );
    expect([...first.groups, ...second.groups].map((group) => group.id)).not.toContain(
      'wrong-status',
    );
    expect([...first.groups, ...second.groups].map((group) => group.id)).not.toContain(
      'below-filter',
    );
  });

  it.each([
    'minConfidence=80.81',
    'status=pending&maxConfidence=-0.2',
    'queue=pending&minConfidence=80.81',
  ])('returns HTTP 400 instead of ZodError for out-of-range confidence (%s)', async (query) => {
    const sqlite = new Database(':memory:');
    const db = drizzle(sqlite);

    await expect(
      load({
        url: new URL(`http://localhost/duplicates?${query}`),
        locals: {
          db,
          config: { PAPERLESS_URL: 'http://paperless.internal' },
        },
      } as never),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('returns legacy groups across statuses for status=all while keeping empty URL in inbox mode', async () => {
    const { db, sqlite } = createDatabaseWithHandle(':memory:');
    try {
      await migrateDatabase(sqlite);
      db.insert(duplicateGroup)
        .values([
          {
            id: 'group-pending',
            confidenceScore: 0.95,
            algorithmVersion: 'v1',
            status: 'pending',
            createdAt: '2024-03-10T00:00:00Z',
            updatedAt: '2024-03-10T00:00:00Z',
          },
          {
            id: 'group-fp',
            confidenceScore: 0.9,
            algorithmVersion: 'v1',
            status: 'false_positive',
            createdAt: '2024-03-11T00:00:00Z',
            updatedAt: '2024-03-11T00:00:00Z',
          },
          {
            id: 'group-ignored',
            confidenceScore: 0.85,
            algorithmVersion: 'v1',
            status: 'ignored',
            createdAt: '2024-03-12T00:00:00Z',
            updatedAt: '2024-03-12T00:00:00Z',
          },
          {
            id: 'group-deleted',
            confidenceScore: 0.8,
            algorithmVersion: 'v1',
            status: 'deleted',
            createdAt: '2024-03-13T00:00:00Z',
            updatedAt: '2024-03-13T00:00:00Z',
          },
        ])
        .run();

      const locals = {
        db,
        config: { PAPERLESS_URL: 'http://paperless.internal' },
      };

      const legacyAll = (await load({
        url: new URL('http://localhost/duplicates?status=all'),
        locals,
      } as never)) as {
        paginationMode: string;
        groups: Array<{ id: string; status: string }>;
      };
      expect(legacyAll.paginationMode).toBe('legacy');
      expect(legacyAll.groups.map((group) => group.status)).toEqual([
        'pending',
        'false_positive',
        'ignored',
      ]);

      const legacyAllWithDeleted = (await load({
        url: new URL('http://localhost/duplicates?status=all&includeDeleted=true'),
        locals,
      } as never)) as {
        paginationMode: string;
        groups: Array<{ id: string; status: string }>;
      };
      expect(legacyAllWithDeleted.paginationMode).toBe('legacy');
      expect(legacyAllWithDeleted.groups.map((group) => group.status)).toEqual([
        'pending',
        'false_positive',
        'ignored',
        'deleted',
      ]);

      const defaultInbox = (await load({
        url: new URL('http://localhost/duplicates'),
        locals,
      } as never)) as {
        paginationMode: string;
        groups: Array<{ id: string; status: string }>;
      };
      expect(defaultInbox.paginationMode).toBe('inbox');
      expect(defaultInbox.groups.map((group) => group.status)).toEqual(['pending']);
    } finally {
      sqlite.close();
    }
  });
});
