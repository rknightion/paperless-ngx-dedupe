import { parentPort, workerData } from 'node:worker_threads';
import { context } from '@opentelemetry/api';
import type Database from 'better-sqlite3';
import { createDatabaseWithHandle } from '../db/client.js';
import {
  updateJobProgress,
  completeJob,
  failJob,
  getJob,
  finalizeCancelledJob,
} from './manager.js';
import { createLogger } from '../logger.js';
import {
  initWorkerTelemetry,
  shutdownWorkerTelemetry,
  flushWorkerTelemetry,
  extractTraceContext,
} from '../telemetry/worker.js';
import { withSpan } from '../telemetry/spans.js';
import { withPyroscopeLabels } from '../telemetry/pyroscope.js';
import type { AppDatabase } from '../db/client.js';
import { parseConfig } from '../config.js';
import { getNotificationSettings } from '../notifications/settings.js';
import { sendNotification } from '../notifications/send.js';

export type ProgressCallback = (
  progress: number,
  message?: string,
  phaseProgress?: number,
) => Promise<void>;

export interface WorkerContext {
  db: AppDatabase;
  sqlite: import('better-sqlite3').Database; // eslint-disable-line @typescript-eslint/consistent-type-imports
  jobId: string;
  taskData: unknown;
  executionToken?: string;
  /** Register delivery work that cannot hold the job's completion or lease open. */
  afterCompletion?: (deliver: () => Promise<unknown>) => void;
}

export type TaskFunction = (ctx: WorkerContext, onProgress: ProgressCallback) => Promise<unknown>;

export interface WorkerTaskData {
  jobId: string;
  dbPath: string;
  executionToken: string;
  taskData?: unknown;
  traceContext?: Record<string, string>;
}

export interface WorkerReadyMessage {
  type: 'worker-ready';
  jobId: string;
  executionToken: string;
  claimed: boolean;
}

type NotifyWorkerReady = (message: WorkerReadyMessage) => void;

function notifyParentReady(message: WorkerReadyMessage): void {
  parentPort?.postMessage(message);
}

/**
 * Atomically turns one dispatchable job into a running worker. jobId is the
 * immutable execution identity: dispatch_intent enforces one unique job_id
 * per durable intent, so it is equivalent to that intent's dispatchKey for
 * worker-side idempotency.
 */
export function claimWorkerJob(
  sqlite: Database.Database,
  jobId: string,
  executionToken: string,
  now: Date = new Date(),
): boolean {
  const result = sqlite
    .prepare(
      `UPDATE job
       SET status = 'running', started_at = ?, execution_token = ?
       WHERE id = ? AND status = 'pending'
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`,
    )
    .run(now.toISOString(), executionToken, jobId, now.toISOString());
  return result.changes === 1;
}

/** Release only this launch's live claim after the worker has stopped pre-ready. */
export function releaseWorkerClaimForRetry(
  sqlite: Database.Database,
  jobId: string,
  executionToken: string,
): boolean {
  const result = sqlite
    .prepare(
      `UPDATE job
       SET status = 'pending', started_at = NULL, execution_token = NULL
       WHERE id = ? AND status = 'running' AND execution_token = ?`,
    )
    .run(jobId, executionToken);
  return result.changes === 1;
}

export async function runWorkerTask(taskFn: TaskFunction): Promise<void> {
  return runWorkerTaskWithData(taskFn, workerData as WorkerTaskData);
}

/** Testable worker entry point that performs the durable execution claim. */
export async function runWorkerTaskWithData(
  taskFn: TaskFunction,
  workerTaskData: WorkerTaskData,
  notifyReady: NotifyWorkerReady = notifyParentReady,
): Promise<void> {
  const { jobId, dbPath, executionToken, taskData, traceContext } = workerTaskData as {
    jobId: string;
    dbPath: string;
    executionToken: string;
    taskData?: unknown;
    traceContext?: Record<string, string>;
  };

  // Initialize OTEL in this worker thread (no-op if OTEL_ENABLED !== 'true')
  await initWorkerTelemetry(`worker-${jobId.slice(0, 8)}`);

  // Restore parent trace context from the HTTP request that spawned this job
  const parentContext = extractTraceContext(traceContext);

  const logger = createLogger('worker');
  const { db, sqlite } = createDatabaseWithHandle(dbPath);

  const claimed = claimWorkerJob(sqlite, jobId, executionToken);
  notifyReady({ type: 'worker-ready', jobId, executionToken, claimed });
  if (!claimed) {
    logger.info({ jobId }, 'Worker execution claim already owned or not yet retry-eligible');
    await shutdownWorkerTelemetry();
    return;
  }

  logger.info({ jobId }, 'Worker task started');

  let lastCancelCheck = Date.now();
  const completionDeliveries: Array<() => Promise<unknown>> = [];
  let lastFlushTime = Date.now();
  const FLUSH_INTERVAL_MS = 30_000;

  const onProgress: ProgressCallback = async (
    progress: number,
    message?: string,
    phaseProgress?: number,
  ) => {
    updateJobProgress(db, jobId, progress, message, phaseProgress, executionToken);

    const now = Date.now();

    // Check for cancellation/pause every 2 seconds
    if (now - lastCancelCheck >= 2000) {
      lastCancelCheck = now;
      const currentJob = getJob(db, jobId);
      if (currentJob?.status === 'cancelled') {
        throw new CancellationError('Job was cancelled');
      }
      if (currentJob?.status === 'paused') {
        // Block until resumed or cancelled
        while (true) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const checkJob = getJob(db, jobId);
          if (!checkJob || checkJob.status === 'cancelled') {
            throw new CancellationError('Job was cancelled while paused');
          }
          if (checkJob.status === 'running') {
            break;
          }
        }
      }
    }

    // Periodic telemetry flush to prevent span/metric accumulation
    if (now - lastFlushTime >= FLUSH_INTERVAL_MS) {
      lastFlushTime = now;
      await flushWorkerTelemetry();
    }
  };

  let cancelledResult: unknown;

  try {
    // Run task within the parent trace context so spans are linked
    await context.with(parentContext, async () => {
      await withPyroscopeLabels({ operation: 'worker' }, async () => {
        await withSpan('dedupe.worker.task', { 'app.job.id': jobId }, async () => {
          const result = await taskFn(
            {
              db,
              sqlite,
              jobId,
              taskData,
              executionToken,
              afterCompletion: (deliver) => {
                completionDeliveries.push(deliver);
              },
            },
            onProgress,
          );
          completeJob(db, jobId, result, executionToken);
          logger.info({ jobId }, 'Worker task completed successfully');
          if (getJob(db, jobId)?.status === 'completed') {
            for (const deliver of completionDeliveries) {
              try {
                await deliver();
              } catch {
                logger.warn('Post-completion notification failed');
              }
            }
          }
        });
      });
    });
  } catch (error) {
    if (error instanceof CancellationError) {
      cancelledResult = error.result;
      logger.info({ jobId }, 'Worker task cancelled');
      return;
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    const partialResult =
      error instanceof Error && 'result' in error
        ? (error as Error & { result?: unknown }).result
        : undefined;
    failJob(db, jobId, errorMessage, executionToken, partialResult);
    if (partialResult !== undefined && getJob(db, jobId)?.status === 'cancelled') {
      cancelledResult = partialResult;
    }
    logger.error({ jobId, error: errorMessage }, 'Worker task failed');
    if (process.env.NOTIFY_URL) {
      try {
        const failed = getJob(db, jobId);
        const preferences = getNotificationSettings(db);
        if (
          failed?.status === 'failed' &&
          preferences.onJobFailure &&
          (!preferences.scheduledRunsOnly ||
            failed.triggerKind === 'schedule' ||
            failed.triggerKind === 'dependency')
        ) {
          await sendNotification(parseConfig(process.env), {
            event: 'job.failed',
            occurredAt: failed.completedAt ?? new Date().toISOString(),
            data: { jobId, jobType: failed.type },
          });
        }
      } catch {
        logger.warn('Post-failure notification failed');
      }
    }
  } finally {
    finalizeCancelledJob(db, jobId, cancelledResult);
    await shutdownWorkerTelemetry();
  }
}

export class CancellationError extends Error {
  constructor(
    message: string,
    public readonly result?: unknown,
  ) {
    super(message);
    this.name = 'CancellationError';
  }
}
