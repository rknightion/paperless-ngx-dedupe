import {
  createDatabaseWithHandle,
  consumeDispatchIntents,
  enqueueManualOperation,
  migrateDatabase,
} from '@paperless-dedupe/core';
import { claimWorkerJob } from '@paperless-dedupe/core/jobs/worker-entry.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';

import { createJobDispatcher, resolveServerWorkerPath } from '../job-dispatcher.js';
import { createRuntimeAcceptingGate, RuntimeUnavailableError } from '../scheduler.js';

function createSqlite(intent: {
  id: string;
  jobId: string;
  task: string;
  status?: string;
  taskDataJson?: string | null;
  jobStatus?: string;
  executionToken?: string | null;
}) {
  return {
    prepare: vi.fn((query: string) => ({
      get: vi.fn(() =>
        query.includes('FROM job')
          ? {
              status: intent.jobStatus ?? 'pending',
              executionToken: intent.executionToken ?? null,
            }
          : {
              id: intent.id,
              jobId: intent.jobId,
              task: intent.task,
              status: intent.status ?? 'dispatching',
              taskDataJson: intent.taskDataJson ?? null,
            },
      ),
    })),
  };
}

describe('createJobDispatcher', () => {
  const temporaryDirectories: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it('resolves the explicit local workspace worker build', () => {
    const expected = '/repo/packages/core/dist/jobs/workers/sync-worker.js';

    expect(
      resolveServerWorkerPath('sync-worker', {
        cwd: '/repo/packages/web',
        exists: (candidate) => candidate === expected,
        fallback: vi.fn(),
      }),
    ).toBe(expected);
  });

  it('resolves production workers from the deployed core package', () => {
    const expected =
      '/app/node_modules/@paperless-dedupe/core/dist/jobs/workers/analysis-worker.js';

    expect(
      resolveServerWorkerPath('analysis-worker', {
        cwd: '/app',
        exists: (candidate) => candidate === expected,
        fallback: vi.fn(),
      }),
    ).toBe(expected);
  });

  it('resolves persisted task data and launches the matching worker', async () => {
    const sqlite = createSqlite({
      id: 'intent-1',
      jobId: 'job-1',
      task: 'sync',
      taskDataJson: JSON.stringify({ force: true, purge: true }),
    });
    const launch = vi.fn(() => ({
      jobId: 'job-1',
      worker: {},
      ready: Promise.resolve({ claimed: true }),
      done: Promise.resolve(),
    }));
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: launch as never,
      getWorkerPath: vi.fn(() => '/workers/sync-worker.js'),
    });

    await dispatcher.launchIntent('intent-1', 'dispatch-key');

    expect(launch).toHaveBeenCalledWith({
      jobId: 'job-1',
      dbPath: '/data/app.db',
      workerScriptPath: '/workers/sync-worker.js',
      taskData: { force: true, purge: true },
    });
  });

  it.each([
    ['ai_apply', 'ai-apply-worker'],
    ['ai_revert', 'ai-revert-worker'],
  ])('dispatches durable %s intent task data to %s', async (task, workerName) => {
    const sqlite = createSqlite({
      id: `intent-${task}`,
      jobId: `job-${task}`,
      task,
      taskDataJson: JSON.stringify({ planToken: 'opaque-reviewed-plan-token' }),
    });
    const launch = vi.fn(() => ({
      jobId: `job-${task}`,
      worker: {},
      ready: Promise.resolve({ claimed: true }),
      done: Promise.resolve(),
    }));
    const resolveWorker = vi.fn(() => `/workers/${workerName}.js`);
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: launch as never,
      getWorkerPath: resolveWorker,
    });

    await dispatcher.launchIntent(`intent-${task}`, `dispatch-${task}`);

    expect(resolveWorker).toHaveBeenCalledWith(workerName);
    expect(launch).toHaveBeenCalledWith({
      jobId: `job-${task}`,
      dbPath: '/data/app.db',
      workerScriptPath: `/workers/${workerName}.js`,
      taskData: { planToken: 'opaque-reviewed-plan-token' },
    });
  });

  it('dispatches durable custom-field discovery to its dedicated worker', async () => {
    const sqlite = createSqlite({
      id: 'intent-custom-fields',
      jobId: 'job-custom-fields',
      task: 'custom_field_discovery',
      taskDataJson: JSON.stringify({ existingFieldNames: ['Account number'] }),
    });
    const launch = vi.fn(() => ({
      jobId: 'job-custom-fields',
      worker: {},
      ready: Promise.resolve({ claimed: true }),
      done: Promise.resolve(),
    }));
    const resolveWorker = vi.fn(() => '/workers/custom-field-discovery-worker.js');
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: launch as never,
      getWorkerPath: resolveWorker,
    });

    await dispatcher.launchIntent('intent-custom-fields', 'dispatch-custom-fields');

    expect(resolveWorker).toHaveBeenCalledWith('custom-field-discovery-worker');
    expect(launch).toHaveBeenCalledWith({
      jobId: 'job-custom-fields',
      dbPath: '/data/app.db',
      workerScriptPath: '/workers/custom-field-discovery-worker.js',
      taskData: { existingFieldNames: ['Account number'] },
    });
  });

  it.each([
    ['ai_apply', 'ai_apply', 'ai-apply-worker'],
    ['ai_revert', 'ai_revert', 'ai-revert-worker'],
  ])(
    'replays accepted %s work from its durable intent after a process restart',
    async (operation, jobType, workerName) => {
      const directory = mkdtempSync(join(tmpdir(), `paperless-${operation}-restart-`));
      temporaryDirectories.push(directory);
      const dbPath = join(directory, 'jobs.sqlite');
      const first = createDatabaseWithHandle(dbPath);
      await migrateDatabase(first.sqlite);
      const intent = enqueueManualOperation(
        first.sqlite,
        operation as 'ai_apply' | 'ai_revert',
        { kind: 'manual' },
        jobType,
        { planToken: 'opaque-reviewed-plan-token' },
      );
      first.sqlite.close();

      const restarted = createDatabaseWithHandle(dbPath);
      await migrateDatabase(restarted.sqlite);
      const launch = vi.fn(() => ({
        jobId: intent.jobId!,
        worker: {},
        ready: Promise.resolve({ claimed: true }),
        done: Promise.resolve(),
      }));
      const dispatcher = createJobDispatcher({
        sqlite: restarted.sqlite,
        dbPath,
        logger: { info: vi.fn(), error: vi.fn() } as never,
        launchWorker: launch as never,
        getWorkerPath: vi.fn(() => `/workers/${workerName}.js`),
      });

      const result = await consumeDispatchIntents(dispatcher, new Date());

      expect(result).toMatchObject({ dispatched: 1, retried: 0, deadLettered: 0 });
      expect(launch).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: intent.jobId,
          workerScriptPath: `/workers/${workerName}.js`,
          taskData: { planToken: 'opaque-reviewed-plan-token' },
        }),
      );
      restarted.sqlite.close();
    },
  );

  it('does not acknowledge dispatch until the worker is ready', async () => {
    vi.useFakeTimers();
    const sqlite = createSqlite({
      id: 'intent-ready',
      jobId: 'job-ready',
      task: 'sync',
    });
    let acknowledge!: (value: { claimed: boolean }) => void;
    const ready = new Promise<{ claimed: boolean }>((resolve) => {
      acknowledge = resolve;
    });
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: vi.fn(() => ({
        jobId: 'job-ready',
        worker: {},
        ready,
        done: new Promise<void>(() => undefined),
      })) as never,
      getWorkerPath: vi.fn(() => '/workers/sync-worker.js'),
    });
    let settled = false;

    const launching = dispatcher
      .launchIntent('intent-ready', 'dispatch-key')
      .finally(() => (settled = true));
    await Promise.resolve();
    await Promise.resolve();

    expect(settled).toBe(false);
    acknowledge({ claimed: true });
    await launching;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a readiness deadline that can outlive the durable dispatch claim', () => {
    expect(() =>
      createJobDispatcher({
        sqlite: createSqlite({
          id: 'intent-invalid-timeout',
          jobId: 'job-invalid-timeout',
          task: 'sync',
        }) as never,
        dbPath: '/data/app.db',
        logger: { info: vi.fn(), error: vi.fn() } as never,
        readinessTimeoutMs: 5 * 60 * 1000,
      }),
    ).toThrow('shorter than 300000ms');
  });

  it('terminates and retries a worker that never acknowledges readiness', async () => {
    vi.useFakeTimers();
    const sqlite = createSqlite({
      id: 'intent-timeout',
      jobId: 'job-timeout',
      task: 'sync',
    });
    let finishWorker!: () => void;
    const done = new Promise<void>((resolve) => {
      finishWorker = resolve;
    });
    const terminate = vi.fn(async () => {
      finishWorker();
      return 1;
    });
    const abortBeforeReady = vi.fn(async () => {
      await terminate();
      await done;
    });
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      readinessTimeoutMs: 50,
      launchWorker: vi.fn(() => ({
        jobId: 'job-timeout',
        worker: { terminate },
        ready: new Promise<{ claimed: boolean }>(() => undefined),
        done,
        abortBeforeReady,
      })) as never,
      getWorkerPath: vi.fn(() => '/workers/sync-worker.js'),
    });

    const launching = dispatcher.launchIntent('intent-timeout', 'dispatch-key');
    await vi.advanceTimersByTimeAsync(50);

    await expect(launching).rejects.toThrow('did not acknowledge readiness within 50ms');
    expect(abortBeforeReady).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('waits for termination and releases a claimed job before exposing a readiness timeout', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'paperless-dispatch-timeout-'));
    temporaryDirectories.push(directory);
    const dbPath = join(directory, 'jobs.sqlite');
    const { sqlite } = createDatabaseWithHandle(dbPath);
    await migrateDatabase(sqlite);
    const intent = enqueueManualOperation(sqlite, 'sync', { kind: 'manual' }, 'sync');
    const dispatcher = createJobDispatcher({
      sqlite,
      dbPath,
      logger: { info: vi.fn(), error: vi.fn() } as never,
      readinessTimeoutMs: 500,
      getWorkerPath: vi.fn(() =>
        resolve('..', 'core', 'src/jobs/__tests__/fixtures/worker-claim-then-hang.mjs'),
      ),
    });

    const launching = dispatcher.launchIntent(intent.id, intent.dispatchKey!);
    await expect
      .poll(
        () =>
          (
            sqlite
              .prepare('SELECT status, execution_token AS executionToken FROM job WHERE id = ?')
              .get(intent.jobId!) as { status: string; executionToken: string | null }
          ).status,
      )
      .toBe('running');
    await expect(launching).rejects.toThrow('did not acknowledge readiness within 500ms');

    expect(
      sqlite
        .prepare(
          `SELECT status, started_at AS startedAt, execution_token AS executionToken
           FROM job WHERE id = ?`,
        )
        .get(intent.jobId!),
    ).toEqual({ status: 'pending', startedAt: null, executionToken: null });
    sqlite.close();
  });

  it('ignores a late readiness acknowledgement after timeout without an unhandled rejection', async () => {
    vi.useFakeTimers();
    const sqlite = createSqlite({
      id: 'intent-late-ready',
      jobId: 'job-late-ready',
      task: 'analysis',
    });
    let acknowledge!: (value: { claimed: boolean }) => void;
    const ready = new Promise<{ claimed: boolean }>((resolve) => {
      acknowledge = resolve;
    });
    let finishWorker!: () => void;
    const done = new Promise<void>((resolve) => {
      finishWorker = resolve;
    });
    const terminate = vi.fn(async () => {
      finishWorker();
      return 1;
    });
    const abortBeforeReady = vi.fn(async () => {
      await terminate();
      await done;
    });
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      readinessTimeoutMs: 25,
      launchWorker: vi.fn(() => ({
        jobId: 'job-late-ready',
        worker: { terminate },
        ready,
        done,
        abortBeforeReady,
      })) as never,
      getWorkerPath: vi.fn(() => '/workers/analysis-worker.js'),
    });

    const launching = dispatcher.launchIntent('intent-late-ready', 'dispatch-key');
    await vi.advanceTimersByTimeAsync(25);
    await expect(launching).rejects.toThrow('did not acknowledge readiness within 25ms');

    acknowledge({ claimed: true });
    await Promise.resolve();
    expect(abortBeforeReady).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('does not launch a later intent after shutdown begins', async () => {
    const gate = createRuntimeAcceptingGate();
    const sqlite = createSqlite({
      id: 'intent-gated',
      jobId: 'job-gated',
      task: 'sync',
    });
    let acknowledge!: (value: { claimed: boolean }) => void;
    const ready = new Promise<{ claimed: boolean }>((resolve) => {
      acknowledge = resolve;
    });
    const launch = vi.fn(() => ({
      jobId: 'job-gated',
      worker: {},
      ready,
      done: new Promise<void>(() => undefined),
    }));
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      acceptingGate: gate,
      launchWorker: launch as never,
      getWorkerPath: vi.fn(() => '/workers/sync-worker.js'),
    });

    const first = dispatcher.launchIntent('intent-gated', 'first-key');
    await Promise.resolve();
    gate.stopAccepting();
    acknowledge({ claimed: true });
    await first;

    await expect(dispatcher.launchIntent('intent-gated', 'second-key')).rejects.toThrow(
      RuntimeUnavailableError,
    );
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('does not cancel an active worker when the accepting gate stops', async () => {
    const gate = createRuntimeAcceptingGate();
    const terminate = vi.fn();
    const sqlite = createSqlite({
      id: 'intent-active',
      jobId: 'job-active',
      task: 'analysis',
    });
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      acceptingGate: gate,
      launchWorker: vi.fn(() => ({
        jobId: 'job-active',
        worker: { terminate },
        ready: Promise.resolve({ claimed: true }),
        done: new Promise<void>(() => undefined),
      })) as never,
      getWorkerPath: vi.fn(() => '/workers/analysis-worker.js'),
    });

    await dispatcher.launchIntent('intent-active', 'dispatch-key');
    gate.stopAccepting();

    expect(terminate).not.toHaveBeenCalled();
  });

  it('retries instead of dispatching when a worker declines a still-pending job', async () => {
    const sqlite = createSqlite({
      id: 'intent-not-eligible',
      jobId: 'job-not-eligible',
      task: 'sync',
      jobStatus: 'pending',
    });
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: vi.fn(() => ({
        jobId: 'job-not-eligible',
        executionToken: 'declined-launch',
        worker: {},
        ready: Promise.resolve({ claimed: false }),
        done: Promise.resolve(),
      })) as never,
      getWorkerPath: vi.fn(() => '/workers/sync-worker.js'),
    });

    await expect(dispatcher.launchIntent('intent-not-eligible', 'dispatch-key')).rejects.toThrow(
      'did not acquire durable execution',
    );
  });

  it('accepts a declined worker only when another execution token durably owns the job', async () => {
    const sqlite = createSqlite({
      id: 'intent-other-owner',
      jobId: 'job-other-owner',
      task: 'analysis',
      jobStatus: 'running',
      executionToken: 'other-owner',
    });
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: vi.fn(() => ({
        jobId: 'job-other-owner',
        executionToken: 'declined-launch',
        worker: {},
        ready: Promise.resolve({ claimed: false }),
        done: Promise.resolve(),
      })) as never,
      getWorkerPath: vi.fn(() => '/workers/analysis-worker.js'),
    });

    await expect(dispatcher.launchIntent('intent-other-owner', 'dispatch-key')).resolves.toBe(
      undefined,
    );
  });

  it('uses one launch for concurrent calls with the same intent id', async () => {
    const sqlite = createSqlite({
      id: 'intent-2',
      jobId: 'job-2',
      task: 'analysis',
      taskDataJson: JSON.stringify({ force: false }),
    });
    const launch = vi.fn(() => ({
      jobId: 'job-2',
      worker: {},
      ready: Promise.resolve({ claimed: true }),
      done: new Promise<void>(() => undefined),
    }));
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: launch as never,
      getWorkerPath: vi.fn(() => '/workers/analysis-worker.js'),
    });

    await Promise.all([
      dispatcher.launchIntent('intent-2', 'dispatch-key'),
      dispatcher.launchIntent('intent-2', 'dispatch-key'),
    ]);

    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('lets only one of two executor instances claim durable task execution', async () => {
    const { sqlite } = createDatabaseWithHandle(':memory:');
    await migrateDatabase(sqlite);
    const intent = enqueueManualOperation(sqlite, 'analysis', { kind: 'manual' }, 'analysis', {
      force: true,
    });
    let executions = 0;
    const launch = vi.fn((options: { jobId: string }) => {
      const executionToken = `executor-${launch.mock.calls.length}`;
      if (claimWorkerJob(sqlite, options.jobId, executionToken)) executions += 1;
      return {
        jobId: options.jobId,
        executionToken,
        worker: {},
        ready: Promise.resolve({ claimed: executions === 1 }),
        done: Promise.resolve(),
      };
    });
    const options = {
      sqlite,
      dbPath: ':memory:',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: launch as never,
      getWorkerPath: vi.fn(() => '/workers/analysis-worker.js'),
    };
    const first = createJobDispatcher(options);
    const second = createJobDispatcher(options);

    await Promise.all([
      first.launchIntent(intent.id, intent.dispatchKey!),
      second.launchIntent(intent.id, intent.dispatchKey!),
    ]);

    expect(launch).toHaveBeenCalledTimes(2);
    expect(executions).toBe(1);
    sqlite.close();
  });

  it('does not relaunch an intent already marked dispatched', async () => {
    const sqlite = createSqlite({
      id: 'intent-3',
      jobId: 'job-3',
      task: 'ai_processing',
      status: 'dispatched',
    });
    const launch = vi.fn();
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: launch as never,
      getWorkerPath: vi.fn(() => '/workers/ai-processing-worker.js'),
    });

    await dispatcher.launchIntent('intent-3', 'dispatch-key');

    expect(launch).not.toHaveBeenCalled();
  });

  it('rejects an unsupported task even when the durable job is no longer pending', async () => {
    const sqlite = createSqlite({
      id: 'intent-legacy',
      jobId: 'job-legacy',
      task: 'legacy_direct_worker',
      jobStatus: 'running',
    });
    const launch = vi.fn();
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: launch as never,
      getWorkerPath: vi.fn(),
    });

    await expect(dispatcher.launchIntent('intent-legacy', 'dispatch-key')).rejects.toThrow(
      "Dispatch intent 'intent-legacy' has unsupported task 'legacy_direct_worker'",
    );

    expect(launch).not.toHaveBeenCalled();
  });

  it('rejects malformed persisted task data before worker launch', async () => {
    const sqlite = createSqlite({
      id: 'intent-4',
      jobId: 'job-4',
      task: 'sync',
      taskDataJson: '{not-json',
    });
    const launch = vi.fn();
    const dispatcher = createJobDispatcher({
      sqlite: sqlite as never,
      dbPath: '/data/app.db',
      logger: { info: vi.fn(), error: vi.fn() } as never,
      launchWorker: launch as never,
      getWorkerPath: vi.fn(() => '/workers/sync-worker.js'),
    });

    await expect(dispatcher.launchIntent('intent-4', 'dispatch-key')).rejects.toThrow(
      'invalid persisted task data',
    );
    expect(launch).not.toHaveBeenCalled();
  });
});

it('dispatches a restore job through the existing duplicate mutation lease to its own worker', async () => {
  const handle = createDatabaseWithHandle(':memory:');
  await migrateDatabase(handle.sqlite);
  const intent = enqueueManualOperation(
    handle.sqlite,
    'duplicate_delete',
    { kind: 'manual' },
    'duplicate_restore',
    { planId: 'completed-plan' },
  );
  const launch = vi.fn(() => ({
    jobId: intent.jobId,
    worker: {},
    ready: Promise.resolve({ claimed: true }),
    done: Promise.resolve(),
  }));
  const resolveWorker = vi.fn((name: string) => `/workers/${name}.js`);
  const dispatcher = createJobDispatcher({
    sqlite: handle.sqlite,
    dbPath: ':memory:',
    logger: { info: vi.fn(), error: vi.fn() } as never,
    launchWorker: launch as never,
    getWorkerPath: resolveWorker,
  });
  try {
    await dispatcher.launchIntent(intent.id, 'restore-dispatch');
    expect(resolveWorker).toHaveBeenCalledExactlyOnceWith('restore-worker');
    expect(launch).toHaveBeenCalledWith({
      jobId: intent.jobId,
      dbPath: ':memory:',
      workerScriptPath: '/workers/restore-worker.js',
      taskData: { planId: 'completed-plan' },
    });
    expect(
      handle.sqlite
        .prepare('SELECT operation FROM operation_lease WHERE owner_id=?')
        .get(intent.jobId),
    ).toEqual({ operation: 'duplicate_delete' });
  } finally {
    handle.sqlite.close();
  }
});
