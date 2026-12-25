import {
  getJob,
  getJobByHistoryKey,
  isPublicHistoryKey,
  type AppDatabase,
  type LegacyJob,
} from '@paperless-dedupe/core';

/**
 * Resolve a job control target by internal job id or public history key.
 * Keeping GET /api/v1/jobs/[jobId] id-only ensures public history keys can control
 * jobs without granting access to raw errorMessage or resultJson fields.
 */
export function resolveJobForControl(db: AppDatabase, identifier: string): LegacyJob | null {
  const byId = getJob(db, identifier);
  if (byId) return byId;
  if (!isPublicHistoryKey(identifier)) return null;
  return getJobByHistoryKey(db, identifier);
}
