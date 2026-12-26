import { createHash } from 'node:crypto';
import { type Database } from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { type ZodType } from 'zod';
import { normalizePaperlessDate } from '../ai/normalize.js';
import { type AiFieldSelection } from '../ai/types.js';
import { type AppDatabase } from '../db/client.js';
import { type PaperlessClient } from '../paperless/client.js';
import { PaperlessApiError, PaperlessConnectionError } from '../paperless/errors.js';
import { type PaperlessDocument } from '../paperless/types.js';
import { document } from '../schema/sqlite/documents.js';
import { reviewedMutationPlan } from '../schema/sqlite/review.js';

export const REVIEWED_MUTATION_PLAN_TTL_MS = 15 * 60 * 1000;

export type ReviewedMutationOperation = 'ai_apply' | 'ai_revert' | 'duplicate_delete';

export type MutationPlanFailure =
  'not_found' | 'expired' | 'claimed' | 'consumed' | 'operation_mismatch' | 'invalid_payload';

export class MutationPlanError extends Error {
  constructor(public readonly reason: MutationPlanFailure) {
    super(`Reviewed mutation plan is ${reason.replaceAll('_', ' ')}`);
    this.name = 'MutationPlanError';
  }
}

export function isTransientPaperlessFailure(error: unknown): boolean {
  return (
    (error instanceof PaperlessApiError && error.isRetryable) ||
    error instanceof PaperlessConnectionError ||
    (error instanceof Error &&
      /network|timeout|timed out|econn|enotfound|socket|fetch failed/i.test(error.message))
  );
}

export function sqliteFor(db: AppDatabase): Database {
  const sqlite = (db as unknown as { $client?: Database }).$client;
  if (!sqlite) throw new Error('AppDatabase does not expose its SQLite client');
  return sqlite;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function stableHash(value: unknown): string {
  return hashToken(JSON.stringify(value));
}

export function parseMutationPlanPayload<Payload>(
  payloadJson: string,
  schema: ZodType<Payload>,
): Payload {
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    throw new MutationPlanError('invalid_payload');
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new MutationPlanError('invalid_payload');
  return parsed.data;
}

export function insertMutationPlan(
  db: Pick<AppDatabase, 'insert'>,
  token: string,
  operation: ReviewedMutationOperation,
  expiresAt: string,
  payload: object,
): void {
  db.insert(reviewedMutationPlan)
    .values({
      id: nanoid(),
      tokenHash: hashToken(token),
      operation,
      expiresAt,
      payloadJson: JSON.stringify(payload),
      consumedAt: null,
    })
    .run();
}

/** Bind the plan to one job and validate its payload before committing the claim. */
export function claimMutationPlan<Payload>(
  db: AppDatabase,
  token: string,
  operation: ReviewedMutationOperation,
  jobId: string,
  now: Date,
  schema: ZodType<Payload>,
  onClaim?: (sqlite: Database, planId: string, payload: Payload, nowIso: string) => void,
): { planId: string; payload: Payload } {
  const sqlite = sqliteFor(db);
  const nowIso = now.toISOString();
  const tokenHash = hashToken(token);
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const claimed = sqlite
      .prepare(
        `UPDATE reviewed_mutation_plan
         SET claimed_by_job_id = COALESCE(claimed_by_job_id, ?),
             claimed_at = COALESCE(claimed_at, ?)
         WHERE token_hash = ? AND operation = ?
           AND ((claimed_by_job_id IS NULL AND consumed_at IS NULL AND expires_at > ?)
                OR claimed_by_job_id = ?)
         RETURNING id, payload_json AS payloadJson`,
      )
      .get(jobId, nowIso, tokenHash, operation, nowIso, jobId) as
      { id: string; payloadJson: string } | undefined;
    if (!claimed) {
      const existing = sqlite
        .prepare(
          `SELECT operation, expires_at AS expiresAt, claimed_by_job_id AS claimedByJobId
           FROM reviewed_mutation_plan WHERE token_hash = ?`,
        )
        .get(tokenHash) as
        { operation: string; expiresAt: string; claimedByJobId: string | null } | undefined;
      if (!existing) throw new MutationPlanError('not_found');
      if (existing.operation !== operation) throw new MutationPlanError('operation_mismatch');
      if (existing.claimedByJobId && existing.claimedByJobId !== jobId) {
        throw new MutationPlanError('claimed');
      }
      if (existing.expiresAt <= nowIso) throw new MutationPlanError('expired');
      throw new MutationPlanError('consumed');
    }
    const payload = parseMutationPlanPayload(claimed.payloadJson, schema);
    onClaim?.(sqlite, claimed.id, payload, nowIso);
    sqlite.exec('COMMIT');
    return { planId: claimed.id, payload };
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }
}

export function completeMutationPlan(
  sqlite: Database,
  planId: string,
  jobId: string,
  operation: ReviewedMutationOperation,
  now?: Date,
): boolean {
  const checkpointGuard =
    operation === 'duplicate_delete'
      ? `AND NOT EXISTS (
         SELECT 1 FROM reviewed_mutation_group_checkpoint
         WHERE plan_id = reviewed_mutation_plan.id AND status NOT IN ('completed', 'conflict')
       )`
      : '';
  const completed = sqlite
    .prepare(
      `UPDATE reviewed_mutation_plan
       SET completed_at = COALESCE(completed_at, ?), consumed_at = COALESCE(consumed_at, ?)
       WHERE id = ? AND claimed_by_job_id = ? ${checkpointGuard}`,
    )
    .run((now ?? new Date()).toISOString(), (now ?? new Date()).toISOString(), planId, jobId);
  return completed.changes === 1;
}

export async function syncSelectedLocalCache(
  db: AppDatabase,
  client: PaperlessClient,
  documentId: string,
  live: PaperlessDocument,
  selection: AiFieldSelection,
): Promise<void> {
  const update: Record<string, unknown> = {};
  if (selection.title) update.title = live.title;
  if (selection.correspondent) {
    const correspondents = await client.getCorrespondents();
    update.correspondent = correspondents.find(({ id }) => id === live.correspondent)?.name ?? null;
  }
  if (selection.documentType) {
    const documentTypes = await client.getDocumentTypes();
    update.documentType = documentTypes.find(({ id }) => id === live.documentType)?.name ?? null;
  }
  if (selection.tags || selection.processedTag) {
    const tags = await client.getTags();
    update.tagsJson = JSON.stringify(
      live.tags
        .map((id) => tags.find((tag) => tag.id === id)?.name)
        .filter((name): name is string => name !== undefined),
    );
  }
  if (selection.created) {
    update.createdDate = normalizePaperlessDate(live.created) ?? live.created;
  }
  if (selection.customFieldIds.length > 0) {
    update.customFieldsJson = JSON.stringify(live.customFields);
  }
  if (Object.keys(update).length > 0) {
    db.update(document).set(update).where(eq(document.id, documentId)).run();
  }
}
