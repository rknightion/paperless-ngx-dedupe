import { sql } from 'drizzle-orm';
import { type AppDatabase } from '../db/client.js';
import { dismissDeadLetterJob } from '../jobs/manager.js';
import { type PaperlessClient } from '../paperless/client.js';
import { PaperlessApiError } from '../paperless/errors.js';
import { assertOperationLeaseOwnership, OperationConflictError } from '../scheduler/coordinator.js';
import { syncDocumentsById } from '../sync/sync-documents.js';
import { type SyncProgressCallback } from '../sync/types.js';

export interface CompletedDeletionRun {
  planId: string;
  completedAt: string;
  documentsDeleted: number;
  groups: string[];
}

export class DeletionRunNotFoundError extends Error {
  constructor() {
    super('Completed deletion run not found');
    this.name = 'DeletionRunNotFoundError';
  }
}

/**
 * Require a restorable deletion plan (completed, or failed/cancelled with deleted checkpoints)
 * with no pending, running, paused or unwinding job still holding it.
 */
export function assertCompletedDeletionRun(db: AppDatabase, planId: string): void {
  const row = db.get<{
    completedAt: string | null;
    hasDeletedDocuments: number;
    hasActiveJob: number;
  }>(sql`
    SELECT
      p.completed_at AS completedAt,
      EXISTS (
        SELECT 1 FROM reviewed_mutation_document_checkpoint d
        WHERE d.plan_id = p.id AND d.outcome = 'deleted'
      ) AS hasDeletedDocuments,
      CASE
        WHEN p.claimed_by_job_id IS NOT NULL AND (
          EXISTS (
            SELECT 1 FROM job j
            WHERE j.id = p.claimed_by_job_id AND j.status IN ('pending', 'running', 'paused')
          )
          OR EXISTS (
            SELECT 1 FROM operation_lease l
            WHERE l.owner_id = p.claimed_by_job_id
          )
        ) THEN 1
        ELSE 0
      END AS hasActiveJob
    FROM reviewed_mutation_plan p
    WHERE p.id = ${planId} AND p.operation = 'duplicate_delete'
  `);
  if (!row) {
    throw new DeletionRunNotFoundError();
  }
  if (row.hasActiveJob) {
    throw new OperationConflictError('duplicate_delete');
  }
  if (row.completedAt === null && !row.hasDeletedDocuments) {
    throw new DeletionRunNotFoundError();
  }
}

/**
 * List restorable deletion runs (completed, or failed/cancelled with deleted checkpoints)
 * once no job for the plan is pending, running, paused or unwinding.
 * `groups` contains only checkpoint group IDs that had deleted documents, in review order.
 */
export function listCompletedDeletionRuns(
  db: AppDatabase,
  limit = 20,
  groupIds?: readonly string[],
): CompletedDeletionRun[] {
  if (groupIds?.length === 0) return [];
  const visibleGroups = groupIds
    ? sql`EXISTS (SELECT 1 FROM reviewed_mutation_group_checkpoint visible
        WHERE visible.plan_id = p.id
          AND visible.group_id IN (${sql.join(
            groupIds.map((id) => sql`${id}`),
            sql`, `,
          )})
          AND EXISTS (
            SELECT 1 FROM reviewed_mutation_document_checkpoint deleted_doc
            WHERE deleted_doc.plan_id = visible.plan_id
              AND deleted_doc.group_id = visible.group_id
              AND deleted_doc.outcome = 'deleted'
          ))`
    : sql`1`;
  const rows = db.all<{
    planId: string;
    completedAt: string;
    documentsDeleted: number;
    groupsJson: string;
  }>(sql`
    SELECT p.id AS planId,
      COALESCE(
        p.completed_at,
        j.completed_at,
        (SELECT MAX(d.updated_at) FROM reviewed_mutation_document_checkpoint d
         WHERE d.plan_id = p.id AND d.outcome = 'deleted'),
        p.claimed_at
      ) AS completedAt,
      (SELECT COUNT(DISTINCT d.paperless_id) FROM reviewed_mutation_document_checkpoint d
       WHERE d.plan_id = p.id AND d.outcome = 'deleted') AS documentsDeleted,
      (SELECT json_group_array(group_id) FROM (
        SELECT g.group_id FROM reviewed_mutation_group_checkpoint g
        WHERE g.plan_id = p.id
          AND EXISTS (
            SELECT 1 FROM reviewed_mutation_document_checkpoint d
            WHERE d.plan_id = g.plan_id AND d.group_id = g.group_id AND d.outcome = 'deleted'
          )
        ORDER BY g.ordinal
      )) AS groupsJson
    FROM reviewed_mutation_plan p
    LEFT JOIN job j ON j.id = p.claimed_by_job_id
    WHERE p.operation = 'duplicate_delete'
      AND EXISTS (
        SELECT 1 FROM reviewed_mutation_document_checkpoint d
        WHERE d.plan_id = p.id AND d.outcome = 'deleted'
      )
      AND (
        p.claimed_by_job_id IS NULL
        OR (
          (j.status IS NULL OR j.status NOT IN ('pending', 'running', 'paused'))
          AND NOT EXISTS (
            SELECT 1 FROM operation_lease l WHERE l.owner_id = p.claimed_by_job_id
          )
        )
      )
      AND ${visibleGroups}
    ORDER BY completedAt DESC, p.id DESC LIMIT ${limit}
  `);
  return rows.map(({ groupsJson, ...row }) => ({ ...row, groups: JSON.parse(groupsJson) }));
}

/** Restore a deletion run under its worker's existing duplicate mutation lease. */
export async function restoreDeletionRun(
  { db, client }: { db: AppDatabase; client: PaperlessClient },
  planId: string,
  options: { leaseOwnerId: string; onProgress?: SyncProgressCallback },
): Promise<{ restored: number; alreadyRestored: number; notRestorable: number }> {
  assertOperationLeaseOwnership(db.$client, 'duplicate_delete', options.leaseOwnerId);
  assertCompletedDeletionRun(db, planId);
  const planRow = db.get<{ claimedByJobId: string | null }>(
    sql`SELECT claimed_by_job_id AS claimedByJobId FROM reviewed_mutation_plan WHERE id = ${planId}`,
  );
  const ids = db
    .all<{ id: number }>(
      sql`
    SELECT DISTINCT paperless_id AS id FROM reviewed_mutation_document_checkpoint
    WHERE plan_id = ${planId} AND outcome = 'deleted' ORDER BY paperless_id
  `,
    )
    .map((row) => row.id);
  if (ids.length === 0) return { restored: 0, alreadyRestored: 0, notRestorable: 0 };
  if (planRow?.claimedByJobId) {
    dismissDeadLetterJob(db, planRow.claimedByJobId);
  }

  async function inTrash(selected: readonly number[], progress: number): Promise<number[]> {
    const wanted = new Set(selected);
    const available = new Set<number>();
    for await (const page of client.getTrashDocumentIds()) {
      await options.onProgress?.(progress, 'Checking recycle bin');
      for (const id of page) if (wanted.has(id)) available.add(id);
    }
    return selected.filter((id) => available.has(id));
  }

  await options.onProgress?.(0, 'Checking recycle bin');
  const available = await inTrash(ids, 0);
  const restored = new Set<number>();
  for (let offset = 0; offset < available.length; offset += 100) {
    let pending = available.slice(offset, offset + 100);
    const progress = (offset / available.length) * 0.5;
    while (pending.length > 0) {
      await options.onProgress?.(progress, 'Restoring selected documents');
      try {
        const confirmed = new Set(await client.restoreFromTrash(pending));
        if (confirmed.size !== pending.length || pending.some((id) => !confirmed.has(id))) {
          throw new Error('Unexpected recycle-bin restore response');
        }
        for (const id of pending) restored.add(id);
        break;
      } catch (error) {
        if (!(error instanceof PaperlessApiError) || error.statusCode !== 400) throw error;
        const remaining = await inTrash(pending, progress);
        // Retry only when the bin changed; every retry strictly reduces the selection.
        if (remaining.length === pending.length) throw error;
        pending = remaining;
      }
    }
  }

  // Refresh all selected IDs so retrying after a restore acknowledgement was lost
  // also repairs local state for documents that are already out of the bin.
  const refreshed = await syncDocumentsById({ db, client }, ids, {
    onProgress: async (progress, message) => options.onProgress?.(0.5 + progress * 0.5, message),
  });
  const notFound = new Set(refreshed.notFound);
  for (const id of notFound) restored.delete(id);
  const alreadyRestored = ids.filter((id) => !restored.has(id) && !notFound.has(id)).length;
  return {
    restored: restored.size,
    alreadyRestored,
    notRestorable: notFound.size,
  };
}
