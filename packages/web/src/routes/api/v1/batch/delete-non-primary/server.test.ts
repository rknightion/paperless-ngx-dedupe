import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type AppDatabase,
  createDatabaseWithHandle,
  createDuplicateDeletionPlan,
  document,
  duplicateGroup,
  duplicateMember,
  JobType,
  migrateDatabase,
} from '@paperless-dedupe/core';
import type Database from 'better-sqlite3';
import { createJobDispatcher } from '$lib/server/job-dispatcher';
import {
  createRuntime,
  createRuntimeAcceptingGate,
  type ServerRuntime,
} from '$lib/server/scheduler';

const mocks = vi.hoisted(() => ({
  getServerRuntime: vi.fn(),
  launchWorker: vi.fn(),
}));

vi.mock('../../../../../runtime.server', () => ({
  getServerRuntime: mocks.getServerRuntime,
}));

import { POST } from './+server';

function seedPendingGroup(db: AppDatabase): void {
  db.insert(document)
    .values([
      {
        id: 'doc-primary',
        paperlessId: 101,
        title: 'Primary',
        syncedAt: '2026-07-24T09:00:00.000Z',
      },
      {
        id: 'doc-duplicate',
        paperlessId: 202,
        title: 'Duplicate',
        syncedAt: '2026-07-24T09:00:00.000Z',
      },
    ])
    .run();
  db.insert(duplicateGroup)
    .values({
      id: 'group-1',
      confidenceScore: 0.97,
      algorithmVersion: 'wave-3',
      status: 'pending',
      createdAt: '2026-07-24T09:00:00.000Z',
      updatedAt: '2026-07-24T10:00:00.000Z',
    })
    .run();
  db.insert(duplicateMember)
    .values([
      {
        id: 'member-primary',
        groupId: 'group-1',
        documentId: 'doc-primary',
        isPrimary: true,
      },
      {
        id: 'member-duplicate',
        groupId: 'group-1',
        documentId: 'doc-duplicate',
        isPrimary: false,
      },
    ])
    .run();
}

describe('POST /api/v1/batch/delete-non-primary', () => {
  let db: AppDatabase;
  let sqlite: Database.Database;
  let runtime: ServerRuntime;

  beforeEach(async () => {
    vi.clearAllMocks();
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    sqlite = handle.sqlite;
    await migrateDatabase(sqlite);
    seedPendingGroup(db);

    mocks.launchWorker.mockImplementation((options: { jobId: string }) => ({
      jobId: options.jobId,
      executionToken: 'exec-token-1',
      worker: {},
      ready: Promise.resolve({ claimed: true }),
      done: Promise.resolve(),
      abortBeforeReady: vi.fn(),
    }));

    const acceptingGate = createRuntimeAcceptingGate();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    const dispatcher = createJobDispatcher({
      sqlite,
      dbPath: ':memory:',
      logger,
      acceptingGate,
      launchWorker: mocks.launchWorker as never,
      getWorkerPath: (name) => `/workers/${name}.js`,
    });
    runtime = createRuntime({
      config: { DATABASE_URL: ':memory:' } as never,
      db,
      sqlite,
      logger,
      dispatcher,
      acceptingGate,
    });
    mocks.getServerRuntime.mockResolvedValue(runtime);
  });

  afterEach(() => {
    sqlite.close();
  });

  it('rejects at entry without reading the request after shutdown', async () => {
    runtime.acceptingGate.stopAccepting();
    const json = vi.fn();

    const response = await POST({
      request: { json },
      locals: { db, config: { PAPERLESS_READ_ONLY: false } },
    } as never);

    expect(response.status).toBe(503);
    expect(json).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT count(*) AS count FROM job').get()).toEqual({ count: 0 });
    expect(sqlite.prepare('SELECT count(*) AS count FROM dispatch_intent').get()).toEqual({
      count: 0,
    });
    expect(mocks.launchWorker).not.toHaveBeenCalled();
  });

  it('creates no plan, job, or worker when shutdown begins while reading JSON', async () => {
    const request = {
      async json() {
        runtime.acceptingGate.stopAccepting();
        return { groupIds: ['group-1'], confirm: true };
      },
    };

    const response = await POST({
      request,
      locals: { db, config: { PAPERLESS_READ_ONLY: false } },
    } as never);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', retryable: true },
    });
    expect(sqlite.prepare('SELECT count(*) AS count FROM reviewed_mutation_plan').get()).toEqual({
      count: 0,
    });
    expect(sqlite.prepare('SELECT count(*) AS count FROM job').get()).toEqual({ count: 0 });
    expect(sqlite.prepare('SELECT count(*) AS count FROM dispatch_intent').get()).toEqual({
      count: 0,
    });
    expect(mocks.launchWorker).not.toHaveBeenCalled();
  });

  it('queues a durable batch_operation job and dispatches batch-worker for a reviewed plan token', async () => {
    const preview = createDuplicateDeletionPlan(db, ['group-1']);

    const response = await POST({
      request: {
        json: vi.fn().mockResolvedValue({
          planToken: preview.token,
          confirm: true,
        }),
      },
      locals: {
        db,
        config: { PAPERLESS_READ_ONLY: false, DATABASE_URL: ':memory:' },
      },
    } as never);

    expect(response.status).toBe(202);
    const body = await response.json();
    const jobId = body.data.jobId as string;
    expect(jobId).toEqual(expect.any(String));

    expect(sqlite.prepare('SELECT id, type, status FROM job WHERE id = ?').get(jobId)).toEqual({
      id: jobId,
      type: 'batch_operation',
      status: 'pending',
    });
    expect(
      sqlite
        .prepare('SELECT job_id, task, operation, status FROM dispatch_intent WHERE job_id = ?')
        .get(jobId),
    ).toEqual({
      job_id: jobId,
      task: 'duplicate_delete',
      operation: 'duplicate_delete',
      status: 'dispatched',
    });
    expect(mocks.launchWorker).toHaveBeenCalledExactlyOnceWith({
      jobId,
      dbPath: ':memory:',
      workerScriptPath: '/workers/batch-worker.js',
      taskData: { planToken: preview.token },
    });
  });

  it('preserves the legacy confirmed request while freezing it before durable dispatch', async () => {
    const response = await POST({
      request: {
        json: vi.fn().mockResolvedValue({
          groupIds: ['group-1'],
          confirm: true,
        }),
      },
      locals: {
        db,
        config: { PAPERLESS_READ_ONLY: false, DATABASE_URL: ':memory:' },
      },
    } as never);

    expect(response.status).toBe(202);
    const body = await response.json();
    const jobId = body.data.jobId as string;
    expect(jobId).toEqual(expect.any(String));

    const intentRow = sqlite
      .prepare('SELECT status, task_data_json FROM dispatch_intent WHERE job_id = ?')
      .get(jobId) as { status: string; task_data_json: string };
    expect(intentRow.status).toBe('dispatched');
    const taskData = JSON.parse(intentRow.task_data_json) as { planToken: string };
    expect(taskData.planToken).toEqual(expect.any(String));
    expect(taskData.planToken.length).toBeGreaterThanOrEqual(32);
    expect(taskData.planToken).not.toContain('group-1');

    expect(mocks.launchWorker).toHaveBeenCalledExactlyOnceWith({
      jobId,
      dbPath: ':memory:',
      workerScriptPath: '/workers/batch-worker.js',
      taskData: { planToken: taskData.planToken },
    });
  });

  it.each(['expired', 'consumed'] as const)(
    'rejects an %s plan with 409 without creating work or exposing the token',
    async (reason) => {
      const preview = createDuplicateDeletionPlan(db, ['group-1'], {
        now:
          reason === 'expired'
            ? new Date(Date.now() - 60 * 60 * 1000)
            : new Date(Date.now() + 60 * 1000),
      });
      if (reason === 'consumed') {
        sqlite
          .prepare('UPDATE reviewed_mutation_plan SET consumed_at = ?')
          .run(new Date().toISOString());
      }

      const response = await POST({
        request: {
          json: vi.fn().mockResolvedValue({ planToken: preview.token, confirm: true }),
        },
        locals: {
          db,
          config: { PAPERLESS_READ_ONLY: false, DATABASE_URL: ':memory:' },
        },
      } as never);

      expect(response.status).toBe(409);
      const rawBody = await response.text();
      expect(JSON.parse(rawBody)).toMatchObject({
        error: { code: 'CONFLICT', operation: 'batch_delete_non_primary', retryable: false },
      });
      expect(rawBody).not.toContain(preview.token);
      expect(sqlite.prepare('SELECT count(*) AS count FROM job').get()).toEqual({ count: 0 });
      expect(sqlite.prepare('SELECT count(*) AS count FROM dispatch_intent').get()).toEqual({
        count: 0,
      });
      expect(mocks.launchWorker).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'batch_operation',
      JobType.BATCH_OPERATION,
      { planToken: 'active-token-00000000000000000001' },
    ],
    ['duplicate_restore', JobType.DUPLICATE_RESTORE, { planId: 'plan-1' }],
  ])(
    'maps a conflicting %s job to 409 JOB_ALREADY_RUNNING without dispatching another worker',
    async (_label, activeJobType, activeTaskData) => {
      const existing = runtime.enqueueManual('duplicate_delete', activeJobType, activeTaskData);
      const preview = createDuplicateDeletionPlan(db, ['group-1']);

      const response = await POST({
        request: {
          json: vi.fn().mockResolvedValue({ planToken: preview.token, confirm: true }),
        },
        locals: {
          db,
          config: { PAPERLESS_READ_ONLY: false, DATABASE_URL: ':memory:' },
        },
      } as never);

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: {
          code: 'JOB_ALREADY_RUNNING',
          operation: 'batch_delete_non_primary',
          retryable: true,
        },
      });
      expect(sqlite.prepare('SELECT id FROM job').all()).toEqual([{ id: existing.jobId }]);
      expect(sqlite.prepare('SELECT id FROM dispatch_intent').all()).toEqual([{ id: existing.id }]);
      expect(mocks.launchWorker).not.toHaveBeenCalled();
    },
  );

  it('keeps the durable intent pending and returns 503 if shutdown wins during dispatch', async () => {
    const preview = createDuplicateDeletionPlan(db, ['group-1']);
    const dispatchPending = vi
      .spyOn(runtime, 'dispatchPending')
      .mockImplementationOnce(async () => {
        runtime.acceptingGate.stopAccepting();
        runtime.acceptingGate.assertAccepting();
        return { claimed: 0, launched: 0, deferred: 0, skipped: 0, failed: 0 };
      });

    const response = await POST({
      request: {
        json: vi.fn().mockResolvedValue({ planToken: preview.token, confirm: true }),
      },
      locals: {
        db,
        config: { PAPERLESS_READ_ONLY: false, DATABASE_URL: ':memory:' },
      },
    } as never);

    expect(response.status).toBe(503);
    expect(dispatchPending).toHaveBeenCalledOnce();
    expect(sqlite.prepare('SELECT status FROM dispatch_intent').all()).toEqual([
      { status: 'pending' },
    ]);
    expect(mocks.launchWorker).not.toHaveBeenCalled();
  });
});
