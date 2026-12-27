import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  cancelJob,
  claimDuplicateDeletionPlan,
  createDatabaseWithHandle,
  createDuplicateDeletionPlan,
  createJob,
  document,
  duplicateGroup,
  duplicateMember,
  finalizeCancelledJob,
  finalizeDuplicateGroupLocally,
  job as jobTable,
  JobType,
  listCompletedDeletionRuns,
  markDuplicateDocumentDeleteStarted,
  markDuplicateDocumentRemoteDeleted,
  markDuplicateGroupStarted,
  migrateDatabase,
  reconcileDuplicateDocumentLocally,
  type AppDatabase,
} from '@paperless-dedupe/core';

import { resolveDeletionOutcome } from '$lib/job-workflows';
import { GET as getJobRoute } from '../+server';
import { GET as getJobProgress } from './+server';

interface ParsedSSEEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSSEChunk(chunk: string): ParsedSSEEvent[] {
  const events: ParsedSSEEvent[] = [];
  for (const frame of chunk.split('\n\n')) {
    const trimmed = frame.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let eventName = 'message';
    let dataText = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim();
      if (line.startsWith('data:')) dataText += line.slice('data:'.length).trim();
    }
    if (dataText) {
      events.push({ event: eventName, data: JSON.parse(dataText) as Record<string, unknown> });
    }
  }
  return events;
}

function seedGroup(
  db: AppDatabase,
  groupId: string,
  primaryId: string,
  primaryPaperlessId: number,
  duplicateId: string,
  duplicatePaperlessId: number,
): void {
  db.insert(document)
    .values([
      {
        id: primaryId,
        paperlessId: primaryPaperlessId,
        title: `${groupId} primary`,
        syncedAt: '2026-07-24T09:00:00.000Z',
      },
      {
        id: duplicateId,
        paperlessId: duplicatePaperlessId,
        title: `${groupId} duplicate`,
        syncedAt: '2026-07-24T09:00:00.000Z',
      },
    ])
    .run();
  db.insert(duplicateGroup)
    .values({
      id: groupId,
      confidenceScore: 0.95,
      algorithmVersion: 'wave-3',
      status: 'pending',
      createdAt: '2026-07-24T09:00:00.000Z',
      updatedAt: '2026-07-24T10:00:00.000Z',
    })
    .run();
  db.insert(duplicateMember)
    .values([
      { id: `${groupId}-primary`, groupId, documentId: primaryId, isPrimary: true },
      { id: `${groupId}-duplicate`, groupId, documentId: duplicateId, isPrimary: false },
    ])
    .run();
}

describe('GET /api/v1/jobs/[jobId]/progress cancellation delivery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function openMemoryDatabase() {
    const handle = createDatabaseWithHandle(':memory:');
    await migrateDatabase(handle.sqlite);
    return handle;
  }

  it('holds terminal cancelled SSE delivery until an in-flight DELETE persists final counts and releases the lease', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-24T11:00:00.000Z'));

    const { db, sqlite } = await openMemoryDatabase();
    try {
      seedGroup(db, 'slow-group', 'doc-primary', 101, 'doc-duplicate', 102);
      const now = new Date('2026-07-24T11:00:00.000Z');
      const preview = createDuplicateDeletionPlan(db, ['slow-group'], { now });
      const jobId = createJob(db, JobType.BATCH_OPERATION, { planToken: preview.token });

      // Simulate active leased worker mid-DELETE.
      db.update(jobTable)
        .set({ status: 'running', executionToken: 'exec-slow-delete' })
        .where(eq(jobTable.id, jobId))
        .run();
      const plan = claimDuplicateDeletionPlan(db, preview.token, jobId, now);
      const frozenGroup = plan.groups[0];
      const frozenDoc = frozenGroup.nonPrimaryDocuments[0];
      markDuplicateGroupStarted(sqlite, plan.planId, frozenGroup.groupId, now);
      expect(
        markDuplicateDocumentDeleteStarted(
          sqlite,
          plan.planId,
          frozenGroup.groupId,
          frozenDoc.documentId,
          now,
        ),
      ).toBe(true);

      const response = await getJobProgress({
        params: { jobId },
        locals: { db },
      } as never);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();

      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(parseSSEChunk(decoder.decode(firstChunk.value))).toEqual([
        expect.objectContaining({
          event: 'progress',
          data: expect.objectContaining({ status: 'running' }),
        }),
      ]);

      // Cancel while the slow Paperless DELETE is still in flight.
      expect(cancelJob(db, jobId)).toBe(true);

      // Next 500ms poll must NOT emit a premature terminal cancelled event with provisional counts.
      await vi.advanceTimersByTimeAsync(500);
      const unwindingChunk = await reader.read();
      expect(unwindingChunk.done).toBe(false);
      expect(parseSSEChunk(decoder.decode(unwindingChunk.value))).toEqual([
        {
          event: 'progress',
          data: expect.objectContaining({
            status: 'running',
            message: 'Cancelling...',
          }),
        },
      ]);

      // A reconnect status probe via GET /api/v1/jobs/[jobId] must also stay non-terminal.
      const probeResponse = await getJobRoute({
        params: { jobId },
        locals: { db },
      } as never);
      expect(probeResponse.status).toBe(200);
      await expect(probeResponse.json()).resolves.toMatchObject({
        data: {
          id: jobId,
          status: 'running',
          completedAt: null,
          progressMessage: 'Cancelling...',
          resultJson: null,
        },
      });

      // A fresh SSE connection opened mid-unwind must stay open rather than closing with cancelled.
      const midUnwindStream = await getJobProgress({
        params: { jobId },
        locals: { db },
      } as never);
      const midUnwindReader = midUnwindStream.body!.getReader();
      const midUnwindFirst = await midUnwindReader.read();
      expect(midUnwindFirst.done).toBe(false);
      expect(parseSSEChunk(decoder.decode(midUnwindFirst.value))).toEqual([
        {
          event: 'progress',
          data: expect.objectContaining({
            status: 'running',
            message: 'Cancelling...',
          }),
        },
      ]);
      await midUnwindReader.cancel();

      // Undo must stay hidden while the worker still holds its lease.
      expect(listCompletedDeletionRuns(db, 20)).toEqual([]);

      // The in-flight DELETE finishes, checkpoints reconcile, and the worker finalizes cancellation.
      markDuplicateDocumentRemoteDeleted(
        sqlite,
        plan.planId,
        frozenGroup.groupId,
        frozenDoc.documentId,
        'deleted',
        now,
      );
      reconcileDuplicateDocumentLocally(sqlite, plan.planId, frozenGroup.groupId, frozenDoc, now);
      finalizeDuplicateGroupLocally(sqlite, plan.planId, frozenGroup, now);
      finalizeCancelledJob(db, jobId);

      await vi.advanceTimersByTimeAsync(500);
      const finalChunk = await reader.read();
      expect(finalChunk.done).toBe(false);
      const terminalEvents = parseSSEChunk(decoder.decode(finalChunk.value));
      expect(terminalEvents).toHaveLength(1);
      expect(terminalEvents[0]).toMatchObject({
        event: 'complete',
        data: {
          status: 'cancelled',
          planId: plan.planId,
          deletedDocuments: 1,
          alreadyMissingDocuments: 0,
          deletedGroups: 1,
          conflicts: [],
          errors: [],
        },
      });

      const endChunk = await reader.read();
      expect(endChunk.done).toBe(true);

      // The delivered terminal payload enables Undo immediately and matches listCompletedDeletionRuns.
      const outcome = resolveDeletionOutcome(
        terminalEvents[0].data as unknown as Parameters<typeof resolveDeletionOutcome>[0],
      );
      expect(outcome.outcome).toBe('cancelled');
      expect(outcome.deletionRun).toMatchObject({
        planId: plan.planId,
        documentsDeleted: 1,
      });
      expect(listCompletedDeletionRuns(db, 20)).toContainEqual(
        expect.objectContaining({
          planId: plan.planId,
          documentsDeleted: 1,
          groups: ['slow-group'],
        }),
      );

      // Subsequent GET /api/v1/jobs/[jobId] now delivers terminal cancelled with final resultJson.
      const finalProbe = await getJobRoute({
        params: { jobId },
        locals: { db },
      } as never);
      const finalProbeJson = (await finalProbe.json()) as {
        data: { status: string; resultJson: string | null };
      };
      expect(finalProbeJson.data.status).toBe('cancelled');
      expect(JSON.parse(finalProbeJson.data.resultJson ?? 'null')).toMatchObject({
        planId: plan.planId,
        deletedDocuments: 1,
        deletedGroups: 1,
      });
    } finally {
      sqlite.close();
    }
  });

  it('delivers terminal cancelled immediately for queued pending and unleased orphaned jobs', async () => {
    const { db, sqlite } = await openMemoryDatabase();
    try {
      const pendingJobId = createJob(db, JobType.SYNC);
      expect(cancelJob(db, pendingJobId)).toBe(true);

      const pendingSse = await getJobProgress({
        params: { jobId: pendingJobId },
        locals: { db },
      } as never);
      expect(pendingSse.status).toBe(200);
      expect(parseSSEChunk(await pendingSse.text())).toEqual([
        {
          event: 'complete',
          data: expect.objectContaining({ status: 'cancelled' }),
        },
      ]);

      const pendingProbe = await getJobRoute({
        params: { jobId: pendingJobId },
        locals: { db },
      } as never);
      await expect(pendingProbe.json()).resolves.toMatchObject({
        data: { id: pendingJobId, status: 'cancelled' },
      });

      db.insert(jobTable)
        .values({
          id: 'orphaned-running-job',
          type: JobType.SYNC,
          status: 'running',
          createdAt: '2026-07-24T12:00:00.000Z',
        })
        .run();
      expect(cancelJob(db, 'orphaned-running-job')).toBe(true);

      const orphanedSse = await getJobProgress({
        params: { jobId: 'orphaned-running-job' },
        locals: { db },
      } as never);
      expect(orphanedSse.status).toBe(200);
      expect(parseSSEChunk(await orphanedSse.text())).toEqual([
        {
          event: 'complete',
          data: expect.objectContaining({ status: 'cancelled' }),
        },
      ]);
    } finally {
      sqlite.close();
    }
  });
});
