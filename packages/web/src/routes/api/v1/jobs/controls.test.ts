import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabaseWithHandle,
  createJob,
  failJob,
  getJob,
  job as jobTable,
  JobStatus,
  JobType,
  listJobHistory,
  migrateDatabase,
  type AppDatabase,
} from '@paperless-dedupe/core';
import { eq } from 'drizzle-orm';

const runtimeMocks = vi.hoisted(() => ({
  dispatchPending: vi.fn(),
}));

vi.mock('../../../../runtime.server', () => ({
  getServerRuntime: async () => ({
    dispatchPending: runtimeMocks.dispatchPending,
    acceptingGate: {
      assertAccepting: vi.fn(),
      run: (operation: () => unknown) => operation(),
    },
  }),
}));

import { GET as getSingleJob } from './[jobId]/+server';
import { POST as cancelPost } from './[jobId]/cancel/+server';
import { POST as pausePost } from './[jobId]/pause/+server';
import { POST as resumePost } from './[jobId]/resume/+server';
import { POST as retryPost } from './[jobId]/retry/+server';
import { POST as dismissPost } from './[jobId]/dismiss/+server';

describe('job history controls and endpoint parity', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    vi.clearAllMocks();
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  function callEndpoint(
    handler: (event: never) => Promise<Response> | Response,
    jobId: string,
    config = { PAPERLESS_READ_ONLY: false, AI_ENABLED: true },
  ) {
    return handler({
      params: { jobId },
      locals: { db, config },
    } as never);
  }

  it('matches every controls flag against real server accept/reject outcomes using public history keys', async () => {
    // Running job: pause + cancel accepted; resume/retry/dismiss rejected
    const runningId = createJob(db, JobType.SYNC);
    db.update(jobTable).set({ status: JobStatus.RUNNING }).where(eq(jobTable.id, runningId)).run();
    const runningItem = listJobHistory(db, { type: JobType.SYNC }).items[0];
    expect(runningItem.controls).toEqual({
      canCancel: true,
      canPause: true,
      canResume: false,
      canRetry: false,
      canDismiss: false,
    });

    // Public history key cannot read raw job details (errorMessage/resultJson) from GET /api/v1/jobs/[jobId]
    expect((await callEndpoint(getSingleJob as never, runningItem.key)).status).toBe(404);

    // Invalid actions on running job return 409
    expect((await callEndpoint(resumePost, runningItem.key)).status).toBe(409);
    expect((await callEndpoint(retryPost, runningItem.key)).status).toBe(409);
    expect((await callEndpoint(dismissPost, runningItem.key)).status).toBe(409);

    // Pause via publicHistoryKey succeeds without leaking internal job id
    const pauseRes = await callEndpoint(pausePost, runningItem.key);
    expect(pauseRes.status).toBe(200);
    await expect(pauseRes.json()).resolves.toEqual({
      data: { jobId: runningItem.key, status: 'paused' },
    });

    // Now paused: resume + cancel valid; pause rejected
    const pausedItem = listJobHistory(db, { type: JobType.SYNC }).items[0];
    expect(pausedItem.controls).toEqual({
      canCancel: true,
      canPause: false,
      canResume: true,
      canRetry: false,
      canDismiss: false,
    });
    expect((await callEndpoint(pausePost, pausedItem.key)).status).toBe(409);

    const resumeRes = await callEndpoint(resumePost, pausedItem.key);
    expect(resumeRes.status).toBe(200);
    await expect(resumeRes.json()).resolves.toEqual({
      data: { jobId: pausedItem.key, status: 'running' },
    });

    // Cancel via publicHistoryKey succeeds and transitions to terminal cancelled
    const cancelRes = await callEndpoint(cancelPost, pausedItem.key);
    expect(cancelRes.status).toBe(200);
    await expect(cancelRes.json()).resolves.toEqual({
      data: { jobId: pausedItem.key, status: 'cancelled' },
    });

    const cancelledItem = listJobHistory(db, { type: JobType.SYNC }).items[0];
    expect(cancelledItem.controls).toEqual({
      canCancel: false,
      canPause: false,
      canResume: false,
      canRetry: false,
      canDismiss: false,
    });
    expect((await callEndpoint(cancelPost, cancelledItem.key)).status).toBe(409);
    expect((await callEndpoint(retryPost, cancelledItem.key)).status).toBe(409);
  });

  it('supports dead-letter retry and dismiss via public history key and mirrors readOnly/aiEnabled guards', async () => {
    const syncId = createJob(db, JobType.SYNC);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      failJob(db, syncId, 'Paperless network timeout contacting https://secret.internal/api');
    }

    const syncHistory = listJobHistory(db, {
      type: JobType.SYNC,
      readOnly: true,
      aiEnabled: false,
    }).items[0];
    expect(syncHistory.failureSummary).toEqual({
      category: 'connection',
      summary: 'Connection or upstream service error; automatic retries exhausted.',
    });
    expect(syncHistory.controls).toEqual({
      canCancel: false,
      canPause: false,
      canResume: false,
      canRetry: true,
      canDismiss: true,
    });

    const retryRes = await callEndpoint(retryPost, syncHistory.key, {
      PAPERLESS_READ_ONLY: true,
      AI_ENABLED: false,
    });
    expect(retryRes.status).toBe(202);
    await expect(retryRes.json()).resolves.toEqual({
      data: { jobId: syncHistory.key, status: 'pending' },
    });
    expect(getJob(db, syncId)?.status).toBe('pending');
    expect(runtimeMocks.dispatchPending).toHaveBeenCalledTimes(1);

    // Cancel pending sync job to free the lease before testing an AI writing dead-letter job
    expect((await callEndpoint(cancelPost, syncId)).status).toBe(200);

    const aiId = createJob(db, JobType.AI_APPLY);
    failJob(db, aiId, 'OpenAI 401 Unauthorized: Bearer sk-live-secret-key');

    // Under readOnly: true, retry is disallowed both in controls and by the server endpoint
    const readOnlyItem = listJobHistory(db, {
      type: JobType.AI_APPLY,
      readOnly: true,
      aiEnabled: true,
    }).items[0];
    expect(readOnlyItem.controls.canRetry).toBe(false);
    expect(readOnlyItem.controls.canDismiss).toBe(true);
    expect(
      (
        await callEndpoint(retryPost, readOnlyItem.key, {
          PAPERLESS_READ_ONLY: true,
          AI_ENABLED: true,
        })
      ).status,
    ).toBe(403);

    // Under aiEnabled: false, retry is disallowed both in controls and by the server endpoint
    const aiDisabledItem = listJobHistory(db, {
      type: JobType.AI_APPLY,
      readOnly: false,
      aiEnabled: false,
    }).items[0];
    expect(aiDisabledItem.controls.canRetry).toBe(false);
    expect(aiDisabledItem.controls.canDismiss).toBe(true);
    expect(
      (
        await callEndpoint(retryPost, aiDisabledItem.key, {
          PAPERLESS_READ_ONLY: false,
          AI_ENABLED: false,
        })
      ).status,
    ).toBe(400);

    // Dismissing the dead-letter job via publicHistoryKey clears both retry and dismiss eligibility
    const dismissRes = await callEndpoint(dismissPost, aiDisabledItem.key);
    expect(dismissRes.status).toBe(200);
    await expect(dismissRes.json()).resolves.toEqual({
      data: { jobId: aiDisabledItem.key, dismissed: true },
    });
    const afterDismiss = listJobHistory(db, {
      type: JobType.AI_APPLY,
      readOnly: false,
      aiEnabled: true,
    }).items[0];
    expect(afterDismiss.controls).toEqual({
      canCancel: false,
      canPause: false,
      canResume: false,
      canRetry: false,
      canDismiss: false,
    });
    expect((await callEndpoint(retryPost, afterDismiss.key)).status).toBe(409);
    expect((await callEndpoint(dismissPost, afterDismiss.key)).status).toBe(409);
  });
});
