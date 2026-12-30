import { and, eq, like } from 'drizzle-orm';
import { createLogger } from '../logger.js';
import { appConfig } from '../schema/sqlite/app.js';
import { duplicateGroup } from '../schema/sqlite/duplicates.js';
import { type AppDatabase } from '../db/client.js';
import {
  dedupConfigSchema,
  DEDUP_CONFIG_PREFIX,
  DEFAULT_DEDUP_CONFIG,
  type DedupConfig,
} from './types.js';

const logger = createLogger('dedup-config');
const LSH_BANDS_MIGRATION = 'lshBands42Migrated';
const LEGACY_WEIGHT_KEY = `${DEDUP_CONFIG_PREFIX}confidenceWeightDiscriminative`;
export const UPGRADED_LSH_BANDS = 42;

/** Identify the stored or backed-up defaults that predate the 42-band configuration. */
export function hasLegacyLshBands(numPermutations: unknown, numBands: unknown): boolean {
  return numPermutations === 256 && numBands === 32;
}

/** Record that this database no longer needs to reinterpret a 32-band setting. */
export function markLshBandsMigrated(db: Pick<AppDatabase, 'insert'>, updatedAt: string): void {
  db.insert(appConfig)
    .values({ key: `${DEDUP_CONFIG_PREFIX}${LSH_BANDS_MIGRATION}`, value: 'true', updatedAt })
    .onConflictDoNothing({ target: appConfig.key })
    .run();
}

function serializeConfigValue(value: unknown): string {
  return Array.isArray(value) ? JSON.stringify(value) : String(value);
}

/** Decode a dedup setting in its persisted representation. */
export function parseDedupConfigValue(key: string, value: string): unknown {
  const shortKey = key.replace(DEDUP_CONFIG_PREFIX, '');
  if (shortKey === 'excludedTagNames') return JSON.parse(value);
  if (shortKey === 'autoAnalyze') {
    return value === 'true';
  }
  if (shortKey === 'similarityThreshold') {
    return parseFloat(value);
  }
  // All other numeric fields are integers
  const num = Number(value);
  if (!isNaN(num)) {
    return num;
  }
  return value;
}

function readStoredDedupConfig(db: Pick<AppDatabase, 'select'>): Record<string, unknown> {
  const rows = db
    .select()
    .from(appConfig)
    .where(like(appConfig.key, `${DEDUP_CONFIG_PREFIX}%`))
    .all();

  const raw: Record<string, unknown> = {};
  for (const row of rows) {
    const shortKey = row.key.replace(DEDUP_CONFIG_PREFIX, '');
    raw[shortKey] = parseDedupConfigValue(row.key, row.value);
  }
  return raw;
}

/** Read effective settings and identify migrations that affect subsequent writes. */
export function readDedupConfigState(db: AppDatabase, { readOnly = false } = {}) {
  let raw = readStoredDedupConfig(db);
  const legacyBands =
    hasLegacyLshBands(raw.numPermutations, raw.numBands) && !(LSH_BANDS_MIGRATION in raw);
  if (legacyBands && readOnly) {
    raw.numBands = UPGRADED_LSH_BANDS;
  } else if (legacyBands) {
    raw = db.transaction(
      (tx) => {
        // Recheck with the write lock in case a settings save or import won the race.
        const stored = readStoredDedupConfig(tx);
        if (
          hasLegacyLshBands(stored.numPermutations, stored.numBands) &&
          !(LSH_BANDS_MIGRATION in stored)
        ) {
          const updatedAt = new Date().toISOString();
          tx.update(appConfig)
            .set({ value: String(UPGRADED_LSH_BANDS), updatedAt })
            .where(eq(appConfig.key, `${DEDUP_CONFIG_PREFIX}numBands`))
            .run();
          markLshBandsMigrated(tx, updatedAt);
          stored.numBands = UPGRADED_LSH_BANDS;
        }
        return stored;
      },
      { behavior: 'immediate' },
    );
  }

  // Migrate 1.1.0 → 1.2.0: convert 3-weight system to 2-weight + penalty
  const migrateWeights =
    'confidenceWeightDiscriminative' in raw && !('discriminativePenaltyStrength' in raw);
  if (migrateWeights) {
    const j = raw.confidenceWeightJaccard as number;
    const f = raw.confidenceWeightFuzzy as number;
    const d = raw.confidenceWeightDiscriminative as number;

    // Convert old D weight to penalty strength (old default 15 → new default 70)
    raw.discriminativePenaltyStrength = Math.min(100, Math.round((d / 15) * 70));

    // Redistribute J+F proportionally to sum to 100
    const jfSum = j + f;
    if (jfSum > 0) {
      raw.confidenceWeightJaccard = Math.round((j / jfSum) * 100);
      raw.confidenceWeightFuzzy = 100 - Math.round((j / jfSum) * 100);
    } else {
      raw.confidenceWeightJaccard = 60;
      raw.confidenceWeightFuzzy = 40;
    }

    delete raw.confidenceWeightDiscriminative;
  }

  // Migrate pre-1.1.0: J+F already sum to 100, just add default penalty strength
  if (
    !('confidenceWeightDiscriminative' in raw) &&
    !('discriminativePenaltyStrength' in raw) &&
    'confidenceWeightJaccard' in raw
  ) {
    raw.discriminativePenaltyStrength = 70;
  }

  const numBands = raw.numBands ?? DEFAULT_DEDUP_CONFIG.numBands;
  const numPermutations = raw.numPermutations ?? DEFAULT_DEDUP_CONFIG.numPermutations;
  const bandsWereClamped =
    typeof numBands === 'number' &&
    typeof numPermutations === 'number' &&
    numBands > numPermutations;
  if (bandsWereClamped) {
    logger.warn({ numBands, numPermutations }, 'Clamping stored numBands to numPermutations');
    raw.numBands = numPermutations;
  }

  return { config: dedupConfigSchema.parse(raw), migrateWeights, bandsWereClamped };
}

export function getDedupConfig(db: AppDatabase): DedupConfig {
  return readDedupConfigState(db).config;
}

export function setDedupConfig(db: AppDatabase, config: Partial<DedupConfig>): DedupConfig {
  const { config: existing, migrateWeights, bandsWereClamped } = readDedupConfigState(db);
  const merged = { ...existing, ...config };
  const validated = dedupConfigSchema.parse(merged) as DedupConfig;

  const now = new Date().toISOString();

  db.transaction((tx) => {
    for (const [key, value] of Object.entries(validated)) {
      // Persist the converted weights before retiring their legacy source row.
      const migratedWeight =
        migrateWeights &&
        (key === 'confidenceWeightJaccard' ||
          key === 'confidenceWeightFuzzy' ||
          key === 'discriminativePenaltyStrength');
      const serialized = serializeConfigValue(value);
      const previous = existing[key as keyof DedupConfig];
      // Changing the permutation count would otherwise undo the read-time clamp.
      const repairsStoredBands =
        key === 'numBands' &&
        bandsWereClamped &&
        (Object.hasOwn(config, key) || validated.numPermutations !== existing.numPermutations);
      const changed = Object.hasOwn(config, key) && serialized !== serializeConfigValue(previous);
      if (!migratedWeight && !repairsStoredBands && !changed) {
        continue;
      }
      const prefixedKey = `${DEDUP_CONFIG_PREFIX}${key}`;
      tx.insert(appConfig)
        .values({
          key: prefixedKey,
          value: serialized,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: appConfig.key,
          set: {
            value: serialized,
            updatedAt: now,
          },
        })
        .run();
    }
    if (hasLegacyLshBands(validated.numPermutations, validated.numBands)) {
      markLshBandsMigrated(tx, now);
    }
    // Clean up stale 1.1.0 key if present.
    tx.delete(appConfig).where(eq(appConfig.key, LEGACY_WEIGHT_KEY)).run();
  });

  return validated;
}

export function recalculateConfidenceScores(db: AppDatabase, config: DedupConfig): number {
  const groups = db.select().from(duplicateGroup).where(eq(duplicateGroup.status, 'pending')).all();

  if (groups.length === 0) return 0;

  const jWeight = config.confidenceWeightJaccard;
  const fWeight = config.confidenceWeightFuzzy;
  const strength = config.discriminativePenaltyStrength / 100;

  let updatedCount = 0;
  const now = new Date().toISOString();

  db.transaction((tx) => {
    for (const group of groups) {
      // Compute base from J + F weighted average
      const components: { score: number | null; weight: number }[] = [
        { score: group.jaccardSimilarity, weight: jWeight },
        { score: group.fuzzyTextRatio, weight: fWeight },
      ];

      let weightedSum = 0;
      let activeWeightSum = 0;
      for (const { score, weight } of components) {
        if (weight > 0 && score !== null) {
          weightedSum += score * weight;
          activeWeightSum += weight;
        }
      }

      const base = activeWeightSum > 0 ? weightedSum / activeWeightSum : 0;

      // Apply discriminative penalty
      let confidenceScore = base;
      if (group.discriminativeScore !== null && strength > 0) {
        confidenceScore = base * (1 - strength * (1 - group.discriminativeScore));
      }

      if (confidenceScore === group.confidenceScore) continue;

      const { changes } = tx
        .update(duplicateGroup)
        .set({ confidenceScore, updatedAt: now })
        .where(and(eq(duplicateGroup.id, group.id), eq(duplicateGroup.status, 'pending')))
        .run();
      updatedCount += changes;
    }
  });

  return updatedCount;
}
