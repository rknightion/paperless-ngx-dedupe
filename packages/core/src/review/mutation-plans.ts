import type Database from 'better-sqlite3';
import { eq, inArray } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { z } from 'zod';

import type { AppDatabase } from '../db/client.js';
import type { ReviewedMutationPlan } from '../schema/types.js';
import { document } from '../schema/sqlite/documents.js';
import { duplicateGroup, duplicateMember } from '../schema/sqlite/duplicates.js';
import { reviewedMutationPlan } from '../schema/sqlite/review.js';
import { acquireOperation, releaseOperation } from '../scheduler/coordinator.js';
import { planNamedMetadataMerge, type NamedMergeDocument } from './metadata-merge.js';
import { type PaperlessCustomFieldInstance } from '../paperless/types.js';

import {
  claimMutationPlan,
  completeMutationPlan,
  hashToken,
  insertMutationPlan,
  MutationPlanError,
  parseMutationPlanPayload,
  REVIEWED_MUTATION_PLAN_TTL_MS,
  type ReviewedMutationOperation,
  sqliteFor,
} from './mutation-plan-lifecycle.js';

export {
  MutationPlanError,
  type MutationPlanFailure,
  REVIEWED_MUTATION_PLAN_TTL_MS,
  type ReviewedMutationOperation,
} from './mutation-plan-lifecycle.js';

export type FrozenDuplicateDocument = {
  documentId: string;
  paperlessId: number;
};

export type FrozenDuplicateGroup = {
  groupId: string;
  updatedAt: string;
  primaryDocumentId: string;
  primaryPaperlessId: number;
  nonPrimaryDocuments: FrozenDuplicateDocument[];
  merge?: ReturnType<typeof planNamedMetadataMerge>;
};

export type DuplicateDeletionPlanPayload = {
  groups: FrozenDuplicateGroup[];
  mergeMetadata?: true;
};

type MergePreviewOptions = {
  inboxTagNames: readonly string[];
  customFieldNames: ReadonlyMap<number, string>;
};

export type DuplicateDeletionPreviewDocument = FrozenDuplicateDocument & {
  title: string;
  correspondent: string | null;
  createdDate: string | null;
};

export type DuplicateDeletionPreviewGroup = Omit<FrozenDuplicateGroup, 'nonPrimaryDocuments'> & {
  primaryDocument: DuplicateDeletionPreviewDocument;
  nonPrimaryDocuments: DuplicateDeletionPreviewDocument[];
};

export type DuplicateDeletionPlanPreview = {
  token: string;
  expiresAt: string;
  groups: DuplicateDeletionPreviewGroup[];
};

export type DuplicateGroupRevalidation =
  { ok: true } | { ok: false; reason: 'missing' | 'changed' };

export type DuplicateDeletionPreviewFailure =
  | 'duplicate_group'
  | 'too_many_groups'
  | 'missing_group'
  | 'non_pending_group'
  | 'missing_primary'
  | 'multiple_primaries'
  | 'no_non_primary_documents';

export class DuplicateDeletionPreviewError extends Error {
  constructor(public readonly reason: DuplicateDeletionPreviewFailure) {
    super(`Duplicate deletion preview is invalid: ${reason.replaceAll('_', ' ')}`);
    this.name = 'DuplicateDeletionPreviewError';
  }
}

const frozenDocumentSchema = z.object({
  documentId: z.string().min(1),
  paperlessId: z.number().int().nonnegative(),
});

const frozenGroupSchema = z.object({
  groupId: z.string().min(1),
  updatedAt: z.string().min(1),
  primaryDocumentId: z.string().min(1),
  primaryPaperlessId: z.number().int().nonnegative(),
  nonPrimaryDocuments: z.array(frozenDocumentSchema).min(1),
  merge: z
    .object({
      addTags: z.array(z.string()),
      setCorrespondent: z.string().nullable(),
      setDocumentType: z.string().nullable(),
      addCustomFieldNames: z.array(z.string()),
    })
    .optional(),
});

const duplicateDeletionPayloadSchema = z.object({
  groups: z.array(frozenGroupSchema).min(1),
  mergeMetadata: z.literal(true).optional(),
});

const GROUP_QUERY_CHUNK_SIZE = 400;

export type ClaimedDuplicateDeletionPlan = DuplicateDeletionPlanPayload & {
  planId: string;
};

export type DuplicateGroupCheckpointStatus =
  'pending' | 'in_progress' | 'completed' | 'conflict' | 'failed';

export type DuplicateDocumentCheckpointStatus =
  'pending' | 'delete_started' | 'remote_deleted' | 'delete_failed' | 'reconciled';

export type DuplicateGroupCheckpoint = {
  groupId: string;
  ordinal: number;
  status: DuplicateGroupCheckpointStatus;
  conflictReason: 'missing' | 'changed' | null;
};

export type DuplicateDocumentCheckpoint = {
  groupId: string;
  documentId: string;
  paperlessId: number;
  ordinal: number;
  status: DuplicateDocumentCheckpointStatus;
  outcome: 'deleted' | 'already_missing' | null;
  retryable: boolean | null;
};

export type DuplicateDeletionCheckpointState = {
  groups: DuplicateGroupCheckpoint[];
  documents: DuplicateDocumentCheckpoint[];
};

export type DuplicateDeletionConflict = {
  groupId: string;
  reason: 'missing' | 'changed';
};

export type DuplicateDeletionError = {
  groupId: string;
  code: 'paperless_delete_failed';
  retryable: boolean;
};

export type DuplicateDeletionCheckpointSummary = {
  planId: string;
  deletedDocuments: number;
  alreadyMissingDocuments: number;
  deletedGroups: number;
  conflicts: DuplicateDeletionConflict[];
  errors: DuplicateDeletionError[];
};

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

function freezeDuplicateGroups(
  db: Pick<AppDatabase, 'select'>,
  requestedGroupIds: readonly string[],
  mergeOptions?: MergePreviewOptions,
): FrozenDuplicateGroup[] {
  if (new Set(requestedGroupIds).size !== requestedGroupIds.length) {
    throw new DuplicateDeletionPreviewError('duplicate_group');
  }

  const groups = new Map<
    string,
    {
      updatedAt: string;
      status: string;
      members: Array<
        FrozenDuplicateDocument & { isPrimary: boolean | null; metadata?: NamedMergeDocument }
      >;
    }
  >();

  for (const groupIds of chunks(requestedGroupIds, GROUP_QUERY_CHUNK_SIZE)) {
    const groupRows = db
      .select({
        id: duplicateGroup.id,
        updatedAt: duplicateGroup.updatedAt,
        status: duplicateGroup.status,
      })
      .from(duplicateGroup)
      .where(inArray(duplicateGroup.id, groupIds))
      .all();
    for (const group of groupRows) {
      groups.set(group.id, { updatedAt: group.updatedAt, status: group.status, members: [] });
    }

    const memberRows = db
      .select({
        groupId: duplicateMember.groupId,
        documentId: duplicateMember.documentId,
        isPrimary: duplicateMember.isPrimary,
        paperlessId: document.paperlessId,
        tagsJson: document.tagsJson,
        correspondent: document.correspondent,
        documentType: document.documentType,
        customFieldsJson: document.customFieldsJson,
      })
      .from(duplicateMember)
      .innerJoin(document, eq(duplicateMember.documentId, document.id))
      .where(inArray(duplicateMember.groupId, groupIds))
      .all();
    for (const member of memberRows) {
      groups.get(member.groupId)?.members.push({
        documentId: member.documentId,
        paperlessId: member.paperlessId,
        isPrimary: member.isPrimary,
        ...(mergeOptions
          ? {
              metadata: {
                tags: JSON.parse(member.tagsJson ?? '[]') as string[],
                correspondent: member.correspondent,
                documentType: member.documentType,
                customFields: (
                  JSON.parse(member.customFieldsJson ?? '[]') as PaperlessCustomFieldInstance[]
                ).flatMap(({ field, value }) => {
                  const name = mergeOptions.customFieldNames.get(field);
                  return name === undefined ? [] : [{ field: name, value }];
                }),
              },
            }
          : {}),
      });
    }
  }

  return requestedGroupIds.map((groupId) => {
    const group = groups.get(groupId);
    if (!group) throw new DuplicateDeletionPreviewError('missing_group');
    if (group.status !== 'pending') {
      throw new DuplicateDeletionPreviewError('non_pending_group');
    }

    const primaryMembers = group.members.filter((member) => member.isPrimary === true);
    if (primaryMembers.length === 0) {
      throw new DuplicateDeletionPreviewError('missing_primary');
    }
    if (primaryMembers.length > 1) {
      throw new DuplicateDeletionPreviewError('multiple_primaries');
    }

    const nonPrimaryMembers = group.members
      .filter((member) => member.isPrimary !== true)
      .sort(
        (left, right) =>
          left.paperlessId - right.paperlessId || left.documentId.localeCompare(right.documentId),
      );
    const nonPrimaryDocuments = nonPrimaryMembers.map(({ documentId, paperlessId }) => ({
      documentId,
      paperlessId,
    }));
    if (nonPrimaryDocuments.length === 0) {
      throw new DuplicateDeletionPreviewError('no_non_primary_documents');
    }

    const primary = primaryMembers[0];
    return {
      groupId,
      updatedAt: group.updatedAt,
      primaryDocumentId: primary.documentId,
      primaryPaperlessId: primary.paperlessId,
      nonPrimaryDocuments,
      ...(mergeOptions
        ? {
            merge: planNamedMetadataMerge(
              primary.metadata!,
              nonPrimaryMembers.map((member) => member.metadata!),
              mergeOptions,
            ),
          }
        : {}),
    };
  });
}

function hydratePreviewGroups(
  db: Pick<AppDatabase, 'select'>,
  frozenGroups: readonly FrozenDuplicateGroup[],
): DuplicateDeletionPreviewGroup[] {
  const uniqueDocIds = new Set<string>();
  for (const group of frozenGroups) {
    uniqueDocIds.add(group.primaryDocumentId);
    for (const doc of group.nonPrimaryDocuments) {
      uniqueDocIds.add(doc.documentId);
    }
  }

  const metadataById = new Map<
    string,
    { title: string; correspondent: string | null; createdDate: string | null }
  >();
  for (const docIds of chunks([...uniqueDocIds], GROUP_QUERY_CHUNK_SIZE)) {
    const rows = db
      .select({
        id: document.id,
        title: document.title,
        correspondent: document.correspondent,
        createdDate: document.createdDate,
      })
      .from(document)
      .where(inArray(document.id, docIds))
      .all();
    for (const row of rows) {
      metadataById.set(row.id, {
        title: row.title,
        correspondent: row.correspondent,
        createdDate: row.createdDate,
      });
    }
  }

  const toPreviewDocument = (doc: FrozenDuplicateDocument): DuplicateDeletionPreviewDocument => {
    const metadata = metadataById.get(doc.documentId);
    return {
      documentId: doc.documentId,
      paperlessId: doc.paperlessId,
      title: metadata?.title ?? '',
      correspondent: metadata?.correspondent ?? null,
      createdDate: metadata?.createdDate ?? null,
    };
  };

  return frozenGroups.map((group) => ({
    ...group,
    primaryDocument: toPreviewDocument({
      documentId: group.primaryDocumentId,
      paperlessId: group.primaryPaperlessId,
    }),
    nonPrimaryDocuments: group.nonPrimaryDocuments.map(toPreviewDocument),
  }));
}

/**
 * Freeze a deletion selection, optionally extending an unclaimed preview without changing it.
 * The combined token retains the earlier expiry and is claimed by one deletion job.
 */
export function createDuplicateDeletionPlan(
  db: AppDatabase,
  groupIds: readonly string[],
  options: {
    now?: Date;
    ttlMs?: number;
    tokenFactory?: () => string;
    planToken?: string;
  } & ({ mergeMetadata?: false } | ({ mergeMetadata: true } & MergePreviewOptions)) = {},
): DuplicateDeletionPlanPreview {
  if (groupIds.length === 0) throw new DuplicateDeletionPreviewError('missing_group');

  const now = options.now ?? new Date();
  const ttlMs = options.ttlMs ?? REVIEWED_MUTATION_PLAN_TTL_MS;
  const token = (options.tokenFactory ?? (() => nanoid(48)))();
  return db.transaction(
    (tx) => {
      let expiresAt = new Date(now.getTime() + ttlMs).toISOString();
      let previousGroups: FrozenDuplicateGroup[] = [];
      if (options.planToken) {
        const previous = getReviewedMutationPlan(tx, options.planToken, 'duplicate_delete', now);
        const payload = parseMutationPlanPayload(
          previous.payloadJson,
          duplicateDeletionPayloadSchema,
        );
        if (Boolean(payload.mergeMetadata) !== Boolean(options.mergeMetadata)) {
          throw new MutationPlanError('invalid_payload');
        }
        previousGroups = payload.groups;
        if (previous.expiresAt < expiresAt) expiresAt = previous.expiresAt;
      }
      if (previousGroups.length + groupIds.length > 50_000) {
        throw new DuplicateDeletionPreviewError('too_many_groups');
      }
      const previousIds = new Set(previousGroups.map((group) => group.groupId));
      if (groupIds.some((id) => previousIds.has(id))) {
        throw new DuplicateDeletionPreviewError('duplicate_group');
      }
      const groups = [
        ...previousGroups,
        ...freezeDuplicateGroups(tx, groupIds, options.mergeMetadata ? options : undefined),
      ];
      const payload: DuplicateDeletionPlanPayload = {
        groups,
        ...(options.mergeMetadata ? { mergeMetadata: true } : {}),
      };

      insertMutationPlan(tx, token, 'duplicate_delete', expiresAt, payload);

      return { token, expiresAt, groups: hydratePreviewGroups(tx, groups) };
    },
    { behavior: 'immediate' },
  );
}

export function revalidateFrozenDuplicateGroup(
  db: AppDatabase,
  frozen: FrozenDuplicateGroup,
  hooks: {
    afterGroupRead?: () => void;
    reconciledDocumentIds?: ReadonlySet<string>;
  } = {},
): DuplicateGroupRevalidation {
  return db.transaction(
    (tx) => {
      const group = tx
        .select({
          updatedAt: duplicateGroup.updatedAt,
          status: duplicateGroup.status,
        })
        .from(duplicateGroup)
        .where(eq(duplicateGroup.id, frozen.groupId))
        .get();
      if (!group) return { ok: false, reason: 'missing' };

      hooks.afterGroupRead?.();

      const members = tx
        .select({
          documentId: duplicateMember.documentId,
          isPrimary: duplicateMember.isPrimary,
          paperlessId: document.paperlessId,
        })
        .from(duplicateMember)
        .innerJoin(document, eq(duplicateMember.documentId, document.id))
        .where(eq(duplicateMember.groupId, frozen.groupId))
        .all();
      const primaryMembers = members.filter((member) => member.isPrimary === true);
      if (primaryMembers.length !== 1) return { ok: false, reason: 'changed' };

      const primary = primaryMembers[0];
      const nonPrimaryDocuments = members
        .filter((member) => member.isPrimary !== true)
        .map(({ documentId, paperlessId }) => ({ documentId, paperlessId }))
        .sort(
          (left, right) =>
            left.paperlessId - right.paperlessId || left.documentId.localeCompare(right.documentId),
        );

      const changed =
        group.status !== 'pending' ||
        group.updatedAt !== frozen.updatedAt ||
        primary.documentId !== frozen.primaryDocumentId ||
        primary.paperlessId !== frozen.primaryPaperlessId ||
        JSON.stringify(nonPrimaryDocuments) !==
          JSON.stringify(
            frozen.nonPrimaryDocuments
              .filter(({ documentId }) => !hooks.reconciledDocumentIds?.has(documentId))
              .map(({ documentId, paperlessId }) => ({ documentId, paperlessId })),
          );
      return changed ? { ok: false, reason: 'changed' } : { ok: true };
    },
    { behavior: 'immediate' },
  );
}

export function getReviewedMutationPlan(
  db: Pick<AppDatabase, 'select'>,
  token: string,
  operation: ReviewedMutationOperation,
  now: Date = new Date(),
): ReviewedMutationPlan {
  const plan = db
    .select()
    .from(reviewedMutationPlan)
    .where(eq(reviewedMutationPlan.tokenHash, hashToken(token)))
    .get();
  if (!plan) throw new MutationPlanError('not_found');
  if (plan.operation !== operation) throw new MutationPlanError('operation_mismatch');
  if (plan.consumedAt !== null) throw new MutationPlanError('consumed');
  if (plan.claimedByJobId !== null) throw new MutationPlanError('claimed');
  if (plan.expiresAt <= now.toISOString()) throw new MutationPlanError('expired');
  return plan;
}

function initializeDuplicateDeletionCheckpoints(
  sqlite: Database.Database,
  planId: string,
  payload: DuplicateDeletionPlanPayload,
  nowIso: string,
): void {
  const insertGroup = sqlite.prepare(
    `INSERT OR IGNORE INTO reviewed_mutation_group_checkpoint (
       plan_id, group_id, ordinal, status, conflict_reason, started_at, completed_at
     ) VALUES (?, ?, ?, 'pending', NULL, NULL, NULL)`,
  );
  const insertDocument = sqlite.prepare(
    `INSERT OR IGNORE INTO reviewed_mutation_document_checkpoint (
       plan_id, group_id, document_id, paperless_id, ordinal, status, outcome,
       attempt_count, retryable, started_at, remote_deleted_at, reconciled_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, 0, NULL, NULL, NULL, NULL, ?)`,
  );
  for (let groupOrdinal = 0; groupOrdinal < payload.groups.length; groupOrdinal++) {
    const group = payload.groups[groupOrdinal];
    insertGroup.run(planId, group.groupId, groupOrdinal);
    for (
      let documentOrdinal = 0;
      documentOrdinal < group.nonPrimaryDocuments.length;
      documentOrdinal++
    ) {
      const frozenDocument = group.nonPrimaryDocuments[documentOrdinal];
      insertDocument.run(
        planId,
        group.groupId,
        frozenDocument.documentId,
        frozenDocument.paperlessId,
        documentOrdinal,
        nowIso,
      );
    }
  }
}

/**
 * Atomically validates expiry/operation and binds the opaque plan to a durable
 * job identity. The same job can replay this claim; a different job cannot.
 */
export function claimDuplicateDeletionPlan(
  db: AppDatabase,
  token: string,
  jobId: string,
  now: Date = new Date(),
): ClaimedDuplicateDeletionPlan {
  const { planId, payload } = claimMutationPlan(
    db,
    token,
    'duplicate_delete',
    jobId,
    now,
    duplicateDeletionPayloadSchema,
    initializeDuplicateDeletionCheckpoints,
  );
  return { planId, ...payload };
}

export function getDuplicateDeletionCheckpointState(
  sqlite: Database.Database,
  planId: string,
): DuplicateDeletionCheckpointState {
  const groups = sqlite
    .prepare(
      `SELECT group_id AS groupId, ordinal, status, conflict_reason AS conflictReason
       FROM reviewed_mutation_group_checkpoint
       WHERE plan_id = ?
       ORDER BY ordinal`,
    )
    .all(planId) as DuplicateGroupCheckpoint[];
  const documents = sqlite
    .prepare(
      `SELECT group_id AS groupId, document_id AS documentId, paperless_id AS paperlessId,
              ordinal, status, outcome, retryable
       FROM reviewed_mutation_document_checkpoint
       WHERE plan_id = ?
       ORDER BY group_id, ordinal`,
    )
    .all(planId)
    .map((row) => {
      const typed = row as Omit<DuplicateDocumentCheckpoint, 'retryable'> & {
        retryable: number | null;
      };
      return {
        ...typed,
        retryable: typed.retryable === null ? null : Boolean(typed.retryable),
      };
    });
  return { groups, documents };
}

export function summarizeDuplicateDeletionCheckpoints(
  sqlite: Database.Database,
  planId: string,
): DuplicateDeletionCheckpointSummary {
  const state = getDuplicateDeletionCheckpointState(sqlite, planId);
  const failedGroups = new Map<string, boolean>();
  for (const checkpoint of state.documents) {
    if (checkpoint.status === 'delete_failed') {
      failedGroups.set(
        checkpoint.groupId,
        (failedGroups.get(checkpoint.groupId) ?? false) || checkpoint.retryable === true,
      );
    }
  }
  return {
    planId,
    deletedDocuments: state.documents.filter(({ status }) => status === 'reconciled').length,
    alreadyMissingDocuments: state.documents.filter(
      ({ status, outcome }) => status === 'reconciled' && outcome === 'already_missing',
    ).length,
    deletedGroups: state.groups.filter(({ status }) => status === 'completed').length,
    conflicts: state.groups
      .filter(
        (
          checkpoint,
        ): checkpoint is typeof checkpoint & {
          conflictReason: 'missing' | 'changed';
        } => checkpoint.status === 'conflict' && checkpoint.conflictReason !== null,
      )
      .map(({ groupId, conflictReason }) => ({ groupId, reason: conflictReason })),
    errors: [...failedGroups].map(([groupId, retryable]) => ({
      groupId,
      code: 'paperless_delete_failed',
      retryable,
    })),
  };
}

export function markDuplicateGroupStarted(
  sqlite: Database.Database,
  planId: string,
  groupId: string,
  now: Date,
): void {
  sqlite
    .prepare(
      `UPDATE reviewed_mutation_group_checkpoint
       SET status = CASE WHEN status IN ('pending', 'failed') THEN 'in_progress' ELSE status END,
           started_at = COALESCE(started_at, ?)
       WHERE plan_id = ? AND group_id = ? AND status NOT IN ('completed', 'conflict')`,
    )
    .run(now.toISOString(), planId, groupId);
}

export function markDuplicateGroupConflict(
  sqlite: Database.Database,
  planId: string,
  groupId: string,
  reason: 'missing' | 'changed',
  now: Date,
): void {
  sqlite
    .prepare(
      `UPDATE reviewed_mutation_group_checkpoint
       SET status = 'conflict', conflict_reason = ?, completed_at = ?
       WHERE plan_id = ? AND group_id = ? AND status NOT IN ('completed', 'conflict')`,
    )
    .run(reason, now.toISOString(), planId, groupId);
}

/** Record a pre-deletion failure without changing any document deletion checkpoint. */
export function markDuplicateGroupFailed(
  sqlite: Database.Database,
  planId: string,
  groupId: string,
): void {
  sqlite
    .prepare(
      `UPDATE reviewed_mutation_group_checkpoint SET status = 'failed'
    WHERE plan_id = ? AND group_id = ? AND status = 'in_progress'`,
    )
    .run(planId, groupId);
}

export function markDuplicateDocumentDeleteStarted(
  sqlite: Database.Database,
  planId: string,
  groupId: string,
  documentId: string,
  now: Date,
): boolean {
  const updated = sqlite
    .prepare(
      `UPDATE reviewed_mutation_document_checkpoint
       SET status = 'delete_started',
           attempt_count = attempt_count + 1,
           retryable = NULL,
           started_at = COALESCE(started_at, ?),
           updated_at = ?
       WHERE plan_id = ? AND group_id = ? AND document_id = ?
         AND status IN ('pending', 'delete_started', 'delete_failed')`,
    )
    .run(now.toISOString(), now.toISOString(), planId, groupId, documentId);
  return updated.changes === 1;
}

export function markDuplicateDocumentRemoteDeleted(
  sqlite: Database.Database,
  planId: string,
  groupId: string,
  documentId: string,
  outcome: 'deleted' | 'already_missing',
  now: Date,
): void {
  sqlite
    .prepare(
      `UPDATE reviewed_mutation_document_checkpoint
       SET status = 'remote_deleted', outcome = ?, retryable = NULL,
           remote_deleted_at = ?, updated_at = ?
       WHERE plan_id = ? AND group_id = ? AND document_id = ?
         AND status = 'delete_started'`,
    )
    .run(outcome, now.toISOString(), now.toISOString(), planId, groupId, documentId);
}

export function markDuplicateDocumentFailed(
  sqlite: Database.Database,
  planId: string,
  groupId: string,
  documentId: string,
  retryable: boolean,
  now: Date,
): void {
  sqlite
    .prepare(
      `UPDATE reviewed_mutation_document_checkpoint
       SET status = 'delete_failed', retryable = ?, updated_at = ?
       WHERE plan_id = ? AND group_id = ? AND document_id = ?
         AND status = 'delete_started'`,
    )
    .run(retryable ? 1 : 0, now.toISOString(), planId, groupId, documentId);
  sqlite
    .prepare(
      `UPDATE reviewed_mutation_group_checkpoint
       SET status = 'failed'
       WHERE plan_id = ? AND group_id = ? AND status = 'in_progress'`,
    )
    .run(planId, groupId);
}

function removeDocumentLocallyInTransaction(
  sqlite: Database.Database,
  documentId: string,
  currentGroupId: string,
  nowIso: string,
): void {
  const memberships = sqlite
    .prepare(
      `SELECT group_id AS groupId, is_primary AS isPrimary
       FROM duplicate_member
       WHERE document_id = ? AND group_id <> ?`,
    )
    .all(documentId, currentGroupId) as { groupId: string; isPrimary: number | null }[];
  sqlite.prepare('DELETE FROM duplicate_member WHERE document_id = ?').run(documentId);
  for (const membership of memberships) {
    const { remaining } = sqlite
      .prepare(`SELECT COUNT(*) AS remaining FROM duplicate_member WHERE group_id = ?`)
      .get(membership.groupId) as { remaining: number };
    if (remaining < 2) {
      sqlite
        .prepare(
          `UPDATE duplicate_group
           SET status = 'false_positive', updated_at = ?
           WHERE id = ? AND status <> 'deleted'`,
        )
        .run(nowIso, membership.groupId);
    } else if (membership.isPrimary) {
      const next = sqlite
        .prepare('SELECT id FROM duplicate_member WHERE group_id = ? ORDER BY id LIMIT 1')
        .get(membership.groupId) as { id: string } | undefined;
      if (next) {
        sqlite.prepare('UPDATE duplicate_member SET is_primary = 1 WHERE id = ?').run(next.id);
      }
      sqlite
        .prepare('UPDATE duplicate_group SET updated_at = ? WHERE id = ?')
        .run(nowIso, membership.groupId);
    } else {
      sqlite
        .prepare('UPDATE duplicate_group SET updated_at = ? WHERE id = ?')
        .run(nowIso, membership.groupId);
    }
  }
  sqlite.prepare('DELETE FROM document_signature WHERE document_id = ?').run(documentId);
  sqlite.prepare('DELETE FROM document_content WHERE document_id = ?').run(documentId);
  sqlite.prepare('DELETE FROM ai_processing_result WHERE document_id = ?').run(documentId);
  sqlite.prepare('DELETE FROM document WHERE id = ?').run(documentId);
}

/**
 * Reconciles one confirmed remote deletion with local state and its usage
 * audit atomically. The current reviewed group remains pending until every
 * frozen non-primary document has reached this checkpoint.
 */
export function reconcileDuplicateDocumentLocally(
  sqlite: Database.Database,
  planId: string,
  groupId: string,
  frozenDocument: FrozenDuplicateDocument,
  now: Date,
): boolean {
  const nowIso = now.toISOString();
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const checkpoint = sqlite
      .prepare(
        `SELECT status FROM reviewed_mutation_document_checkpoint
         WHERE plan_id = ? AND group_id = ? AND document_id = ?`,
      )
      .get(planId, groupId, frozenDocument.documentId) as
      { status: DuplicateDocumentCheckpointStatus } | undefined;
    if (checkpoint?.status === 'reconciled') {
      sqlite.exec('COMMIT');
      return false;
    }
    if (checkpoint?.status !== 'remote_deleted') {
      sqlite.exec('ROLLBACK');
      return false;
    }

    removeDocumentLocallyInTransaction(sqlite, frozenDocument.documentId, groupId, nowIso);
    const reconciled = sqlite
      .prepare(
        `UPDATE reviewed_mutation_document_checkpoint
         SET status = 'reconciled', reconciled_at = ?, updated_at = ?
         WHERE plan_id = ? AND group_id = ? AND document_id = ?
           AND status = 'remote_deleted'`,
      )
      .run(nowIso, nowIso, planId, groupId, frozenDocument.documentId);
    if (reconciled.changes !== 1) throw new MutationPlanError('invalid_payload');
    sqlite
      .prepare(
        `INSERT INTO sync_state (id, cumulative_documents_deleted)
         VALUES ('singleton', 1)
         ON CONFLICT(id) DO UPDATE SET
           cumulative_documents_deleted =
             COALESCE(cumulative_documents_deleted, 0) + 1`,
      )
      .run();
    sqlite.exec('COMMIT');
    return true;
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Archives the reviewed group and advances its audit/checkpoint in one
 * transaction after every document checkpoint is locally reconciled.
 */
export function finalizeDuplicateGroupLocally(
  sqlite: Database.Database,
  planId: string,
  frozen: FrozenDuplicateGroup,
  now: Date,
): boolean {
  const nowIso = now.toISOString();
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const checkpoint = sqlite
      .prepare(
        `SELECT status FROM reviewed_mutation_group_checkpoint
         WHERE plan_id = ? AND group_id = ?`,
      )
      .get(planId, frozen.groupId) as { status: DuplicateGroupCheckpointStatus } | undefined;
    if (checkpoint?.status === 'completed') {
      sqlite.exec('COMMIT');
      return false;
    }
    if (!checkpoint || checkpoint.status === 'conflict') {
      sqlite.exec('ROLLBACK');
      return false;
    }
    const notDeleted = sqlite
      .prepare(
        `SELECT 1 FROM reviewed_mutation_document_checkpoint
         WHERE plan_id = ? AND group_id = ? AND status <> 'reconciled'
         LIMIT 1`,
      )
      .get(planId, frozen.groupId);
    if (notDeleted) {
      sqlite.exec('ROLLBACK');
      return false;
    }

    const primary = sqlite
      .prepare(
        `SELECT d.title
         FROM duplicate_member dm
         JOIN document d ON d.id = dm.document_id
         WHERE dm.group_id = ? AND dm.is_primary = 1`,
      )
      .get(frozen.groupId) as { title: string } | undefined;
    const archived = sqlite
      .prepare(
        `UPDATE duplicate_group
         SET status = 'deleted', archived_member_count = ?,
             archived_primary_title = ?, deleted_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(
        frozen.nonPrimaryDocuments.length + 1,
        primary?.title ?? null,
        nowIso,
        nowIso,
        frozen.groupId,
      );
    if (archived.changes !== 1) throw new MutationPlanError('invalid_payload');
    sqlite.prepare('DELETE FROM duplicate_member WHERE group_id = ?').run(frozen.groupId);

    sqlite
      .prepare(
        `INSERT INTO sync_state (id, cumulative_groups_actioned)
         VALUES ('singleton', 1)
         ON CONFLICT(id) DO UPDATE SET
           cumulative_groups_actioned =
             COALESCE(cumulative_groups_actioned, 0) + 1`,
      )
      .run();
    sqlite
      .prepare(
        `UPDATE reviewed_mutation_group_checkpoint
         SET status = 'completed', completed_at = ?
         WHERE plan_id = ? AND group_id = ?`,
      )
      .run(nowIso, planId, frozen.groupId);
    sqlite.exec('COMMIT');
    return true;
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }
}

export function completeDuplicateDeletionPlan(
  sqlite: Database.Database,
  planId: string,
  jobId: string,
  now: Date,
): boolean {
  return completeMutationPlan(sqlite, planId, jobId, 'duplicate_delete', now);
}

export function withDuplicateMutationLease<T>(
  db: AppDatabase,
  mutation: () => T,
  ownerId: string = `duplicate-mutation-${nanoid()}`,
): T {
  const sqlite = sqliteFor(db);
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    acquireOperation(sqlite, 'duplicate_delete', ownerId);
    sqlite.exec('COMMIT');
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }
  try {
    return mutation();
  } finally {
    releaseOperation(sqlite, ownerId);
  }
}

export async function withDuplicateMutationLeaseAsync<T>(
  db: AppDatabase,
  mutation: () => Promise<T>,
  ownerId: string = `duplicate-mutation-${nanoid()}`,
): Promise<T> {
  const sqlite = sqliteFor(db);
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    acquireOperation(sqlite, 'duplicate_delete', ownerId);
    sqlite.exec('COMMIT');
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }
  try {
    return await mutation();
  } finally {
    releaseOperation(sqlite, ownerId);
  }
}
