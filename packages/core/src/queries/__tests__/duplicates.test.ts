import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDatabaseWithHandle } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { setDedupConfig } from '../../dedup/config.js';
import type { AppDatabase } from '../../db/client.js';
import {
  getDuplicateGroups,
  getDuplicateGroup,
  getDuplicateGroupLight,
  getDuplicateStats,
  getSimilarityGraph,
  setPrimaryDocument,
  setGroupStatus,
  deleteDuplicateGroup,
  batchSetStatus,
  purgeDeletedGroups,
  archiveAndDeleteMembers,
  removeMemberFromGroup,
  removeDocumentFromAllGroups,
  StatusTransitionError,
  PrimaryMemberError,
} from '../duplicates.js';
import { document, documentContent } from '../../schema/sqlite/documents.js';
import { duplicateGroup, duplicateMember } from '../../schema/sqlite/duplicates.js';
import * as core from '../../index.js';
import { loadSuppressedPairSet, recordPairDecisions } from '../../dedup/pair-decisions.js';
import * as duplicateQueries from '../duplicates.js';
import * as queryTypes from '../types.js';

describe('duplicate inbox contract', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  it('getNextDuplicateGroupId follows inbox order through confidence, date and id ties', () => {
    insertTestData(db);
    db.insert(duplicateGroup)
      .values([
        {
          id: 'grp-3',
          confidenceScore: 0.95,
          algorithmVersion: 'v1',
          createdAt: '2024-01-10T00:00:00Z',
          updatedAt: '2024-01-10T00:00:00Z',
        },
        {
          id: 'grp-recent',
          confidenceScore: 0.95,
          algorithmVersion: 'v1',
          createdAt: '2024-01-11T00:00:00Z',
          updatedAt: '2024-01-11T00:00:00Z',
        },
      ])
      .run();
    const ids = duplicateQueries
      .listDuplicateInbox(db, { queue: 'pending', limit: 20 })
      .items.map((group) => group.id);
    expect(ids).toEqual(['grp-recent', 'grp-3', 'grp-1', 'grp-2']);
    for (const [index, id] of ids.entries()) {
      expect(
        duplicateQueries.getNextDuplicateGroupId(db, { queue: 'pending', afterGroupId: id }),
      ).toBe(ids[index + 1] ?? null);
      expect(
        duplicateQueries.getPreviousDuplicateGroupId(db, { queue: 'pending', beforeGroupId: id }),
      ).toBe(ids[index - 1] ?? null);
    }
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, { queue: 'pending', afterGroupId: 'missing' }),
    ).toBeNull();
    expect(
      duplicateQueries.getPreviousDuplicateGroupId(db, {
        queue: 'pending',
        beforeGroupId: 'missing',
      }),
    ).toBeNull();
  });

  it('getNextDuplicateGroupId and getPreviousDuplicateGroupId remain positional after status changes and respect queue and correspondent', () => {
    insertTestData(db);
    setGroupStatus(db, 'grp-1', 'false_positive');
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, { queue: 'pending', afterGroupId: 'grp-1' }),
    ).toBe('grp-2');
    expect(
      duplicateQueries.getPreviousDuplicateGroupId(db, {
        queue: 'pending',
        beforeGroupId: 'grp-2',
      }),
    ).toBeNull();
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, {
        queue: 'ambiguous',
        afterGroupId: 'grp-1',
        correspondent: 'Bob',
      }),
    ).toBe('grp-2');
    expect(
      duplicateQueries.getPreviousDuplicateGroupId(db, {
        queue: 'high-confidence',
        beforeGroupId: 'grp-2',
        correspondent: 'Alice',
      }),
    ).toBeNull();
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, {
        queue: 'pending',
        afterGroupId: 'grp-1',
        correspondent: 'Alice',
      }),
    ).toBeNull();
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, {
        queue: 'high-confidence',
        afterGroupId: 'grp-1',
      }),
    ).toBeNull();
    setGroupStatus(db, 'grp-2', 'ignored');
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, { queue: 'pending', afterGroupId: 'grp-1' }),
    ).toBeNull();
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, { queue: 'ignored', afterGroupId: 'grp-1' }),
    ).toBe('grp-2');
    expect(
      duplicateQueries.getPreviousDuplicateGroupId(db, {
        queue: 'ignored',
        beforeGroupId: 'grp-2',
      }),
    ).toBeNull();
    setGroupStatus(db, 'grp-1', 'pending');
    setGroupStatus(db, 'grp-2', 'false_positive');
    expect(
      duplicateQueries.getPreviousDuplicateGroupId(db, {
        queue: 'pending',
        beforeGroupId: 'grp-2',
        correspondent: 'Alice',
      }),
    ).toBe('grp-1');
    expect(
      duplicateQueries.getPreviousDuplicateGroupId(db, {
        queue: 'pending',
        beforeGroupId: 'grp-2',
        correspondent: 'Bob',
      }),
    ).toBeNull();
    db.update(duplicateGroup)
      .set({ status: 'deleted' })
      .where(eq(duplicateGroup.id, 'grp-2'))
      .run();
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, { queue: 'deleted', afterGroupId: 'grp-1' }),
    ).toBe('grp-2');
  });

  it('getPreviousDuplicateGroupId and getNextDuplicateGroupId respect minConfidence and maxConfidence bounds', () => {
    insertTestData(db);
    db.update(duplicateGroup)
      .set({ confidenceScore: 0.95 })
      .where(eq(duplicateGroup.id, 'grp-1'))
      .run();
    db.update(duplicateGroup)
      .set({ confidenceScore: 0.85 })
      .where(eq(duplicateGroup.id, 'grp-2'))
      .run();
    db.insert(duplicateGroup)
      .values({
        id: 'grp-3',
        confidenceScore: 0.75,
        algorithmVersion: 'v1',
        status: 'pending',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
      })
      .run();

    // With maxConfidence=0.9, 0.85 is the first item so Previous must be null and Next is 0.75.
    expect(
      duplicateQueries
        .listDuplicateInbox(db, { queue: 'pending', maxConfidence: 0.9, limit: 10 })
        .items.map((item) => item.id),
    ).toEqual(['grp-2', 'grp-3']);
    expect(
      duplicateQueries.getPreviousDuplicateGroupId(db, {
        queue: 'pending',
        maxConfidence: 0.9,
        beforeGroupId: 'grp-2',
      }),
    ).toBeNull();
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, {
        queue: 'pending',
        maxConfidence: 0.9,
        afterGroupId: 'grp-2',
      }),
    ).toBe('grp-3');
    expect(
      duplicateQueries.getPreviousDuplicateGroupId(db, {
        queue: 'pending',
        maxConfidence: 0.9,
        beforeGroupId: 'grp-3',
      }),
    ).toBe('grp-2');

    // With minConfidence=0.8, 0.85 is the last item so Next must be null and Previous is 0.95.
    expect(
      duplicateQueries.getNextDuplicateGroupId(db, {
        queue: 'pending',
        minConfidence: 0.8,
        afterGroupId: 'grp-2',
      }),
    ).toBeNull();
    expect(
      duplicateQueries.getPreviousDuplicateGroupId(db, {
        queue: 'pending',
        minConfidence: 0.8,
        beforeGroupId: 'grp-2',
      }),
    ).toBe('grp-1');
  });

  it('exports the duplicate inbox schema and query', () => {
    expect(queryTypes).toHaveProperty('duplicateInboxQuerySchema');
    expect(duplicateQueries).toHaveProperty('listDuplicateInbox');
    expect(core).toHaveProperty('duplicateInboxQuerySchema');
    expect(core).toHaveProperty('listDuplicateInbox');
    expect(core).toHaveProperty('getNextDuplicateGroupId');
    expect(core).toHaveProperty('getPreviousDuplicateGroupId');
  });

  it('strictly validates and normalizes URL-backed query state', () => {
    expect(
      queryTypes.duplicateInboxQuerySchema.parse({
        queue: 'high-confidence',
        correspondent: '  Alice  ',
        limit: '25',
      }),
    ).toEqual({
      queue: 'high-confidence',
      correspondent: 'Alice',
      limit: 25,
    });

    expect(queryTypes.duplicateInboxQuerySchema.safeParse({ offset: '25' }).success).toBe(false);
    const cursor = queryTypes.encodeDuplicateInboxCursor({
      confidenceScore: 0.95,
      createdAt: '2024-01-10T00:00:00Z',
      id: 'group-1',
    });
    expect(queryTypes.decodeDuplicateInboxCursor(cursor)).toEqual({
      confidenceScore: 0.95,
      createdAt: '2024-01-10T00:00:00Z',
      id: 'group-1',
    });
    expect(queryTypes.decodeDuplicateInboxCursor(`${cursor}=`)).toBeNull();
    expect(queryTypes.decodeDuplicateInboxCursor(`${cursor}junk`)).toBeNull();
    expect(
      queryTypes.duplicateInboxQuerySchema.safeParse({
        queue: 'pending',
        cursor: 'not-a-cursor',
      }).success,
    ).toBe(false);
    expect(
      queryTypes.duplicateInboxQuerySchema.safeParse({
        queue: 'pending',
        cursor: queryTypes.encodeDuplicateInboxCursor({
          confidenceScore: 0.95,
          createdAt: 'x',
          id: 'group-1',
        }),
      }).success,
    ).toBe(false);
  });

  it('lists pending, high-confidence, ambiguous, ignored, and deleted queues', () => {
    insertTestData(db);
    db.insert(duplicateGroup)
      .values([
        {
          id: 'grp-ignored',
          confidenceScore: 0.8,
          algorithmVersion: 'v1',
          status: 'ignored',
          createdAt: '2024-03-10T00:00:00Z',
          updatedAt: '2024-03-10T00:00:00Z',
        },
        {
          id: 'grp-deleted',
          confidenceScore: 0.7,
          algorithmVersion: 'v1',
          status: 'deleted',
          createdAt: '2024-04-10T00:00:00Z',
          updatedAt: '2024-04-10T00:00:00Z',
        },
        {
          id: 'grp-false-positive',
          confidenceScore: 0.99,
          algorithmVersion: 'v1',
          status: 'false_positive',
          createdAt: '2024-05-10T00:00:00Z',
          updatedAt: '2024-05-10T00:00:00Z',
        },
      ])
      .run();

    const list = (queue: queryTypes.DuplicateInboxQueue) =>
      duplicateQueries.listDuplicateInbox(db, { queue, limit: 50 });

    expect(list('pending').items.map((group) => group.id)).toEqual(['grp-1', 'grp-2']);
    expect(list('high-confidence').items.map((group) => group.id)).toEqual(['grp-1']);
    expect(list('ambiguous').items.map((group) => group.id)).toEqual(['grp-2']);
    expect(list('ignored').items.map((group) => group.id)).toEqual(['grp-ignored']);
    expect(list('deleted').items.map((group) => group.id)).toEqual(['grp-deleted']);
  });

  it('returns queue counts and excludes false positives from review queues', () => {
    insertTestData(db);
    db.insert(duplicateGroup)
      .values([
        {
          id: 'grp-ignored',
          confidenceScore: 0.8,
          algorithmVersion: 'v1',
          status: 'ignored',
          createdAt: '2024-03-10T00:00:00Z',
          updatedAt: '2024-03-10T00:00:00Z',
        },
        {
          id: 'grp-deleted',
          confidenceScore: 0.7,
          algorithmVersion: 'v1',
          status: 'deleted',
          createdAt: '2024-04-10T00:00:00Z',
          updatedAt: '2024-04-10T00:00:00Z',
        },
        {
          id: 'grp-false-positive',
          confidenceScore: 0.99,
          algorithmVersion: 'v1',
          status: 'false_positive',
          createdAt: '2024-05-10T00:00:00Z',
          updatedAt: '2024-05-10T00:00:00Z',
        },
      ])
      .run();

    const page = duplicateQueries.listDuplicateInbox(db, { queue: 'pending', limit: 50 });

    expect(page.counts).toEqual({
      pending: 2,
      highConfidence: 1,
      ambiguous: 1,
      ignored: 1,
      deleted: 1,
    });
  });

  it('filters groups and queue counts by member correspondent while keeping totalDeleted global', () => {
    insertTestData(db);
    db.insert(duplicateGroup)
      .values({
        id: 'grp-deleted',
        confidenceScore: 0.7,
        algorithmVersion: 'v1',
        status: 'deleted',
        createdAt: '2024-04-10T00:00:00Z',
        updatedAt: '2024-04-10T00:00:00Z',
      })
      .run();

    const page = duplicateQueries.listDuplicateInbox(db, {
      queue: 'pending',
      correspondent: 'Alice',
      limit: 50,
    });

    expect(page.items.map((group) => group.id)).toEqual(['grp-1']);
    expect(page.counts).toEqual({
      pending: 1,
      highConfidence: 1,
      ambiguous: 0,
      ignored: 0,
      deleted: 0,
    });
    expect(page.totalDeleted).toBe(1);
  });

  it('applies inbox confidence filters to items and queue counts while keeping totalDeleted global', () => {
    insertTestData(db);
    db.insert(duplicateGroup)
      .values({
        id: 'grp-deleted',
        confidenceScore: 0.7,
        algorithmVersion: 'v1',
        status: 'deleted',
        createdAt: '2024-04-10T00:00:00Z',
        updatedAt: '2024-04-10T00:00:00Z',
      })
      .run();

    const page = duplicateQueries.listDuplicateInbox(db, {
      queue: 'pending',
      minConfidence: 0.9,
      maxConfidence: 0.96,
      limit: 50,
    });

    expect(page.items.map((group) => group.id)).toEqual(['grp-1']);
    expect(page.counts).toEqual({
      pending: 1,
      highConfidence: 1,
      ambiguous: 0,
      ignored: 0,
      deleted: 0,
    });
    expect(page.totalDeleted).toBe(1);
  });

  it('uses a stable confidence, creation time, and id cursor without offset scans', () => {
    insertTestData(db);
    db.insert(duplicateGroup)
      .values([
        {
          id: 'grp-3',
          confidenceScore: 0.95,
          algorithmVersion: 'v1',
          createdAt: '2024-01-10T00:00:00Z',
          updatedAt: '2024-01-10T00:00:00Z',
        },
        {
          id: 'grp-0',
          confidenceScore: 0.95,
          algorithmVersion: 'v1',
          createdAt: '2024-01-10T00:00:00Z',
          updatedAt: '2024-01-10T00:00:00Z',
        },
        {
          id: 'grp-recent',
          confidenceScore: 0.95,
          algorithmVersion: 'v1',
          createdAt: '2024-01-11T00:00:00Z',
          updatedAt: '2024-01-11T00:00:00Z',
        },
      ])
      .run();

    const first = duplicateQueries.listDuplicateInbox(db, { queue: 'pending', limit: 3 });
    expect(first.items.map((group) => group.id)).toEqual(['grp-recent', 'grp-3', 'grp-1']);
    expect(first.nextCursor).not.toBeNull();

    db.insert(duplicateGroup)
      .values({
        id: 'grp-new',
        confidenceScore: 0.99,
        algorithmVersion: 'v1',
        createdAt: '2024-06-10T00:00:00Z',
        updatedAt: '2024-06-10T00:00:00Z',
      })
      .run();

    const second = duplicateQueries.listDuplicateInbox(db, {
      queue: 'pending',
      cursor: first.nextCursor!,
      limit: 3,
    });

    expect(second.items.map((group) => group.id)).toEqual(['grp-0', 'grp-2']);
    expect(new Set([...first.items, ...second.items].map((group) => group.id)).size).toBe(5);
    expect(second.nextCursor).toBeNull();
  });

  it('paginates three stable pages across 50k tied groups using the inbox index', async () => {
    const handle = createDatabaseWithHandle(':memory:');
    await migrateDatabase(handle.sqlite);

    const totalGroups = 50_100;
    const expectedCounts = {
      pending: 0,
      highConfidence: 0,
      ambiguous: 0,
      ignored: 0,
      deleted: 0,
    };
    const insert = handle.sqlite.prepare(`
      INSERT INTO duplicate_group (
        id, confidence_score, algorithm_version, status, created_at, updated_at
      ) VALUES (?, ?, 'v1', ?, ?, ?)
    `);
    const insertAll = handle.sqlite.transaction(() => {
      for (let index = 0; index < totalGroups; index++) {
        const confidenceScore = 0.9 + (index % 11) / 100;
        const status = index % 17 === 0 ? 'ignored' : 'pending';
        const createdAt = `2024-01-${String((index % 5) + 10).padStart(2, '0')}T00:00:00Z`;
        insert.run(
          `bulk-${String(index).padStart(6, '0')}`,
          confidenceScore,
          status,
          createdAt,
          createdAt,
        );
        if (status === 'ignored') {
          expectedCounts.ignored++;
        } else {
          expectedCounts.pending++;
          if (confidenceScore >= 0.95) {
            expectedCounts.highConfidence++;
          } else {
            expectedCounts.ambiguous++;
          }
        }
      }
    });
    insertAll();

    const pages = [];
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 3; pageNumber++) {
      const page = duplicateQueries.listDuplicateInbox(handle.db, {
        queue: 'pending',
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
    }

    const ids = pages.flatMap((page) => page.items.map((group) => group.id));
    expect(ids).toHaveLength(300);
    expect(new Set(ids).size).toBe(300);
    expect(pages.every((page) => page.counts.pending === expectedCounts.pending)).toBe(true);
    expect(
      pages.every((page) => page.counts.highConfidence === expectedCounts.highConfidence),
    ).toBe(true);
    expect(pages.every((page) => page.counts.ambiguous === expectedCounts.ambiguous)).toBe(true);
    expect(pages.every((page) => page.counts.ignored === expectedCounts.ignored)).toBe(true);
    expect(pages.every((page) => page.nextCursor !== null)).toBe(true);

    const queryPlan = handle.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id
         FROM duplicate_group
         WHERE status = 'pending'
           AND (
             confidence_score < ?
             OR (confidence_score = ? AND created_at < ?)
             OR (confidence_score = ? AND created_at = ? AND id < ?)
           )
         ORDER BY confidence_score DESC, created_at DESC, id DESC
         LIMIT 101`,
      )
      .all(0.95, 0.95, '2024-01-12T00:00:00Z', 0.95, '2024-01-12T00:00:00Z', 'bulk-025000') as {
      detail: string;
    }[];
    const planDetails = queryPlan.map(({ detail }) => detail).join('\n');
    expect(planDetails).toContain('idx_dg_inbox_order');
    expect(planDetails).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    const inboxIndex = handle.sqlite
      .prepare(
        `SELECT sql FROM sqlite_master
         WHERE type = 'index' AND name = 'idx_dg_inbox_order'`,
      )
      .get() as { sql: string };
    expect(
      inboxIndex.sql
        .toLowerCase()
        .replaceAll('`', '')
        .replaceAll('"', '')
        .replace(/\s+/g, ' ')
        .replaceAll(', ', ','),
    ).toContain('on duplicate_group (status,confidence_score desc,created_at desc,id desc)');
  }, 15_000);
});

function insertTestData(db: AppDatabase) {
  // Insert documents
  db.insert(document)
    .values([
      {
        id: 'doc-1',
        paperlessId: 1,
        title: 'Invoice A',
        correspondent: 'Alice',
        documentType: 'Invoice',
        tagsJson: '["finance"]',
        createdDate: '2024-01-01',
        syncedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'doc-2',
        paperlessId: 2,
        title: 'Invoice B',
        correspondent: 'Alice',
        documentType: 'Invoice',
        tagsJson: '["finance","tax"]',
        createdDate: '2024-01-02',
        syncedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'doc-3',
        paperlessId: 3,
        title: 'Receipt C',
        correspondent: 'Bob',
        documentType: 'Receipt',
        tagsJson: '["expense"]',
        createdDate: '2024-02-01',
        syncedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'doc-4',
        paperlessId: 4,
        title: 'Receipt D',
        correspondent: 'Bob',
        documentType: 'Receipt',
        tagsJson: null,
        createdDate: '2024-02-02',
        syncedAt: '2024-01-01T00:00:00Z',
      },
    ])
    .run();

  // Insert content for doc-1 and doc-2
  db.insert(documentContent)
    .values([
      { id: 'cnt-1', documentId: 'doc-1', fullText: 'Invoice text A', wordCount: 3 },
      { id: 'cnt-2', documentId: 'doc-2', fullText: 'Invoice text B', wordCount: 3 },
    ])
    .run();

  // Group 1: high confidence, pending (doc-1 primary, doc-2 non-primary)
  db.insert(duplicateGroup)
    .values({
      id: 'grp-1',
      confidenceScore: 0.95,
      jaccardSimilarity: 0.9,
      fuzzyTextRatio: 0.88,
      algorithmVersion: 'v1',
      createdAt: '2024-01-10T00:00:00Z',
      updatedAt: '2024-01-10T00:00:00Z',
    })
    .run();

  db.insert(duplicateMember)
    .values([
      { id: 'mem-1', groupId: 'grp-1', documentId: 'doc-1', isPrimary: true },
      { id: 'mem-2', groupId: 'grp-1', documentId: 'doc-2', isPrimary: false },
    ])
    .run();

  // Group 2: lower confidence, pending (doc-3, doc-4)
  db.insert(duplicateGroup)
    .values({
      id: 'grp-2',
      confidenceScore: 0.6,
      algorithmVersion: 'v1',
      createdAt: '2024-02-10T00:00:00Z',
      updatedAt: '2024-02-10T00:00:00Z',
    })
    .run();

  db.insert(duplicateMember)
    .values([
      { id: 'mem-3', groupId: 'grp-2', documentId: 'doc-3', isPrimary: false },
      { id: 'mem-4', groupId: 'grp-2', documentId: 'doc-4', isPrimary: false },
    ])
    .run();
}

describe('getDuplicateGroups', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  it('returns empty for empty database', () => {
    const result = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );
    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('returns groups with memberCount and primaryDocumentTitle', () => {
    insertTestData(db);
    const result = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );

    expect(result.items).toHaveLength(2);
    expect(result.total).toBe(2);

    // grp-1 first (higher confidence, desc order)
    const g1 = result.items[0];
    expect(g1.id).toBe('grp-1');
    expect(g1.confidenceScore).toBe(0.95);
    expect(g1.memberCount).toBe(2);
    expect(g1.primaryDocumentTitle).toBe('Invoice A');

    // grp-2 has no primary document
    const g2 = result.items[1];
    expect(g2.id).toBe('grp-2');
    expect(g2.memberCount).toBe(2);
    expect(g2.primaryDocumentTitle).toBeNull();
  });

  it('filters by minConfidence', () => {
    insertTestData(db);
    const result = getDuplicateGroups(
      db,
      { minConfidence: 0.8, sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('grp-1');
  });

  it('filters by maxConfidence', () => {
    insertTestData(db);
    const result = getDuplicateGroups(
      db,
      { maxConfidence: 0.7, sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('grp-2');
  });

  it('filters by status', () => {
    insertTestData(db);
    setGroupStatus(db, 'grp-1', 'ignored');

    const ignored = getDuplicateGroups(
      db,
      { status: ['ignored'], sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );
    expect(ignored.items).toHaveLength(1);
    expect(ignored.items[0].id).toBe('grp-1');

    const pending = getDuplicateGroups(
      db,
      { status: ['pending'], sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );
    expect(pending.items).toHaveLength(1);
    expect(pending.items[0].id).toBe('grp-2');
  });

  it('filters by multiple statuses', () => {
    insertTestData(db);
    setGroupStatus(db, 'grp-1', 'deleted');

    const result = getDuplicateGroups(
      db,
      { status: ['pending', 'deleted'], sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );
    expect(result.items).toHaveLength(2);
  });

  it('sorts by confidence desc (default)', () => {
    insertTestData(db);
    const result = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );

    expect(result.items[0].confidenceScore).toBeGreaterThan(result.items[1].confidenceScore);
  });

  it('sorts by confidence asc', () => {
    insertTestData(db);
    const result = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'asc' },
      { limit: 50, offset: 0 },
    );

    expect(result.items[0].confidenceScore).toBeLessThan(result.items[1].confidenceScore);
  });

  it('sorts by created_at', () => {
    insertTestData(db);
    const result = getDuplicateGroups(
      db,
      { sortBy: 'created_at', sortOrder: 'asc' },
      { limit: 50, offset: 0 },
    );

    expect(result.items[0].id).toBe('grp-1'); // earlier createdAt
    expect(result.items[1].id).toBe('grp-2');
  });

  it('paginates correctly', () => {
    insertTestData(db);
    const page1 = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 1, offset: 0 },
    );
    const page2 = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 1, offset: 1 },
    );

    expect(page1.items).toHaveLength(1);
    expect(page2.items).toHaveLength(1);
    expect(page1.total).toBe(2);
    expect(page2.total).toBe(2);
    expect(page1.items[0].id).not.toBe(page2.items[0].id);
  });

  it('orders tied groups deterministically by id across offset pages without repeating or skipping', () => {
    const now = '2024-02-01T00:00:00Z';
    const tiedIds = ['grp-c', 'grp-a', 'grp-f', 'grp-b', 'grp-e', 'grp-d'];
    for (let i = 0; i < tiedIds.length; i++) {
      const groupId = tiedIds[i];
      const docA = `tie-doc-${i}-a`;
      const docB = `tie-doc-${i}-b`;
      db.insert(document)
        .values([
          { id: docA, paperlessId: 1000 + i * 2, title: `Tie ${groupId} A`, syncedAt: now },
          { id: docB, paperlessId: 1001 + i * 2, title: `Tie ${groupId} B`, syncedAt: now },
        ])
        .run();
      db.insert(duplicateGroup)
        .values({
          id: groupId,
          confidenceScore: 0.95,
          algorithmVersion: 'v1',
          status: 'pending',
          createdAt: now,
          updatedAt: now,
        })
        .run();
      db.insert(duplicateMember)
        .values([
          { id: `tie-mem-${i}-a`, groupId, documentId: docA, isPrimary: true },
          { id: `tie-mem-${i}-b`, groupId, documentId: docB, isPrimary: false },
        ])
        .run();
    }

    for (const sortBy of ['confidence', 'created_at', 'member_count'] as const) {
      const expectedDesc = ['grp-f', 'grp-e', 'grp-d', 'grp-c', 'grp-b', 'grp-a'];
      const descPages = [0, 2, 4].flatMap(
        (offset) =>
          getDuplicateGroups(db, { sortBy, sortOrder: 'desc' }, { limit: 2, offset }).items,
      );
      expect(descPages.map((g) => g.id)).toEqual(expectedDesc);

      const expectedAsc = ['grp-a', 'grp-b', 'grp-c', 'grp-d', 'grp-e', 'grp-f'];
      const ascPages = [0, 2, 4].flatMap(
        (offset) =>
          getDuplicateGroups(db, { sortBy, sortOrder: 'asc' }, { limit: 2, offset }).items,
      );
      expect(ascPages.map((g) => g.id)).toEqual(expectedAsc);
    }
  });

  it('treats status=all as an unfiltered non-deleted status query and preserves includeDeleted', () => {
    insertTestData(db);
    setGroupStatus(db, 'grp-1', 'false_positive');
    db.insert(duplicateGroup)
      .values({
        id: 'grp-ignored',
        confidenceScore: 0.55,
        algorithmVersion: 'v1',
        status: 'ignored',
        createdAt: '2024-01-03T00:00:00Z',
        updatedAt: '2024-01-03T00:00:00Z',
      })
      .run();
    db.insert(duplicateGroup)
      .values({
        id: 'grp-deleted',
        confidenceScore: 0.45,
        algorithmVersion: 'v1',
        status: 'deleted',
        createdAt: '2024-01-04T00:00:00Z',
        updatedAt: '2024-01-04T00:00:00Z',
      })
      .run();

    const parsedAll = queryTypes.duplicateGroupFiltersSchema.parse({ status: 'all' });
    expect(parsedAll.status).toBeUndefined();

    const withoutDeleted = getDuplicateGroups(db, parsedAll, { limit: 50, offset: 0 });
    expect(withoutDeleted.items.map((item) => item.status).sort()).toEqual([
      'false_positive',
      'ignored',
      'pending',
    ]);

    const parsedAllWithDeleted = queryTypes.duplicateGroupFiltersSchema.parse({
      status: 'all',
      includeDeleted: 'true',
    });
    expect(parsedAllWithDeleted.status).toBeUndefined();

    const withDeleted = getDuplicateGroups(db, parsedAllWithDeleted, { limit: 50, offset: 0 });
    expect(withDeleted.items.map((item) => item.status).sort()).toEqual([
      'deleted',
      'false_positive',
      'ignored',
      'pending',
    ]);
  });
});

describe('getDuplicateGroup', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  it('returns null for non-existent ID', () => {
    expect(getDuplicateGroup(db, 'nonexistent')).toBeNull();
  });

  it('includes stored file facts in full and light duplicate group details', () => {
    insertTestData(db);
    db.update(document)
      .set({
        originalFileName: 'synthetic-scan.pdf',
        archiveSerialNumber: 42,
        pageCount: 7,
        mimeType: 'application/pdf',
        originalSize: 1234,
        archiveSize: 567,
      })
      .run();
    for (const detail of [getDuplicateGroup(db, 'grp-1'), getDuplicateGroupLight(db, 'grp-1')]) {
      expect(
        detail!.members.map(
          ({
            originalFileName,
            archiveSerialNumber,
            pageCount,
            mimeType,
            originalSize,
            archiveSize,
          }) => ({
            originalFileName,
            archiveSerialNumber,
            pageCount,
            mimeType,
            originalSize,
            archiveSize,
          }),
        ),
      ).toEqual([
        {
          originalFileName: 'synthetic-scan.pdf',
          archiveSerialNumber: 42,
          pageCount: 7,
          mimeType: 'application/pdf',
          originalSize: 1234,
          archiveSize: 567,
        },
        {
          originalFileName: 'synthetic-scan.pdf',
          archiveSerialNumber: 42,
          pageCount: 7,
          mimeType: 'application/pdf',
          originalSize: 1234,
          archiveSize: 567,
        },
      ]);
    }
  });

  it('returns full group with members including content', () => {
    insertTestData(db);
    const result = getDuplicateGroup(db, 'grp-1');

    expect(result).not.toBeNull();
    expect(result!.id).toBe('grp-1');
    expect(result!.confidenceScore).toBe(0.95);
    expect(result!.jaccardSimilarity).toBe(0.9);
    expect(result!.fuzzyTextRatio).toBe(0.88);
    expect(result!.algorithmVersion).toBe('v1');
    expect(result!.status).toBe('pending');
    expect(result!.members).toHaveLength(2);

    const primary = result!.members.find((m) => m.isPrimary);
    expect(primary).toBeDefined();
    expect(primary!.title).toBe('Invoice A');
    expect(primary!.content).not.toBeNull();
    expect(primary!.content!.fullText).toBe('Invoice text A');
    expect(primary!.content!.wordCount).toBe(3);
  });

  it('returns bounded explanations on the requested detail without exposing normalized OCR', () => {
    insertTestData(db);
    db.update(documentContent)
      .set({
        normalizedText: 'invoice number inv-2024-001 date 15/01/2024 total £1234.56',
      })
      .where(eq(documentContent.documentId, 'doc-1'))
      .run();
    db.update(documentContent)
      .set({
        normalizedText: 'invoice number inv-2024-001 date 16/01/2024 total £1234.56',
      })
      .where(eq(documentContent.documentId, 'doc-2'))
      .run();

    const result = getDuplicateGroup(db, 'grp-1');

    expect(result?.matchExplanation).toEqual({
      primaryDocumentId: 'doc-1',
      comparisons: [
        expect.objectContaining({
          documentId: 'doc-2',
          shared: expect.arrayContaining([
            expect.objectContaining({ category: 'amount', values: ['1234.56 GBP'] }),
            expect.objectContaining({ category: 'identifier', values: ['inv2024001'] }),
          ]),
          differences: expect.arrayContaining([
            expect.objectContaining({
              category: 'date',
              primaryValues: ['2024-01-15'],
              comparisonValues: ['2024-01-16'],
            }),
          ]),
        }),
      ],
    });
    expect(JSON.stringify(result)).not.toContain('normalizedText');
    expect(JSON.stringify(result)).not.toContain('date 15/01/2024');

    const list = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );
    expect(list.items[0]).not.toHaveProperty('matchExplanation');
    expect(JSON.stringify(list)).not.toContain('1234.56');
  });

  it.each([
    ['full', getDuplicateGroup],
    ['light', getDuplicateGroupLight],
  ] as const)(
    'uses the configured long OCR sample in the %s match explanation',
    (_kind, getDetail) => {
      insertTestData(db);
      const prefix = 'page text '.repeat(5_550);
      const suffix = 'page text '.repeat(3_000);
      for (const [id, date, outOfRangeDate] of [
        ['doc-1', '15/01/2024', '25/02/2024'],
        ['doc-2', '16/01/2024', '26/02/2024'],
      ]) {
        db.update(documentContent)
          .set({ normalizedText: `${prefix}date ${date}\n${suffix}date ${outOfRangeDate}` })
          .where(eq(documentContent.documentId, id))
          .run();
      }

      setDedupConfig(db, { fuzzySampleSize: 10_000 });
      expect(getDetail(db, 'grp-1')?.matchExplanation?.comparisons[0].differences).toEqual([]);

      setDedupConfig(db, { fuzzySampleSize: 80_000 });
      expect(
        getDetail(db, 'grp-1')?.matchExplanation?.comparisons[0].differences.find(
          ({ category }) => category === 'date',
        ),
      ).toMatchObject({ primaryValues: ['2024-01-15'], comparisonValues: ['2024-01-16'] });
    },
  );

  it('builds explanations for the light detail without returning OCR text', () => {
    insertTestData(db);
    db.update(documentContent)
      .set({ normalizedText: null, fullText: 'Total £25.00 reference 12345678' })
      .where(eq(documentContent.documentId, 'doc-1'))
      .run();
    db.update(documentContent)
      .set({ normalizedText: null, fullText: 'Total £25.00 reference 12345678' })
      .where(eq(documentContent.documentId, 'doc-2'))
      .run();

    const result = getDuplicateGroupLight(db, 'grp-1');

    expect(result?.matchExplanation?.comparisons[0].shared).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'amount', values: ['25.00 GBP'] }),
        expect.objectContaining({ category: 'reference', values: ['12345678'] }),
      ]),
    );
    expect(result?.members.every((member) => member.content?.fullText === null)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('normalizedText');
    expect(JSON.stringify(result)).not.toContain('total £25.00');
  });

  it('orders members and explanations independently of membership insertion order', () => {
    insertTestData(db);
    db.insert(documentContent)
      .values([
        {
          id: 'cnt-3',
          documentId: 'doc-3',
          normalizedText: 'total £25.00 reference 12345678',
        },
        {
          id: 'cnt-4',
          documentId: 'doc-4',
          normalizedText: 'total £25.00 reference 12345678',
        },
      ])
      .run();
    db.insert(duplicateGroup)
      .values([
        {
          id: 'grp-order-a',
          confidenceScore: 0.9,
          algorithmVersion: 'v1',
          createdAt: '2024-03-01T00:00:00Z',
          updatedAt: '2024-03-01T00:00:00Z',
        },
        {
          id: 'grp-order-b',
          confidenceScore: 0.9,
          algorithmVersion: 'v1',
          createdAt: '2024-03-01T00:00:00Z',
          updatedAt: '2024-03-01T00:00:00Z',
        },
      ])
      .run();
    db.insert(duplicateMember)
      .values([
        { id: 'order-a-4', groupId: 'grp-order-a', documentId: 'doc-4', isPrimary: true },
        { id: 'order-a-2', groupId: 'grp-order-a', documentId: 'doc-2', isPrimary: false },
        { id: 'order-a-1', groupId: 'grp-order-a', documentId: 'doc-1', isPrimary: false },
        { id: 'order-a-3', groupId: 'grp-order-a', documentId: 'doc-3', isPrimary: false },
        { id: 'order-b-1', groupId: 'grp-order-b', documentId: 'doc-1', isPrimary: false },
        { id: 'order-b-3', groupId: 'grp-order-b', documentId: 'doc-3', isPrimary: false },
        { id: 'order-b-2', groupId: 'grp-order-b', documentId: 'doc-2', isPrimary: false },
        { id: 'order-b-4', groupId: 'grp-order-b', documentId: 'doc-4', isPrimary: true },
      ])
      .run();

    const first = getDuplicateGroupLight(db, 'grp-order-a');
    const second = getDuplicateGroupLight(db, 'grp-order-b');

    expect(first?.members.map((member) => member.documentId)).toEqual([
      'doc-4',
      'doc-1',
      'doc-2',
      'doc-3',
    ]);
    expect(second?.members.map((member) => member.documentId)).toEqual(
      first?.members.map((member) => member.documentId),
    );
    expect(first?.matchExplanation).toEqual(second?.matchExplanation);
    expect(first?.matchExplanation?.comparisons.map((comparison) => comparison.documentId)).toEqual(
      ['doc-1', 'doc-2', 'doc-3'],
    );
  });

  it('members have correct tags parsed', () => {
    insertTestData(db);
    const result = getDuplicateGroup(db, 'grp-1');

    const mem1 = result!.members.find((m) => m.documentId === 'doc-1');
    const mem2 = result!.members.find((m) => m.documentId === 'doc-2');

    expect(mem1!.tags).toEqual(['finance']);
    expect(mem2!.tags).toEqual(['finance', 'tax']);
  });

  it('members with null tagsJson get empty array', () => {
    insertTestData(db);
    const result = getDuplicateGroup(db, 'grp-2');

    const mem4 = result!.members.find((m) => m.documentId === 'doc-4');
    expect(mem4!.tags).toEqual([]);
  });
});

describe('getDuplicateStats', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  it('returns zero counts for empty database', () => {
    const stats = getDuplicateStats(db);

    expect(stats.totalGroups).toBe(0);
    expect(stats.pendingGroups).toBe(0);
    expect(stats.falsePositiveGroups).toBe(0);
    expect(stats.ignoredGroups).toBe(0);
    expect(stats.deletedGroups).toBe(0);
    expect(stats.topCorrespondents).toEqual([]);
    expect(stats.confidenceDistribution).toHaveLength(6);
    expect(stats.confidenceDistribution.every((b) => b.count === 0)).toBe(true);
  });

  it('returns correct totals and histogram buckets', () => {
    insertTestData(db);
    setGroupStatus(db, 'grp-1', 'ignored');

    const stats = getDuplicateStats(db);

    expect(stats.totalGroups).toBe(2);
    expect(stats.pendingGroups).toBe(1);
    expect(stats.ignoredGroups).toBe(1);
    expect(stats.deletedGroups).toBe(0);

    // grp-1 at 0.95 -> "95-100%" bucket
    const bucket95 = stats.confidenceDistribution.find((b) => b.label === '95-100%');
    expect(bucket95!.count).toBe(1);

    // grp-2 at 0.6 -> "50-75%" bucket
    const bucket50 = stats.confidenceDistribution.find((b) => b.label === '50-75%');
    expect(bucket50!.count).toBe(1);
  });

  it('returns topCorrespondents', () => {
    insertTestData(db);
    const stats = getDuplicateStats(db);

    expect(stats.topCorrespondents.length).toBeGreaterThanOrEqual(1);
    // Alice is in grp-1 (doc-1, doc-2), Bob in grp-2 (doc-3, doc-4) => each has 1 group
    const alice = stats.topCorrespondents.find((c) => c.correspondent === 'Alice');
    const bob = stats.topCorrespondents.find((c) => c.correspondent === 'Bob');
    expect(alice).toBeDefined();
    expect(bob).toBeDefined();
    expect(alice!.groupCount).toBe(1);
    expect(bob!.groupCount).toBe(1);
  });
});

describe('setPrimaryDocument', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
  });

  it('sets a new primary document', () => {
    const result = setPrimaryDocument(db, 'grp-1', 'doc-2');
    expect(result).toBe(true);

    const group = getDuplicateGroup(db, 'grp-1');
    const primary = group!.members.find((m) => m.isPrimary);
    expect(primary!.documentId).toBe('doc-2');
  });

  it('returns false for missing group', () => {
    expect(setPrimaryDocument(db, 'nonexistent', 'doc-1')).toBe(false);
  });

  it('returns false for non-member document', () => {
    // doc-3 is not in grp-1
    expect(setPrimaryDocument(db, 'grp-1', 'doc-3')).toBe(false);
  });
});

describe('setGroupStatus', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
  });

  it('sets group status to ignored', () => {
    const result = setGroupStatus(db, 'grp-1', 'ignored');
    expect(result).toBe(true);

    const group = getDuplicateGroup(db, 'grp-1');
    expect(group!.status).toBe('ignored');
  });

  it('sets group status to deleted', () => {
    const result = setGroupStatus(db, 'grp-1', 'deleted');
    expect(result).toBe(true);

    const group = getDuplicateGroup(db, 'grp-1');
    expect(group!.status).toBe('deleted');
  });

  it('returns false for missing group', () => {
    expect(setGroupStatus(db, 'nonexistent', 'ignored')).toBe(false);
  });

  it('throws StatusTransitionError when reopening a deleted group', () => {
    setGroupStatus(db, 'grp-1', 'deleted');
    expect(() => setGroupStatus(db, 'grp-1', 'pending')).toThrow(StatusTransitionError);
    // Status remains deleted
    expect(getDuplicateGroup(db, 'grp-1')!.status).toBe('deleted');
  });

  it('allows transitions between non-deleted statuses', () => {
    setGroupStatus(db, 'grp-1', 'false_positive');
    expect(getDuplicateGroup(db, 'grp-1')!.status).toBe('false_positive');

    const result = setGroupStatus(db, 'grp-1', 'pending');
    expect(result).toBe(true);
    expect(getDuplicateGroup(db, 'grp-1')!.status).toBe('pending');
  });

  it('returns true when setting deleted group to deleted (idempotent)', () => {
    setGroupStatus(db, 'grp-1', 'deleted');
    expect(setGroupStatus(db, 'grp-1', 'deleted')).toBe(true);
  });
});

describe('deleteDuplicateGroup', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
  });

  it('deletes a group and its members via cascade', () => {
    const result = deleteDuplicateGroup(db, 'grp-1');
    expect(result).toBe(true);

    expect(getDuplicateGroup(db, 'grp-1')).toBeNull();

    // Members should be cascade-deleted
    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, 'grp-1'))
      .all();
    expect(members).toHaveLength(0);
  });

  it('returns false for missing group', () => {
    expect(deleteDuplicateGroup(db, 'nonexistent')).toBe(false);
  });
});

describe('batchSetStatus', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
  });

  it('batch sets status to ignored', () => {
    const { updated } = batchSetStatus(db, ['grp-1', 'grp-2'], 'ignored');
    expect(updated).toBe(2);

    expect(getDuplicateGroup(db, 'grp-1')!.status).toBe('ignored');
    expect(getDuplicateGroup(db, 'grp-2')!.status).toBe('ignored');
  });

  it('batch sets status to deleted', () => {
    const { updated } = batchSetStatus(db, ['grp-1', 'grp-2'], 'deleted');
    expect(updated).toBe(2);

    expect(getDuplicateGroup(db, 'grp-1')!.status).toBe('deleted');
    expect(getDuplicateGroup(db, 'grp-2')!.status).toBe('deleted');
  });

  it('returns correct updated count for non-existent IDs', () => {
    const { updated } = batchSetStatus(db, ['grp-1', 'nonexistent'], 'ignored');
    expect(updated).toBe(1);
  });

  it('skips groups in deleted status', () => {
    setGroupStatus(db, 'grp-1', 'deleted');
    const { updated } = batchSetStatus(db, ['grp-1', 'grp-2'], 'pending');
    expect(updated).toBe(1);
    // grp-1 remains deleted
    expect(getDuplicateGroup(db, 'grp-1')!.status).toBe('deleted');
    expect(getDuplicateGroup(db, 'grp-2')!.status).toBe('pending');
  });
});

describe('purgeDeletedGroups', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
  });

  it('removes all groups with deleted status', () => {
    setGroupStatus(db, 'grp-1', 'deleted');
    const { purged } = purgeDeletedGroups(db);
    expect(purged).toBe(1);
    expect(getDuplicateGroup(db, 'grp-1')).toBeNull();
    // grp-2 (pending) still exists
    expect(getDuplicateGroup(db, 'grp-2')).not.toBeNull();
  });

  it('returns zero when no deleted groups exist', () => {
    const { purged } = purgeDeletedGroups(db);
    expect(purged).toBe(0);
  });

  it('cascade-deletes members of purged groups', () => {
    setGroupStatus(db, 'grp-1', 'deleted');
    purgeDeletedGroups(db);
    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, 'grp-1'))
      .all();
    expect(members).toHaveLength(0);
  });
});

describe('getSimilarityGraph', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  it('returns empty graph for empty database', () => {
    const result = getSimilarityGraph(db, { maxGroups: 100 });
    expect(result.nodes).toEqual([]);
    expect(result.edges).toEqual([]);
    expect(result.totalGroupsMatched).toBe(0);
    expect(result.groupsIncluded).toBe(0);
  });

  it('returns nodes and edges for groups with members', () => {
    insertTestData(db);
    const result = getSimilarityGraph(db, { maxGroups: 100 });

    expect(result.totalGroupsMatched).toBe(2);
    expect(result.groupsIncluded).toBe(2);

    // 4 unique documents across 2 groups
    expect(result.nodes).toHaveLength(4);

    // Each group has 2 members => 1 edge per group = 2 edges
    expect(result.edges).toHaveLength(2);

    // Verify edge confidence scores
    const highEdge = result.edges.find((e) => e.groupId === 'grp-1');
    expect(highEdge).toBeDefined();
    expect(highEdge!.confidenceScore).toBe(0.95);
    expect(highEdge!.status).toBe('pending');
  });

  it('respects maxGroups limit', () => {
    insertTestData(db);
    const result = getSimilarityGraph(db, { maxGroups: 1 });

    expect(result.totalGroupsMatched).toBe(2);
    expect(result.groupsIncluded).toBe(1);

    // Only grp-1 (highest confidence) included
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].groupId).toBe('grp-1');

    // Only doc-1 and doc-2 (members of grp-1)
    expect(result.nodes).toHaveLength(2);
  });

  it('filters by minConfidence', () => {
    insertTestData(db);
    const result = getSimilarityGraph(db, { minConfidence: 0.8, maxGroups: 100 });

    expect(result.totalGroupsMatched).toBe(1);
    expect(result.groupsIncluded).toBe(1);
    expect(result.edges[0].groupId).toBe('grp-1');
  });

  it('filters by status', () => {
    insertTestData(db);
    setGroupStatus(db, 'grp-1', 'ignored');

    const result = getSimilarityGraph(db, { status: ['ignored'], maxGroups: 100 });

    expect(result.totalGroupsMatched).toBe(1);
    expect(result.groupsIncluded).toBe(1);
    expect(result.edges[0].groupId).toBe('grp-1');
  });

  it('computes groupCount per node', () => {
    insertTestData(db);

    // Add doc-1 to grp-2 as well so it appears in 2 groups
    db.insert(duplicateMember)
      .values({ id: 'mem-extra', groupId: 'grp-2', documentId: 'doc-1', isPrimary: false })
      .run();

    const result = getSimilarityGraph(db, { maxGroups: 100 });

    const doc1Node = result.nodes.find((n) => n.id === 'doc-1');
    expect(doc1Node).toBeDefined();
    expect(doc1Node!.groupCount).toBe(2);

    // doc-2 still in only 1 group
    const doc2Node = result.nodes.find((n) => n.id === 'doc-2');
    expect(doc2Node!.groupCount).toBe(1);
  });

  it('generates pairwise edges for groups with 3+ members', () => {
    insertTestData(db);

    // Add doc-3 to grp-1 (now has 3 members)
    db.insert(duplicateMember)
      .values({ id: 'mem-5', groupId: 'grp-1', documentId: 'doc-3', isPrimary: false })
      .run();

    const result = getSimilarityGraph(db, { maxGroups: 100 });

    // grp-1 has 3 members => C(3,2)=3 edges, grp-2 has 2 members => 1 edge = 4 total
    const grp1Edges = result.edges.filter((e) => e.groupId === 'grp-1');
    expect(grp1Edges).toHaveLength(3);
  });

  it('includes node metadata', () => {
    insertTestData(db);
    const result = getSimilarityGraph(db, { maxGroups: 100 });

    const doc1Node = result.nodes.find((n) => n.id === 'doc-1');
    expect(doc1Node).toBeDefined();
    expect(doc1Node!.paperlessId).toBe(1);
    expect(doc1Node!.title).toBe('Invoice A');
    expect(doc1Node!.correspondent).toBe('Alice');
    expect(doc1Node!.documentType).toBe('Invoice');
  });
});

describe('archiveAndDeleteMembers', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
  });

  it('snapshots member count and primary title, strips members', () => {
    archiveAndDeleteMembers(db, 'grp-1');

    const group = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'grp-1')).get();
    expect(group).toBeDefined();
    expect(group!.status).toBe('deleted');
    expect(group!.archivedMemberCount).toBe(2);
    expect(group!.archivedPrimaryTitle).toBe('Invoice A');
    expect(group!.deletedAt).toBeTruthy();

    // Members should be gone
    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, 'grp-1'))
      .all();
    expect(members).toHaveLength(0);
  });

  it('handles group with no primary document', () => {
    // grp-2 has no primary set
    archiveAndDeleteMembers(db, 'grp-2');

    const group = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'grp-2')).get();
    expect(group!.archivedMemberCount).toBe(2);
    expect(group!.archivedPrimaryTitle).toBeNull();
  });

  it('returns false for non-existent group', () => {
    expect(archiveAndDeleteMembers(db, 'nonexistent')).toBe(false);
  });
});

describe('getDuplicateGroups with includeDeleted', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
    // Archive grp-1 to make it deleted
    archiveAndDeleteMembers(db, 'grp-1');
  });

  it('excludes deleted groups by default', () => {
    const result = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'desc' },
      { limit: 50, offset: 0 },
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('grp-2');
    expect(result.total).toBe(1);
  });

  it('includes deleted groups when includeDeleted is true', () => {
    const result = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'desc', includeDeleted: true },
      { limit: 50, offset: 0 },
    );
    expect(result.items).toHaveLength(2);
    const deleted = result.items.find((g) => g.id === 'grp-1');
    expect(deleted).toBeDefined();
    expect(deleted!.status).toBe('deleted');
    expect(deleted!.memberCount).toBe(0);
    expect(deleted!.archivedMemberCount).toBe(2);
    expect(deleted!.primaryDocumentTitle).toBe('Invoice A');
  });

  it('shows deleted groups when explicit status filter includes deleted', () => {
    const result = getDuplicateGroups(
      db,
      { sortBy: 'confidence', sortOrder: 'desc', status: ['deleted'] },
      { limit: 50, offset: 0 },
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0].id).toBe('grp-1');
  });
});

describe('setGroupStatus archives on delete', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
  });

  it('archives and strips members when setting status to deleted', () => {
    setGroupStatus(db, 'grp-1', 'deleted');

    const group = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'grp-1')).get();
    expect(group!.status).toBe('deleted');
    expect(group!.archivedMemberCount).toBe(2);
    expect(group!.archivedPrimaryTitle).toBe('Invoice A');

    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, 'grp-1'))
      .all();
    expect(members).toHaveLength(0);
  });
});

describe('getDuplicateGroup detail for archived group', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
    archiveAndDeleteMembers(db, 'grp-1');
  });

  it('returns archived fields with empty members', () => {
    const detail = getDuplicateGroup(db, 'grp-1');
    expect(detail).toBeDefined();
    expect(detail!.status).toBe('deleted');
    expect(detail!.members).toHaveLength(0);
    expect(detail!.archivedMemberCount).toBe(2);
    expect(detail!.archivedPrimaryTitle).toBe('Invoice A');
    expect(detail!.deletedAt).toBeTruthy();
  });
});

describe('removeMemberFromGroup', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
  });

  it('removes a non-primary member from the group', () => {
    const result = removeMemberFromGroup(db, 'grp-1', 'mem-2');
    expect(result).toBe(true);

    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, 'grp-1'))
      .all();
    expect(members).toHaveLength(1);
    expect(members[0].id).toBe('mem-1');
  });

  it('throws PrimaryMemberError when removing primary member', () => {
    expect(() => removeMemberFromGroup(db, 'grp-1', 'mem-1')).toThrow(PrimaryMemberError);
  });

  it('returns false for non-existent member', () => {
    expect(removeMemberFromGroup(db, 'grp-1', 'nonexistent')).toBe(false);
  });

  it('auto-sets status to false_positive when group drops below 2 members', () => {
    removeMemberFromGroup(db, 'grp-1', 'mem-2');

    const group = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'grp-1')).get();
    expect(group!.status).toBe('false_positive');
  });

  it('keeps status unchanged when group still has 2+ members', () => {
    // Add a third member to grp-1
    db.insert(duplicateMember)
      .values({ id: 'mem-extra', groupId: 'grp-1', documentId: 'doc-3', isPrimary: false })
      .run();

    removeMemberFromGroup(db, 'grp-1', 'mem-2');

    const group = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'grp-1')).get();
    expect(group!.status).toBe('pending');
  });
});

describe('removeDocumentFromAllGroups', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    insertTestData(db);
  });

  it('removes a document from multiple groups and auto-resolves', () => {
    // Put doc-2 in grp-2 as well (it's already in grp-1)
    db.insert(duplicateMember)
      .values({ id: 'mem-cross', groupId: 'grp-2', documentId: 'doc-2', isPrimary: false })
      .run();

    const result = removeDocumentFromAllGroups(db, 'doc-2');

    expect(result.groupsAffected).toBe(2);
    // grp-1 had 2 members (doc-1, doc-2), now 1 → auto-resolved
    // grp-2 had 3 members (doc-3, doc-4, doc-2), now 2 → NOT auto-resolved
    expect(result.groupsAutoResolved).toBe(1);

    const grp1 = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'grp-1')).get();
    expect(grp1!.status).toBe('false_positive');

    const grp2 = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'grp-2')).get();
    expect(grp2!.status).toBe('pending');

    // doc-2 should have no member rows anywhere
    const members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.documentId, 'doc-2'))
      .all();
    expect(members).toHaveLength(0);
  });

  it('promotes a new primary when the deleted doc was primary in another group', () => {
    // Put doc-1 (primary of grp-1) into grp-2 as well, also as primary
    db.insert(duplicateMember)
      .values({ id: 'mem-cross-primary', groupId: 'grp-2', documentId: 'doc-1', isPrimary: true })
      .run();

    removeDocumentFromAllGroups(db, 'doc-1');

    // grp-2 still has doc-3 and doc-4, one of them should now be primary
    const grp2Members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, 'grp-2'))
      .all();
    expect(grp2Members).toHaveLength(2);
    expect(grp2Members.some((m) => m.isPrimary)).toBe(true);
  });

  it('returns zero for unknown documentId', () => {
    const result = removeDocumentFromAllGroups(db, 'nonexistent');
    expect(result).toEqual({ groupsAffected: 0, groupsAutoResolved: 0 });
  });

  it('skips groups already in deleted status', () => {
    // Mark grp-1 as deleted
    archiveAndDeleteMembers(db, 'grp-1');

    // doc-2 is no longer a member of grp-1 (members stripped), but is still in test data
    // Put doc-3 in a new group along with doc-4 being in grp-2
    const result = removeDocumentFromAllGroups(db, 'doc-2');

    // doc-2 was only in grp-1, which was already archived (members stripped)
    expect(result.groupsAffected).toBe(0);

    // grp-1 should remain deleted
    const grp1 = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'grp-1')).get();
    expect(grp1!.status).toBe('deleted');
  });

  it('works after archiveAndDeleteMembers for cross-group cleanup', () => {
    // Simulate doc-2 appearing in both grp-1 and grp-2
    db.insert(duplicateMember)
      .values({ id: 'mem-cross', groupId: 'grp-2', documentId: 'doc-2', isPrimary: false })
      .run();

    // Archive grp-1 (as the batch worker would)
    archiveAndDeleteMembers(db, 'grp-1');

    // Now clean up doc-2 from other groups (as the batch worker would after archiving)
    const result = removeDocumentFromAllGroups(db, 'doc-2');

    // grp-2 had doc-3, doc-4, doc-2 → now doc-3, doc-4 (still 2 members, no auto-resolve)
    expect(result.groupsAffected).toBe(1);
    expect(result.groupsAutoResolved).toBe(0);

    const grp2 = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, 'grp-2')).get();
    expect(grp2!.status).toBe('pending');

    const grp2Members = db
      .select()
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, 'grp-2'))
      .all();
    expect(grp2Members).toHaveLength(2);
  });
});

describe('remembering review decisions', () => {
  let handle: ReturnType<typeof createDatabaseWithHandle>;
  beforeEach(async () => {
    handle = createDatabaseWithHandle(':memory:');
    await migrateDatabase(handle.sqlite);
    insertTestData(handle.db);
  });
  afterEach(() => handle.sqlite.close());
  it('marking a group false_positive records its member pairs', () => {
    expect(setGroupStatus(handle.db, 'grp-1', 'false_positive')).toBe(true);
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set(['1|2']));
    expect(handle.sqlite.prepare('SELECT source FROM duplicate_pair_decision').all()).toEqual([
      { source: 'group_false_positive' },
    ]);
    expect(setGroupStatus(handle.db, 'grp-1', 'false_positive')).toBe(true);
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set(['1|2']));
  });
  it('batch decisions record and restore pairs while Keep All records nothing', () => {
    setGroupStatus(handle.db, 'grp-1', 'ignored');
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set());
    expect(batchSetStatus(handle.db, ['grp-1', 'grp-2'], 'false_positive')).toEqual({ updated: 2 });
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set(['1|2', '3|4']));
    batchSetStatus(handle.db, ['grp-1'], 'pending');
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set(['3|4']));
  });
  it('restoring clears only group-sourced pairs fully inside its current members', () => {
    handle.db
      .insert(duplicateMember)
      .values({ id: 'mem-extra', groupId: 'grp-1', documentId: 'doc-3', isPrimary: false })
      .run();
    recordPairDecisions(handle.db, [1, 3], 'manual');
    recordPairDecisions(handle.db, [3, 4], 'group_false_positive');
    setGroupStatus(handle.db, 'grp-1', 'false_positive');
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set(['1|2', '1|3', '2|3', '3|4']));
    setGroupStatus(handle.db, 'grp-1', 'pending');
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set(['1|3', '3|4']));
  });
  it('removal records only removed-versus-remaining pairs and not automatic resolution', () => {
    handle.db
      .insert(duplicateMember)
      .values({ id: 'mem-extra', groupId: 'grp-1', documentId: 'doc-3', isPrimary: false })
      .run();
    removeMemberFromGroup(handle.db, 'grp-1', 'mem-2');
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set(['1|2', '2|3']));
    expect(handle.sqlite.prepare('SELECT source FROM duplicate_pair_decision').all()).toEqual([
      { source: 'member_removed' },
      { source: 'member_removed' },
    ]);
    removeMemberFromGroup(handle.db, 'grp-2', 'mem-4');
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set(['1|2', '2|3']));
    expect(getDuplicateGroup(handle.db, 'grp-2')?.status).toBe('false_positive');
  });
  it('rolls back status, member and batch writes if recording fails', () => {
    handle.sqlite.exec(
      "CREATE TRIGGER reject_pair BEFORE INSERT ON duplicate_pair_decision BEGIN SELECT RAISE(ABORT,'synthetic pair failure'); END",
    );
    expect(() => setGroupStatus(handle.db, 'grp-1', 'false_positive')).toThrow(
      'synthetic pair failure',
    );
    expect(getDuplicateGroup(handle.db, 'grp-1')?.status).toBe('pending');
    expect(() => batchSetStatus(handle.db, ['grp-1', 'grp-2'], 'false_positive')).toThrow(
      'synthetic pair failure',
    );
    expect(getDuplicateGroup(handle.db, 'grp-2')?.status).toBe('pending');
    handle.db
      .insert(duplicateMember)
      .values({ id: 'mem-extra', groupId: 'grp-1', documentId: 'doc-3', isPrimary: false })
      .run();
    expect(() => removeMemberFromGroup(handle.db, 'grp-1', 'mem-2')).toThrow(
      'synthetic pair failure',
    );
    expect(
      getDuplicateGroup(handle.db, 'grp-1')
        ?.members.map((member) => member.memberId)
        .sort(),
    ).toEqual(['mem-1', 'mem-2', 'mem-extra']);
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set());
  });
  it('skips pair storage for groups over 200 members without blocking review', () => {
    for (let id = 5; id <= 203; id++) {
      handle.db
        .insert(document)
        .values({
          id: `large-doc-${id}`,
          paperlessId: id,
          title: 'Synthetic large group',
          syncedAt: '2026-01-01',
        })
        .run();
      handle.db
        .insert(duplicateMember)
        .values({
          id: `large-member-${id}`,
          groupId: 'grp-1',
          documentId: `large-doc-${id}`,
          isPrimary: false,
        })
        .run();
    }
    expect(getDuplicateGroup(handle.db, 'grp-1')?.members).toHaveLength(201);
    expect(setGroupStatus(handle.db, 'grp-1', 'false_positive')).toBe(true);
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set());
    expect(removeMemberFromGroup(handle.db, 'grp-1', 'mem-2')).toBe(true);
    expect(loadSuppressedPairSet(handle.db)).toEqual(new Set());
  });
});

it('lists remembered pair documents and creates a stable manual decision', async () => {
  const { createPairDecision, listPairDecisionsWithDocuments } = await import('../duplicates.js');
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    const id = createPairDecision(db, [2, 1]);
    expect(createPairDecision(db, [1, 2])).toBe(id);
    expect(listPairDecisionsWithDocuments(db, { limit: 20 })).toEqual({
      items: [
        {
          id,
          source: 'manual',
          createdAt: expect.any(String),
          documents: [
            { paperlessId: 1, title: null },
            { paperlessId: 2, title: null },
          ],
        },
      ],
      nextCursor: null,
      total: 1,
    });
  } finally {
    sqlite.close();
  }
});

it('enriches paginated decisions without overwriting their source or accepting invalid IDs', async () => {
  const { createPairDecision, listPairDecisionsWithDocuments } = await import('../duplicates.js');
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    db.insert(document)
      .values({
        id: 'local',
        paperlessId: 7,
        title: 'Synthetic remembered title',
        syncedAt: '2024-01-01',
      })
      .run();
    recordPairDecisions(db, [7, 8], 'member_removed');
    const first = createPairDecision(db, [8, 7]);
    const second = createPairDecision(db, [9, 10]);
    const listed = listPairDecisionsWithDocuments(db, { limit: 200 });
    expect(listed.items.find((item) => item.id === first)).toEqual({
      id: first,
      source: 'member_removed',
      createdAt: expect.any(String),
      documents: [
        { paperlessId: 7, title: 'Synthetic remembered title' },
        { paperlessId: 8, title: null },
      ],
    });
    const page = listPairDecisionsWithDocuments(db, { limit: 1 });
    const next = listPairDecisionsWithDocuments(db, { limit: 1, cursor: page.nextCursor! });
    expect([page.items[0].id, next.items[0].id].sort()).toEqual([first, second].sort());
    expect(next.total).toBe(2);
    expect(next.nextCursor).toBeNull();
    for (const ids of [
      [1, 1],
      [0, 2],
      [-1, 2],
      [1.5, 2],
    ] as [number, number][])
      expect(() => createPairDecision(db, ids)).toThrow(RangeError);
    expect(listPairDecisionsWithDocuments(db, { limit: 20 })).toEqual(listed);
  } finally {
    sqlite.close();
  }
});
