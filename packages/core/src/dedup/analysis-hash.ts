/**
 * Analysis config hash — detects when dedup settings have changed since the
 * last analysis run, so the pipeline and UI know when a rebuild is needed.
 */

import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { appConfig, syncState } from '../schema/sqlite/app.js';
import { documentSignature } from '../schema/sqlite/documents.js';
import { getDedupConfig } from './config.js';
import { ALGORITHM_VERSION } from './types.js';
import type { AppDatabase } from '../db/client.js';
import type { DedupConfig } from './types.js';

const HASH_KEY = 'dedup.lastAnalysisConfigHash';
// A legacy writer could stamp the current hash over signatures from several configurations.
// Version the completion record, not the config digest or the MinHash algorithm.
const COMPLETION_PREFIX = 'v2:';

/**
 * Fields that affect analysis results. Changing any of these means existing
 * duplicate groups may be incomplete or inaccurate and a full rebuild is needed.
 *
 * NOT included (handled separately):
 * - autoAnalyze — behavioral flag, doesn't affect quality
 */
const ANALYSIS_AFFECTING_FIELDS = [
  'confidenceWeightFuzzy',
  'confidenceWeightJaccard',
  'discriminativePenaltyStrength',
  'excludedTagNames',
  'fuzzySampleSize',
  'minWords',
  'ngramSize',
  'numBands',
  'numPermutations',
  'similarityThreshold',
] as const satisfies readonly (keyof DedupConfig)[];

export interface AnalysisStalenessInfo {
  isStale: boolean;
  reason: 'config_changed' | null;
  currentHash: string;
  lastHash: string | null;
}

/**
 * Compute a deterministic SHA-256 hash of analysis-affecting config fields
 * plus the algorithm version. The canonical string is sorted alphabetically
 * so field order doesn't matter.
 */
export function computeAnalysisConfigHash(config: DedupConfig): string {
  const parts: string[] = [`algorithmVersion=${ALGORITHM_VERSION}`];
  for (const field of ANALYSIS_AFFECTING_FIELDS) {
    if (field === 'excludedTagNames') {
      const names = [...new Set(config.excludedTagNames.map((name) => name.toLowerCase()))].sort();
      // Keep existing hashes when no exclusions are configured; JSON avoids delimiter collisions.
      if (names.length > 0) parts.push(`${field}=${JSON.stringify(names)}`);
    } else parts.push(`${field}=${config[field]}`);
  }
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

/** Persist the config hash after a successful analysis run. */
export function saveAnalysisConfigHash(db: AppDatabase, hash: string): void {
  writeAnalysisRecord(db, COMPLETION_PREFIX + hash);
}

/** Only an empty cache can safely resume signature batches without a completed analysis. */
export function recordFirstAnalysis(db: AppDatabase, hash: string): void {
  writeAnalysisRecord(db, `first:${hash}`);
}

function writeAnalysisRecord(db: AppDatabase, value: string): void {
  const now = new Date().toISOString();
  db.insert(appConfig)
    .values({ key: HASH_KEY, value, updatedAt: now })
    .onConflictDoUpdate({
      target: appConfig.key,
      set: { value, updatedAt: now },
    })
    .run();
}

/** Invalidate the completed hash before a stale rebuild overwrites its results. */
export function clearAnalysisConfigHash(db: AppDatabase): void {
  db.delete(appConfig).where(eq(appConfig.key, HASH_KEY)).run();
}

/** Read the hash that was stored at the end of the last analysis run, if still valid. */
export function getLastAnalysisConfigHash(db: AppDatabase): string | null {
  return completedHash(readAnalysisRecord(db));
}

function readAnalysisRecord(db: AppDatabase) {
  const row = db
    .select({ value: appConfig.value })
    .from(appConfig)
    .where(eq(appConfig.key, HASH_KEY))
    .get();
  return row?.value;
}

function completedHash(record: string | undefined) {
  return record?.startsWith(COMPLETION_PREFIX) ? record.slice(COMPLETION_PREFIX.length) : null;
}

/**
 * Check whether the current dedup config / algorithm version differs from
 * what was used in the last analysis run.
 */
export function checkAnalysisStaleness(
  db: AppDatabase,
  config = getDedupConfig(db),
): AnalysisStalenessInfo {
  const currentHash = computeAnalysisConfigHash(config);
  const record = readAnalysisRecord(db);
  const lastHash = completedHash(record);

  if (record === `first:${currentHash}`) {
    return { isStale: false, reason: null, currentHash, lastHash };
  }

  if (lastHash === null) {
    // A first run can commit signature batches before it records lastAnalysisAt.
    const syncRow = db.select({ lastAnalysisAt: syncState.lastAnalysisAt }).from(syncState).get();
    if (
      record !== undefined ||
      syncRow?.lastAnalysisAt ||
      db.select({ id: documentSignature.documentId }).from(documentSignature).limit(1).get()
    ) {
      return { isStale: true, reason: 'config_changed', currentHash, lastHash };
    }
    // Never analyzed — nothing is stale
    return { isStale: false, reason: null, currentHash, lastHash };
  }

  if (currentHash !== lastHash) {
    return { isStale: true, reason: 'config_changed', currentHash, lastHash };
  }

  return { isStale: false, reason: null, currentHash, lastHash };
}
