import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  createDatabaseWithHandle,
  document,
  duplicateGroup,
  duplicateMember,
  migrateDatabase,
} from '@paperless-dedupe/core';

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

  it('keeps the summary card deleted count filtered while deletedGroupCount reflects all deleted groups', async () => {
    const { db, sqlite } = createDatabaseWithHandle(':memory:');
    try {
      await migrateDatabase(sqlite);
      db.insert(document)
        .values([
          {
            id: 'doc-alice-1',
            paperlessId: 101,
            title: 'Alice Invoice 1',
            correspondent: 'Alice',
            syncedAt: '2024-03-10T00:00:00Z',
          },
          {
            id: 'doc-alice-2',
            paperlessId: 102,
            title: 'Alice Invoice 2',
            correspondent: 'Alice',
            syncedAt: '2024-03-10T00:00:00Z',
          },
          {
            id: 'doc-bob-1',
            paperlessId: 201,
            title: 'Bob Receipt 1',
            correspondent: 'Bob',
            syncedAt: '2024-03-11T00:00:00Z',
          },
          {
            id: 'doc-bob-2',
            paperlessId: 202,
            title: 'Bob Receipt 2',
            correspondent: 'Bob',
            syncedAt: '2024-03-11T00:00:00Z',
          },
        ])
        .run();
      db.insert(duplicateGroup)
        .values([
          {
            id: 'group-deleted-alice',
            confidenceScore: 0.96,
            algorithmVersion: 'v1',
            status: 'deleted',
            createdAt: '2024-03-10T00:00:00Z',
            updatedAt: '2024-03-10T00:00:00Z',
          },
          {
            id: 'group-deleted-bob',
            confidenceScore: 0.72,
            algorithmVersion: 'v1',
            status: 'deleted',
            createdAt: '2024-03-11T00:00:00Z',
            updatedAt: '2024-03-11T00:00:00Z',
          },
          {
            id: 'group-pending-alice',
            confidenceScore: 0.95,
            algorithmVersion: 'v1',
            status: 'pending',
            createdAt: '2024-03-12T00:00:00Z',
            updatedAt: '2024-03-12T00:00:00Z',
          },
        ])
        .run();
      db.insert(duplicateMember)
        .values([
          {
            id: 'member-alice-del-1',
            groupId: 'group-deleted-alice',
            documentId: 'doc-alice-1',
            isPrimary: true,
          },
          {
            id: 'member-alice-del-2',
            groupId: 'group-deleted-alice',
            documentId: 'doc-alice-2',
            isPrimary: false,
          },
          {
            id: 'member-bob-del-1',
            groupId: 'group-deleted-bob',
            documentId: 'doc-bob-1',
            isPrimary: true,
          },
          {
            id: 'member-bob-del-2',
            groupId: 'group-deleted-bob',
            documentId: 'doc-bob-2',
            isPrimary: false,
          },
          {
            id: 'member-alice-pend-1',
            groupId: 'group-pending-alice',
            documentId: 'doc-alice-1',
            isPrimary: true,
          },
          {
            id: 'member-alice-pend-2',
            groupId: 'group-pending-alice',
            documentId: 'doc-alice-2',
            isPrimary: false,
          },
        ])
        .run();

      const locals = {
        db,
        config: { PAPERLESS_URL: 'http://paperless.internal' },
      };

      const byCorrespondent = (await load({
        url: new URL('http://localhost/duplicates?queue=pending&correspondent=Alice'),
        locals,
      } as never)) as {
        queueCounts: { deleted: number };
        deletedGroupCount: number;
      };
      expect(byCorrespondent.queueCounts.deleted).toBe(1);
      expect(byCorrespondent.deletedGroupCount).toBe(2);

      const byConfidence = (await load({
        url: new URL('http://localhost/duplicates?queue=pending&minConfidence=0.9'),
        locals,
      } as never)) as {
        queueCounts: { deleted: number };
        deletedGroupCount: number;
      };
      expect(byConfidence.queueCounts.deleted).toBe(1);
      expect(byConfidence.deletedGroupCount).toBe(2);
    } finally {
      sqlite.close();
    }
  });
});
