import { z } from 'zod';

import { CancellationError, runWorkerTask } from '../worker-entry.js';
import { getJob } from '../manager.js';
import type { ProgressCallback, WorkerContext } from '../worker-entry.js';
import { PaperlessClient } from '../../paperless/client.js';
import { PaperlessApiError, PaperlessConnectionError } from '../../paperless/errors.js';
import { toPaperlessConfig } from '../../paperless/schemas.js';
import { parseConfig } from '../../config.js';
import { planMetadataMerge } from '../../review/metadata-merge.js';
import { type DocumentUpdate } from '../../paperless/types.js';
import {
  claimDuplicateDeletionPlan,
  completeDuplicateDeletionPlan,
  finalizeDuplicateGroupLocally,
  getDuplicateDeletionCheckpointState,
  markDuplicateDocumentDeleteStarted,
  markDuplicateDocumentFailed,
  markDuplicateDocumentRemoteDeleted,
  markDuplicateGroupConflict,
  markDuplicateGroupStarted,
  markDuplicateGroupFailed,
  reconcileDuplicateDocumentLocally,
  revalidateFrozenDuplicateGroup,
  summarizeDuplicateDeletionCheckpoints,
  type DuplicateDeletionCheckpointSummary,
  type DuplicateDeletionError,
} from '../../review/mutation-plans.js';

const batchTaskDataSchema = z
  .object({
    planToken: z.string().min(32).max(256),
  })
  .strict();

type DeleteDocumentClient = Pick<PaperlessClient, 'deleteDocument'> &
  Partial<Pick<PaperlessClient, 'getDocument' | 'getTags' | 'updateDocument'>>;

export type ReviewedDuplicateDeletionResult = DuplicateDeletionCheckpointSummary;

export class DuplicateDeleteLeaseError extends Error {
  constructor() {
    super('Duplicate deletion worker does not own the required operation lease');
    this.name = 'DuplicateDeleteLeaseError';
  }
}

export class DuplicateDeletionRemoteError extends Error {
  constructor(
    public readonly retryable: boolean,
    public readonly result?: ReviewedDuplicateDeletionResult,
  ) {
    super(
      retryable
        ? 'Paperless duplicate deletion failed with a retryable network error'
        : 'Paperless duplicate deletion failed with a non-retryable remote error',
    );
    this.name = 'DuplicateDeletionRemoteError';
  }
}

export type DuplicateDeletionWorkerHooks = {
  /** Test seam for the exact remote-success / durable-checkpoint crash boundary. */
  afterRemoteDelete?: (paperlessId: number) => void | Promise<void>;
  /** Test seam for a mutation racing the coherent group/member snapshot. */
  afterRevalidationGroupRead?: () => void;
};

function assertDuplicateDeleteLease(ctx: WorkerContext): void {
  const lease = ctx.sqlite
    .prepare(
      `SELECT 1
       FROM operation_lease
       WHERE owner_id = ? AND operation = 'duplicate_delete'`,
    )
    .get(ctx.jobId);
  if (!lease) throw new DuplicateDeleteLeaseError();
}

function classifyPaperlessFailure(
  error: unknown,
): Pick<DuplicateDeletionError, 'code' | 'retryable'> {
  return {
    code: 'paperless_delete_failed',
    retryable:
      error instanceof PaperlessApiError
        ? error.isRetryable
        : error instanceof PaperlessConnectionError || error instanceof TypeError,
  };
}

export async function executeReviewedDuplicateDeletion(
  ctx: WorkerContext,
  onProgress: ProgressCallback,
  client: DeleteDocumentClient,
  now: Date = new Date(),
  hooks: DuplicateDeletionWorkerHooks = {},
): Promise<ReviewedDuplicateDeletionResult> {
  assertDuplicateDeleteLease(ctx);
  const taskData = batchTaskDataSchema.safeParse(ctx.taskData);
  if (!taskData.success) throw new Error('Invalid duplicate deletion task data');

  const plan = claimDuplicateDeletionPlan(ctx.db, taskData.data.planToken, ctx.jobId, now);
  const mergeErrors = new Map<string, DuplicateDeletionError>();
  const buildResult = (): ReviewedDuplicateDeletionResult => {
    const summary = summarizeDuplicateDeletionCheckpoints(ctx.sqlite, plan.planId);
    summary.errors = [
      ...new Map([
        ...summary.errors.map((error) => [error.groupId, error] as const),
        ...mergeErrors,
      ]).values(),
    ];
    return summary;
  };

  try {
    for (let index = 0; index < plan.groups.length; index++) {
      const frozenGroup = plan.groups[index];
      await onProgress(
        index / plan.groups.length,
        `Processing reviewed group ${index + 1} of ${plan.groups.length}`,
      );
      if (getJob(ctx.db, ctx.jobId)?.status === 'cancelled') {
        throw new CancellationError('Job was cancelled');
      }

      const beforeState = getDuplicateDeletionCheckpointState(ctx.sqlite, plan.planId);
      const beforeGroup = beforeState.groups.find(({ groupId }) => groupId === frozenGroup.groupId);
      if (beforeGroup?.status === 'completed' || beforeGroup?.status === 'conflict') continue;

      const revalidation = revalidateFrozenDuplicateGroup(ctx.db, frozenGroup, {
        afterGroupRead: hooks.afterRevalidationGroupRead,
        reconciledDocumentIds: new Set(
          beforeState.documents
            .filter(
              ({ groupId, status }) => groupId === frozenGroup.groupId && status === 'reconciled',
            )
            .map(({ documentId }) => documentId),
        ),
      });
      if (!revalidation.ok) {
        markDuplicateGroupConflict(
          ctx.sqlite,
          plan.planId,
          frozenGroup.groupId,
          revalidation.reason,
          now,
        );
        continue;
      }

      markDuplicateGroupStarted(ctx.sqlite, plan.planId, frozenGroup.groupId, now);
      if (plan.mergeMetadata) {
        try {
          if (getJob(ctx.db, ctx.jobId)?.status === 'cancelled')
            throw new CancellationError('Job was cancelled');
          const tags = await client.getTags!();
          const keeper = await client.getDocument!(frozenGroup.primaryPaperlessId);
          const others = [];
          for (const member of frozenGroup.nonPrimaryDocuments) {
            const checkpoint = beforeState.documents.find(
              (row) => row.groupId === frozenGroup.groupId && row.documentId === member.documentId,
            );
            if (checkpoint?.status === 'remote_deleted' || checkpoint?.status === 'reconciled')
              continue;
            try {
              others.push(await client.getDocument!(member.paperlessId));
            } catch (error) {
              // A crashed DELETE may have succeeded before its success checkpoint was written.
              if (
                checkpoint?.status !== 'delete_started' ||
                !(error instanceof PaperlessApiError) ||
                error.statusCode !== 404
              )
                throw error;
            }
          }
          const merge = planMetadataMerge(keeper, others, {
            inboxTagIds: tags.filter((tag) => tag.isInboxTag).map((tag) => tag.id),
          });
          const update: DocumentUpdate = {};
          if (merge.addCustomFields.length) {
            const fields = new Map(
              keeper.customFields.map((instance) => [instance.field, instance]),
            );
            for (const instance of merge.addCustomFields) fields.set(instance.field, instance);
            update.customFields = [...fields.values()];
          }
          if (merge.addTagIds.length) update.tags = [...keeper.tags, ...merge.addTagIds];
          if (merge.setCorrespondent !== null) update.correspondent = merge.setCorrespondent;
          if (merge.setDocumentType !== null) update.documentType = merge.setDocumentType;
          if (getJob(ctx.db, ctx.jobId)?.status === 'cancelled')
            throw new CancellationError('Job was cancelled');
          if (Object.keys(update).length)
            await client.updateDocument!(frozenGroup.primaryPaperlessId, update);
        } catch (error) {
          if (error instanceof CancellationError) throw error;
          markDuplicateGroupFailed(ctx.sqlite, plan.planId, frozenGroup.groupId);
          mergeErrors.set(frozenGroup.groupId, {
            groupId: frozenGroup.groupId,
            ...classifyPaperlessFailure(error),
          });
          continue;
        }
      }
      for (const frozenDocument of frozenGroup.nonPrimaryDocuments) {
        const checkpoint = getDuplicateDeletionCheckpointState(
          ctx.sqlite,
          plan.planId,
        ).documents.find(
          ({ groupId, documentId }) =>
            groupId === frozenGroup.groupId && documentId === frozenDocument.documentId,
        );
        if (checkpoint?.status === 'reconciled') continue;
        if (checkpoint?.status === 'remote_deleted') {
          reconcileDuplicateDocumentLocally(
            ctx.sqlite,
            plan.planId,
            frozenGroup.groupId,
            frozenDocument,
            now,
          );
          continue;
        }
        if (getJob(ctx.db, ctx.jobId)?.status === 'cancelled') {
          throw new CancellationError('Job was cancelled');
        }
        if (
          !markDuplicateDocumentDeleteStarted(
            ctx.sqlite,
            plan.planId,
            frozenGroup.groupId,
            frozenDocument.documentId,
            now,
          )
        ) {
          continue;
        }
        let remoteOutcome: 'deleted' | 'already_missing';
        try {
          await client.deleteDocument(frozenDocument.paperlessId);
          remoteOutcome = 'deleted';
        } catch (error) {
          if (error instanceof PaperlessApiError && error.statusCode === 404) {
            remoteOutcome = 'already_missing';
          } else {
            const failure = classifyPaperlessFailure(error);
            markDuplicateDocumentFailed(
              ctx.sqlite,
              plan.planId,
              frozenGroup.groupId,
              frozenDocument.documentId,
              failure.retryable,
              now,
            );
            continue;
          }
        }
        await hooks.afterRemoteDelete?.(frozenDocument.paperlessId);
        markDuplicateDocumentRemoteDeleted(
          ctx.sqlite,
          plan.planId,
          frozenGroup.groupId,
          frozenDocument.documentId,
          remoteOutcome,
          now,
        );
        reconcileDuplicateDocumentLocally(
          ctx.sqlite,
          plan.planId,
          frozenGroup.groupId,
          frozenDocument,
          now,
        );
      }

      const groupDocuments = getDuplicateDeletionCheckpointState(
        ctx.sqlite,
        plan.planId,
      ).documents.filter(({ groupId }) => groupId === frozenGroup.groupId);
      if (groupDocuments.every(({ status }) => status === 'reconciled')) {
        finalizeDuplicateGroupLocally(ctx.sqlite, plan.planId, frozenGroup, now);
      }
    }

    const result = buildResult();
    if (getJob(ctx.db, ctx.jobId)?.status === 'cancelled') {
      throw new CancellationError('Job was cancelled', result);
    }
    if (result.errors.length > 0) {
      throw new DuplicateDeletionRemoteError(
        result.errors.some(({ retryable }) => retryable),
        result,
      );
    }

    completeDuplicateDeletionPlan(ctx.sqlite, plan.planId, ctx.jobId, now);
    await onProgress(
      1,
      result.conflicts.length > 0
        ? `Batch operation finished: ${result.deletedGroups} deleted, ${result.conflicts.length} conflicted`
        : 'Batch operation complete',
    );
    if (getJob(ctx.db, ctx.jobId)?.status === 'cancelled') {
      throw new CancellationError('Job was cancelled', result);
    }
    return result;
  } catch (error) {
    if (error instanceof CancellationError) {
      throw new CancellationError(error.message, error.result ?? buildResult());
    }
    throw error;
  }
}

runWorkerTask(async (ctx, onProgress) => {
  const config = parseConfig(process.env as Record<string, string | undefined>);
  const client = new PaperlessClient(toPaperlessConfig(config));
  return executeReviewedDuplicateDeletion(ctx, onProgress, client);
});
