import { describe, it, expect, beforeEach } from 'vitest';
import { createDatabaseWithHandle } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import type { AppDatabase } from '../../db/client.js';
import { syncDocuments } from '../sync-documents.js';
import { paperlessDocumentSchema } from '../../paperless/schemas.js';
import { document, documentContent, documentSignature } from '../../schema/sqlite/documents.js';
import { syncState } from '../../schema/sqlite/app.js';
import { duplicateGroup, duplicateMember } from '../../schema/sqlite/duplicates.js';
import { runAnalysis } from '../../dedup/analyze.js';
import { setDedupConfig } from '../../dedup/config.js';
import { recordPairDecisions } from '../../dedup/pair-decisions.js';
import { eq } from 'drizzle-orm';
import type { PaperlessDocument } from '../../paperless/types.js';
import type { PaperlessClient } from '../../paperless/client.js';

function makePaperlessDoc(id: number, overrides?: Partial<PaperlessDocument>): PaperlessDocument {
  return {
    id,
    title: `Document ${id}`,
    content: `Content for document ${id}`,
    tags: [1, 2],
    correspondent: 1,
    documentType: 1,
    created: '2024-01-01T00:00:00Z',
    modified: '2024-06-01T00:00:00Z',
    added: '2024-01-01T00:00:00Z',
    originalFileName: `doc${id}.pdf`,
    archivedFileName: null,
    archiveSerialNumber: null,
    customFields: [],
    ...overrides,
  };
}

interface MockClientOptions {
  docs: PaperlessDocument[];
  pageSize?: number;
}

function createMockClient(options: MockClientOptions): PaperlessClient {
  const { docs, pageSize } = options;
  const effectivePageSize = pageSize ?? docs.length;

  return {
    async *getDocumentIds() {
      yield { ids: docs.map((doc) => doc.id), totalCount: docs.length };
    },
    async *getDocuments() {
      for (let i = 0; i < docs.length; i += effectivePageSize) {
        yield {
          results: docs.slice(i, i + effectivePageSize),
          totalCount: docs.length,
        };
      }
    },
    async getTags() {
      return [
        {
          id: 1,
          name: 'Tag1',
          slug: 'tag1',
          color: '#000',
          textColor: '#fff',
          isInboxTag: false,
          matchingAlgorithm: 0,
          match: '',
          documentCount: 0,
        },
        {
          id: 2,
          name: 'Tag2',
          slug: 'tag2',
          color: '#000',
          textColor: '#fff',
          isInboxTag: false,
          matchingAlgorithm: 0,
          match: '',
          documentCount: 0,
        },
      ];
    },
    async getCorrespondents() {
      return [
        {
          id: 1,
          name: 'Correspondent1',
          slug: 'correspondent1',
          matchingAlgorithm: 0,
          match: '',
          documentCount: 0,
          lastCorrespondence: null,
        },
      ];
    },
    async getDocumentTypes() {
      return [
        {
          id: 1,
          name: 'Type1',
          slug: 'type1',
          matchingAlgorithm: 0,
          match: '',
          documentCount: 0,
        },
      ];
    },
  } as unknown as PaperlessClient;
}

/** Shorthand for simple test cases that just need a doc list. */
function createSimpleClient(docs: PaperlessDocument[]): PaperlessClient {
  return createMockClient({ docs });
}

describe('syncDocuments', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  describe('short exact duplicates', () => {
    const content = 'synthetic sample receipt';
    const sync = (docs: PaperlessDocument[]) =>
      syncDocuments({ db, client: createSimpleClient(docs) }, { forceFullSync: true });
    const pendingGroups = () =>
      db.select().from(duplicateGroup).where(eq(duplicateGroup.status, 'pending')).all();
    const memberIds = (groupId: string) =>
      db
        .select({ paperlessId: document.paperlessId })
        .from(duplicateMember)
        .innerJoin(document, eq(document.id, duplicateMember.documentId))
        .where(eq(duplicateMember.groupId, groupId))
        .orderBy(document.paperlessId)
        .all()
        .map(({ paperlessId }) => paperlessId);

    beforeEach(() => {
      setDedupConfig(db, { minWords: 10, ngramSize: 2 });
    });

    it('groups identical normalised text but not near matches or empty text', async () => {
      await sync(
        [content, '  SYNTHETIC sample\nreceipt  ', `${content}.`, '', '  \n '].map((text, index) =>
          makePaperlessDoc(index + 1, { content: text }),
        ),
      );

      const result = await runAnalysis(db);

      expect(result.groupsCreated).toBe(1);
      const [group] = pendingGroups();
      expect(memberIds(group.id)).toEqual([1, 2]);
      expect(group.confidenceScore).toBe(1);
      expect(db.select().from(documentSignature).all()).toEqual([]);
      expect(result.skipReasons?.noContent).toBe(2);
    });

    it('finds completed matches and removes stale groups during incremental analysis', async () => {
      const first = makePaperlessDoc(1, { content });
      const second = makePaperlessDoc(2, { content });
      await sync([first]);
      await runAnalysis(db);
      await sync([first, second]);

      const matched = await runAnalysis(db);

      expect(matched.isFullRebuild).toBe(false);
      expect(matched.groupsCreated).toBe(1);
      expect(memberIds(pendingGroups()[0].id)).toEqual([1, 2]);

      await sync([first, { ...second, content: `${content} amended` }]);
      const edited = await runAnalysis(db);

      expect(edited.isFullRebuild).toBe(false);
      expect(edited.groupsRemoved).toBe(1);
      expect(pendingGroups()).toEqual([]);
    });

    it('honours excluded tags and remembered pair decisions', async () => {
      setDedupConfig(db, { excludedTagNames: ['TAG1'] });
      recordPairDecisions(db, [1, 2], 'manual');
      await sync([
        makePaperlessDoc(1, { content, tags: [] }),
        makePaperlessDoc(2, { content, tags: [] }),
        makePaperlessDoc(3, { content, tags: [1] }),
        makePaperlessDoc(4, { content: 'synthetic inventory slip', tags: [] }),
        makePaperlessDoc(5, { content: 'synthetic inventory slip', tags: [] }),
      ]);

      const result = await runAnalysis(db, { force: true });

      expect(result.groupsCreated).toBe(1);
      expect(memberIds(pendingGroups()[0].id)).toEqual([4, 5]);
      expect(result.pairsSuppressed).toBe(1);
      expect(result.skipReasons?.excludedByTag).toBe(1);
    });
  });

  it('stores original file name and archive serial number, and back-fills them for unchanged documents', async () => {
    const upstream = makePaperlessDoc(1, {
      originalFileName: 'synthetic-scan.pdf',
      archiveSerialNumber: 42,
      pageCount: 7,
      mimeType: 'application/pdf',
    });
    await syncDocuments({ db, client: createSimpleClient([upstream]) });
    const first = db.select().from(document).get()!;
    expect(first).toMatchObject({
      originalFileName: 'synthetic-scan.pdf',
      archiveSerialNumber: 42,
      pageCount: 7,
      mimeType: 'application/pdf',
    });
    db.update(document)
      .set({
        originalFileName: null,
        archiveSerialNumber: null,
        pageCount: null,
        mimeType: null,
        processingStatus: 'completed',
      })
      .run();
    const result = await syncDocuments({ db, client: createSimpleClient([upstream]) });
    expect(result).toMatchObject({ inserted: 0, updated: 0, skipped: 1, failed: 0 });
    expect(db.select().from(document).get()).toMatchObject({
      originalFileName: 'synthetic-scan.pdf',
      archiveSerialNumber: 42,
      pageCount: 7,
      mimeType: 'application/pdf',
      fingerprint: first.fingerprint,
      processingStatus: 'completed',
      syncedAt: first.syncedAt,
    });
  });

  it('accepts missing list file facts as null and preserves facts returned by newer Paperless versions', async () => {
    const raw = {
      id: 1,
      title: 'Synthetic document',
      content: 'Synthetic content',
      created: '2024-01-01T00:00:00Z',
      added: '2024-01-01T00:00:00Z',
      modified: '2024-01-01T00:00:00Z',
    };
    const legacy = paperlessDocumentSchema.parse(raw);
    expect(legacy).toMatchObject({ pageCount: null, mimeType: null });
    await syncDocuments({ db, client: createSimpleClient([legacy]) });
    expect(db.select().from(document).get()).toMatchObject({ pageCount: null, mimeType: null });
    const current = paperlessDocumentSchema.parse({
      ...raw,
      page_count: 12,
      mime_type: 'application/pdf',
    });
    expect(current).toMatchObject({ pageCount: 12, mimeType: 'application/pdf' });
    expect(await syncDocuments({ db, client: createSimpleClient([current]) })).toMatchObject({
      updated: 0,
      skipped: 1,
    });
    expect(db.select().from(document).get()).toMatchObject({
      pageCount: 12,
      mimeType: 'application/pdf',
    });
  });

  it('preserves populated file facts on unchanged documents and refreshes them after a real update', async () => {
    const initial = makePaperlessDoc(1, {
      originalFileName: 'first.pdf',
      archiveSerialNumber: 10,
      pageCount: 2,
      mimeType: 'application/pdf',
    });
    await syncDocuments({ db, client: createSimpleClient([initial]) });
    const changed = {
      ...initial,
      originalFileName: 'second.png',
      archiveSerialNumber: 20,
      pageCount: 1,
      mimeType: 'image/png',
    };
    expect(await syncDocuments({ db, client: createSimpleClient([changed]) })).toMatchObject({
      updated: 0,
      skipped: 1,
    });
    expect(db.select().from(document).get()).toMatchObject({
      originalFileName: 'first.pdf',
      archiveSerialNumber: 10,
      pageCount: 2,
      mimeType: 'application/pdf',
    });
    expect(
      await syncDocuments({
        db,
        client: createSimpleClient([{ ...changed, modified: '2026-07-24T12:00:00Z' }]),
      }),
    ).toMatchObject({ updated: 1, skipped: 0 });
    expect(db.select().from(document).get()).toMatchObject({
      originalFileName: 'second.png',
      archiveSerialNumber: 20,
      pageCount: 1,
      mimeType: 'image/png',
    });
  });

  it('counts local documents after full, incremental and purge syncs', async () => {
    const initial = [1, 2, 3].map((id) => makePaperlessDoc(id));
    const full = await syncDocuments({ db, client: createSimpleClient(initial) });
    expect(full.syncType).toBe('full');
    const total = () =>
      db.select().from(syncState).where(eq(syncState.id, 'singleton')).get()!.totalDocuments;
    expect(total()).toBe(3);

    db.update(syncState).set({ lastSyncAt: '2024-06-01T00:00:00Z' }).run();
    const added = [4, 5].map((id) => makePaperlessDoc(id, { modified: '2024-07-01T00:00:00Z' }));
    const incrementalClient = createSimpleClient(added);
    incrementalClient.getDocumentIds = async function* () {
      yield { ids: [1, 2, 3, 4, 5], totalCount: 5 };
    };
    const incremental = await syncDocuments({ db, client: incrementalClient });
    expect(incremental).toMatchObject({ syncType: 'incremental', inserted: 2, reconciled: 0 });
    expect(total()).toBe(5);

    await syncDocuments(
      { db, client: createSimpleClient([makePaperlessDoc(9)]) },
      { purgeBeforeSync: true },
    );
    expect(total()).toBe(1);
    expect(db.select({ id: document.paperlessId }).from(document).all()).toEqual([{ id: 9 }]);
  });

  it('removes local documents missing from Paperless during an incremental sync', async () => {
    await syncDocuments({
      db,
      client: createSimpleClient([makePaperlessDoc(1), makePaperlessDoc(2)]),
    });
    const localDocs = db.select().from(document).all();
    const now = new Date().toISOString();
    db.insert(duplicateGroup)
      .values({
        id: 'reconcile-group',
        confidenceScore: 1,
        algorithmVersion: 'test',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(duplicateMember)
      .values(
        localDocs.map((doc) => ({
          groupId: 'reconcile-group',
          documentId: doc.id,
        })),
      )
      .run();
    const result = await syncDocuments({ db, client: createSimpleClient([makePaperlessDoc(1)]) });
    expect(result).toMatchObject({ syncType: 'incremental', reconciled: 1 });
    expect(db.select({ id: document.paperlessId }).from(document).all()).toEqual([{ id: 1 }]);
    expect(
      db.select({ documentId: duplicateMember.documentId }).from(duplicateMember).all(),
    ).toEqual([{ documentId: localDocs.find((doc) => doc.paperlessId === 1)!.id }]);
    expect(db.select().from(duplicateGroup).get()?.status).toBe('false_positive');
  });

  it.each(['failed', 'truncated', 'empty_iterator'] as const)(
    'preserves local documents when the ID listing is %s',
    async (mode) => {
      await syncDocuments({
        db,
        client: createSimpleClient([makePaperlessDoc(1), makePaperlessDoc(2)]),
      });
      const before = db.select().from(document).all();
      db.update(syncState).set({ lastSyncAt: '2024-06-01T00:00:00Z' }).run();
      const client = createSimpleClient([]);
      client.getDocumentIds = async function* () {
        if (mode === 'failed') throw new Error('Synthetic listing failure');
        if (mode === 'truncated') yield { ids: [1], totalCount: 2 };
      };
      const result = await syncDocuments({ db, client });
      expect(result).toMatchObject({ syncType: 'incremental', reconciled: 0 });
      expect(db.select().from(document).all()).toEqual(before);
      expect(Date.parse(db.select().from(syncState).get()!.lastSyncAt!)).toBeGreaterThan(
        Date.parse('2024-06-01T00:00:00Z'),
      );
    },
  );

  it('reconciles a complete empty ID listing', async () => {
    await syncDocuments({ db, client: createSimpleClient([makePaperlessDoc(1)]) });
    const result = await syncDocuments({ db, client: createSimpleClient([]) });
    expect(result).toMatchObject({ syncType: 'incremental', reconciled: 1 });
    expect(db.select().from(document).all()).toEqual([]);
  });

  it('should insert all documents on full sync', async () => {
    const docs = [makePaperlessDoc(1), makePaperlessDoc(2), makePaperlessDoc(3)];
    const client = createSimpleClient(docs);

    const result = await syncDocuments({ db, client });

    expect(result.syncType).toBe('full');
    expect(result.inserted).toBe(3);
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.totalFetched).toBe(3);

    // Verify documents in DB
    const dbDocs = db.select().from(document).all();
    expect(dbDocs).toHaveLength(3);
  });

  it('should skip unchanged documents on re-sync', async () => {
    const docs = [makePaperlessDoc(1), makePaperlessDoc(2)];
    const client = createSimpleClient(docs);

    // First sync
    await syncDocuments({ db, client }, { forceFullSync: true });

    // Second sync - same docs
    const result = await syncDocuments({ db, client }, { forceFullSync: true });

    expect(result.inserted).toBe(0);
    expect(result.skipped).toBe(2);
    expect(result.updated).toBe(0);
  });

  it('should update modified documents', async () => {
    const docs = [makePaperlessDoc(1)];
    const client = createSimpleClient(docs);

    // First sync
    await syncDocuments({ db, client }, { forceFullSync: true });

    // Modify doc
    const modifiedDocs = [
      makePaperlessDoc(1, { title: 'Updated Title', modified: '2024-07-01T00:00:00Z' }),
    ];
    const modifiedClient = createSimpleClient(modifiedDocs);

    // Second sync
    const result = await syncDocuments({ db, client: modifiedClient }, { forceFullSync: true });

    expect(result.updated).toBe(1);
    expect(result.inserted).toBe(0);

    // Verify updated in DB
    const dbDocs = db.select().from(document).all();
    expect(dbDocs[0].title).toBe('Updated Title');
  });

  it('scopes new, metadata-changed, and OCR-changed documents to the exact sync generation', async () => {
    const initial = [
      makePaperlessDoc(1),
      makePaperlessDoc(2),
      makePaperlessDoc(3),
      makePaperlessDoc(4),
    ];
    await syncDocuments(
      { db, client: createSimpleClient(initial) },
      { forceFullSync: true, syncJobId: 'job-1', syncGenerationId: 'generation-1' },
    );

    const changed = [
      makePaperlessDoc(1),
      makePaperlessDoc(2, { title: 'Metadata changed' }),
      makePaperlessDoc(3, { content: 'OCR changed' }),
      makePaperlessDoc(5),
    ];
    const result = await syncDocuments(
      { db, client: createSimpleClient(changed) },
      { forceFullSync: true, syncJobId: 'job-2', syncGenerationId: 'generation-2' },
    );
    expect(result).toMatchObject({ inserted: 1, updated: 2, skipped: 1, reconciled: 1 });

    const rows = db
      .select({
        paperlessId: document.paperlessId,
        insertedGeneration: document.insertedBySyncGenerationId,
        changedGeneration: document.lastChangedBySyncGenerationId,
      })
      .from(document)
      .all()
      .sort((left, right) => left.paperlessId - right.paperlessId);
    expect(rows).toEqual([
      { paperlessId: 1, insertedGeneration: 'generation-1', changedGeneration: 'generation-1' },
      { paperlessId: 2, insertedGeneration: 'generation-1', changedGeneration: 'generation-2' },
      { paperlessId: 3, insertedGeneration: 'generation-1', changedGeneration: 'generation-2' },
      { paperlessId: 5, insertedGeneration: 'generation-2', changedGeneration: 'generation-2' },
    ]);
  });

  it('drops the stored signature when content changes and keeps it for a metadata-only change', async () => {
    await syncDocuments(
      { db, client: createSimpleClient([makePaperlessDoc(1), makePaperlessDoc(2)]) },
      { forceFullSync: true },
    );
    const localIds = new Map(
      db
        .select({ id: document.id, paperlessId: document.paperlessId })
        .from(document)
        .all()
        .map((row) => [row.paperlessId, row.id]),
    );
    for (const documentId of localIds.values()) {
      db.insert(documentSignature)
        .values({
          documentId,
          minhashSignature: Buffer.alloc(8),
          algorithmVersion: 'test',
          numPermutations: 2,
          createdAt: '2024-06-01T00:00:00Z',
        })
        .run();
    }

    await syncDocuments(
      {
        db,
        client: createSimpleClient([
          makePaperlessDoc(1, { content: 'OCR text was redone for document 1' }),
          makePaperlessDoc(2, { title: 'Metadata changed' }),
        ]),
      },
      { forceFullSync: true },
    );

    const withSignature = db
      .select({ documentId: documentSignature.documentId })
      .from(documentSignature)
      .all()
      .map((row) => row.documentId);
    expect(withSignature).toEqual([localIds.get(2)]);
  });

  it('keeps paging an incremental sync when Paperless reports times in a negative UTC offset', async () => {
    await syncDocuments({ db, client: createSimpleClient([makePaperlessDoc(1)]) });
    db.update(syncState)
      .set({ lastSyncAt: '2024-06-02T16:00:00.000Z' })
      .where(eq(syncState.id, 'singleton'))
      .run();

    // Six documents modified 17:00Z to 17:50Z, newest first, rendered in UTC-04:00.
    const changed = [50, 40, 30, 20, 10, 0].map((minute, index) =>
      makePaperlessDoc(10 + index, {
        modified: `2024-06-02T13:${String(minute).padStart(2, '0')}:00.000000-04:00`,
      }),
    );
    const result = await syncDocuments({
      db,
      client: createMockClient({ docs: changed, pageSize: 2 }),
    });

    expect(result.syncType).toBe('incremental');
    expect(result.inserted).toBe(6);
  });

  it('should store document content with normalization', async () => {
    const docs = [makePaperlessDoc(1, { content: '  Hello   WORLD  \n\n  Test  ' })];
    const client = createSimpleClient(docs);

    await syncDocuments({ db, client });

    const contents = db.select().from(documentContent).all();
    expect(contents).toHaveLength(1);
    expect(contents[0].fullText).toBe('  Hello   WORLD  \n\n  Test  ');
    expect(contents[0].normalizedText).toBe('hello world test');
    expect(contents[0].wordCount).toBe(3);
    expect(contents[0].contentHash).toBeTruthy();
  });

  it('should store custom field instances for AI comparison and safe updates', async () => {
    const docs = [
      makePaperlessDoc(1, {
        customFields: [
          { field: 7, value: 'paid-id' },
          { field: 8, value: '2026-07-23' },
        ],
      }),
    ];

    await syncDocuments({ db, client: createSimpleClient(docs) });

    const stored = db.select().from(document).get();
    expect(JSON.parse(stored!.customFieldsJson!)).toEqual(docs[0].customFields);
  });

  it('should update sync state', async () => {
    const docs = [makePaperlessDoc(1)];
    const client = createSimpleClient(docs);

    await syncDocuments({ db, client });

    const state = db.select().from(syncState).where(eq(syncState.id, 'singleton')).get();
    expect(state).not.toBeNull();
    expect(state!.lastSyncAt).toBeTruthy();
    expect(state!.totalDocuments).toBe(1);
    expect(state!.lastSyncDocumentCount).toBe(1);
  });

  it('should handle all documents successfully with no errors', async () => {
    const docs = [makePaperlessDoc(1), makePaperlessDoc(2), makePaperlessDoc(3)];
    const client = createSimpleClient(docs);

    const result = await syncDocuments({ db, client });
    expect(result.failed).toBe(0);
    expect(result.errors).toHaveLength(0);
  });

  it('should resolve tag names from IDs', async () => {
    const docs = [makePaperlessDoc(1, { tags: [1, 2] })];
    const client = createSimpleClient(docs);

    await syncDocuments({ db, client });

    const dbDocs = db.select().from(document).all();
    const tags = JSON.parse(dbDocs[0].tagsJson!);
    expect(tags).toEqual(['Tag1', 'Tag2']);
  });

  it('should resolve correspondent name', async () => {
    const docs = [makePaperlessDoc(1, { correspondent: 1 })];
    const client = createSimpleClient(docs);

    await syncDocuments({ db, client });

    const dbDocs = db.select().from(document).all();
    expect(dbDocs[0].correspondent).toBe('Correspondent1');
  });

  it('should resolve document type name', async () => {
    const docs = [makePaperlessDoc(1, { documentType: 1 })];
    const client = createSimpleClient(docs);

    await syncDocuments({ db, client });

    const dbDocs = db.select().from(document).all();
    expect(dbDocs[0].documentType).toBe('Type1');
  });

  it('should use incremental sync when lastSyncAt exists', async () => {
    const docs = [makePaperlessDoc(1)];
    const client = createSimpleClient(docs);

    // First full sync
    await syncDocuments({ db, client }, { forceFullSync: true });

    // Second sync should be incremental
    const result = await syncDocuments({ db, client });
    expect(result.syncType).toBe('incremental');
  });

  it('should force full sync when option is set', async () => {
    const docs = [makePaperlessDoc(1)];
    const client = createSimpleClient(docs);

    // First sync
    await syncDocuments({ db, client });

    // Force full sync
    const result = await syncDocuments({ db, client }, { forceFullSync: true });
    expect(result.syncType).toBe('full');
  });

  it('should set processingStatus to pending for new docs', async () => {
    const docs = [makePaperlessDoc(1)];
    const client = createSimpleClient(docs);

    await syncDocuments({ db, client });

    const dbDocs = db.select().from(document).all();
    expect(dbDocs[0].processingStatus).toBe('pending');
  });

  it('should return correct duration', async () => {
    const docs = [makePaperlessDoc(1)];
    const client = createSimpleClient(docs);

    const result = await syncDocuments({ db, client });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  describe('progress reporting', () => {
    it('should call progress callback', async () => {
      const docs = [makePaperlessDoc(1)];
      const client = createSimpleClient(docs);
      const progressCalls: Array<{ progress: number; message?: string }> = [];

      await syncDocuments(
        { db, client },
        {
          onProgress: async (progress, message) => {
            progressCalls.push({ progress, message });
          },
        },
      );

      expect(progressCalls.length).toBeGreaterThan(0);
      // First call should be 0 (starting)
      expect(progressCalls[0].progress).toBe(0);
      // Last call should be 1 (complete)
      expect(progressCalls[progressCalls.length - 1].progress).toBe(1);
    });

    it('should report progress monotonically increasing', async () => {
      const docs = Array.from({ length: 5 }, (_, i) => makePaperlessDoc(i + 1));
      const client = createSimpleClient(docs);
      const progressValues: number[] = [];

      await syncDocuments(
        { db, client },
        {
          onProgress: async (progress) => {
            progressValues.push(progress);
          },
        },
      );

      for (let i = 1; i < progressValues.length; i++) {
        expect(progressValues[i]).toBeGreaterThanOrEqual(progressValues[i - 1]);
      }
    });

    it('should allocate doc fetch in 2%-95% range', async () => {
      const docs = Array.from({ length: 3 }, (_, i) => makePaperlessDoc(i + 1));
      const client = createSimpleClient(docs);
      const progressCalls: Array<{ progress: number; message?: string }> = [];

      await syncDocuments(
        { db, client },
        {
          onProgress: async (progress, message) => {
            progressCalls.push({ progress, message });
          },
        },
      );

      // Find reference data progress (should be at 0.02)
      const refDataCall = progressCalls.find((c) => c.message === 'Loaded reference data');
      expect(refDataCall?.progress).toBe(0.02);

      // Find doc syncing progress calls (should be between 0.02 and 0.95)
      const syncingCalls = progressCalls.filter((c) => c.message?.startsWith('Syncing documents'));
      for (const call of syncingCalls) {
        expect(call.progress).toBeGreaterThanOrEqual(0.02);
        expect(call.progress).toBeLessThanOrEqual(0.95);
      }

      // Final call should be 1.0
      expect(progressCalls[progressCalls.length - 1].progress).toBe(1);
    });
  });

  describe('multi-page sync', () => {
    it('should handle documents spread across multiple pages', async () => {
      const docs = Array.from({ length: 5 }, (_, i) => makePaperlessDoc(i + 1));
      const client = createMockClient({ docs, pageSize: 2 });

      const result = await syncDocuments({ db, client });

      expect(result.inserted).toBe(5);
      expect(result.totalFetched).toBe(5);

      const dbDocs = db.select().from(document).all();
      expect(dbDocs).toHaveLength(5);
    });

    it('should stop incremental sync when reaching docs older than lastSyncAt', async () => {
      // First sync with 3 docs
      const initialDocs = [
        makePaperlessDoc(1, { modified: '2024-01-01T00:00:00Z' }),
        makePaperlessDoc(2, { modified: '2024-02-01T00:00:00Z' }),
        makePaperlessDoc(3, { modified: '2024-03-01T00:00:00Z' }),
      ];
      const initialClient = createSimpleClient(initialDocs);
      await syncDocuments({ db, client: initialClient }, { forceFullSync: true });

      // Incremental sync: newest first, should stop when hitting old docs
      // Page 1: doc 4 (new), doc 3 (old, triggers cutoff)
      const incrementalDocs = [
        makePaperlessDoc(4, { modified: '2024-07-01T00:00:00Z' }),
        makePaperlessDoc(3, { modified: '2024-03-01T00:00:00Z' }),
        makePaperlessDoc(2, { modified: '2024-02-01T00:00:00Z' }),
        makePaperlessDoc(1, { modified: '2024-01-01T00:00:00Z' }),
      ];
      const incrementalClient = createMockClient({ docs: incrementalDocs, pageSize: 2 });

      const result = await syncDocuments({ db, client: incrementalClient });
      expect(result.syncType).toBe('incremental');
      // Should process page 1 (doc 4 new, doc 3 old -> triggers stop)
      // then break before fetching page 2
      expect(result.totalFetched).toBe(2);
      expect(result.inserted).toBe(1); // doc 4
      expect(result.skipped).toBe(1); // doc 3 unchanged
    });
  });
});
