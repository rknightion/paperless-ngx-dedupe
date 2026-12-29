import { type AppDatabase } from '../db/client.js';
import { CONFIG_REGISTRY, coerceConfigBatch } from '../config/registry.js';
import {
  hasLegacyLshBands,
  markLshBandsMigrated,
  parseDedupConfigValue,
  readDedupConfigState,
} from '../dedup/config.js';
import { DEDUP_CONFIG_PREFIX, dedupConfigSchema } from '../dedup/types.js';
import { appConfig } from '../schema/sqlite/app.js';
import { assertCustomFieldPolicyInvariant } from '../ai/custom-field-policy.js';

const ENVIRONMENT_OWNED_CONFIG_KEYS = new Set([
  'paperless.url',
  'paperless.apiToken',
  'paperless.username',
  'paperless.password',
  'paperlessUrl',
  'paperless-url',
  'paperless_url',
  'paperless_api_token',
  'paperless_username',
  'paperless_password',
  'PAPERLESS_URL',
  'PAPERLESS_API_TOKEN',
  'PAPERLESS_USERNAME',
  'PAPERLESS_PASSWORD',
  'database.url',
  'databaseUrl',
  'database_url',
  'database.path',
  'databasePath',
  'database_path',
  'DATABASE_URL',
  'DATABASE_PATH',
]);

const CREDENTIAL_KEY_SUFFIXES = [
  'apikey',
  'apitoken',
  'accesstoken',
  'clientsecret',
  'clientsecretkey',
  'databasepassword',
  'privatekey',
  'secretkey',
  'password',
  'secret',
  'token',
  'username',
] as const;

const MUTABLE_CONFIG_KEYS = new Set(
  CONFIG_REGISTRY.filter(
    (entry) => entry.source === 'database' && !entry.readOnly && !entry.sensitive,
  ).map((entry) => entry.key),
);

export function isEnvironmentOwnedConfigKey(key: string): boolean {
  return ENVIRONMENT_OWNED_CONFIG_KEYS.has(key);
}

export function isSensitiveConfigKey(key: string): boolean {
  if (isEnvironmentOwnedConfigKey(key)) return true;

  const normalized = key.replace(/[._-]/g, '').toLowerCase();
  return CREDENTIAL_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

export function filterPersistableConfig(config: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (MUTABLE_CONFIG_KEYS.has(key) && !isSensitiveConfigKey(key)) {
      result[key] = value;
    }
  }
  return result;
}

export function getConfig(db: AppDatabase): Record<string, string> {
  const rows = db.select().from(appConfig).all();
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.key] = row.value;
  }
  return result;
}

export function redactSensitiveConfig(config: Record<string, string>): Record<string, string> {
  return filterPersistableConfig(config);
}

export function setConfig(db: AppDatabase, key: string, value: unknown): void {
  setConfigBatch(db, { [key]: value });
}

export function setConfigBatch(db: AppDatabase, settings: Record<string, unknown>): void {
  // Accept and ignore retired ai.flexProcessing without persisting it.
  const filteredSettings = Object.fromEntries(
    Object.entries(settings).filter(([key]) => key !== 'ai.flexProcessing'),
  );
  // Coerce and validate the complete input before opening the transaction. A
  // bad final key must never leave earlier keys partially applied.
  const persistableSettings = coerceConfigBatch(filteredSettings);
  const dedupSettings = Object.entries(persistableSettings).filter(([key]) =>
    key.startsWith(DEDUP_CONFIG_PREFIX),
  );
  const now = new Date().toISOString();
  db.transaction(
    (tx) => {
      if (dedupSettings.length > 0) {
        // Keep on-read migrations in the same transaction as cross-field validation.
        const { config, migrateWeights, bandsWereClamped } = readDedupConfigState(db);
        const patch = Object.fromEntries(
          dedupSettings.map(([key, value]) => [
            key.slice(DEDUP_CONFIG_PREFIX.length),
            parseDedupConfigValue(key, value),
          ]),
        );
        const merged = dedupConfigSchema.parse({ ...config, ...patch });
        if (
          bandsWereClamped &&
          merged.numPermutations !== config.numPermutations &&
          !('numBands' in patch)
        ) {
          // Keep the clamped bands when the user changes only the permutation count.
          persistableSettings[`${DEDUP_CONFIG_PREFIX}numBands`] = String(merged.numBands);
        }
        if (
          ('numBands' in patch || 'numPermutations' in patch) &&
          hasLegacyLshBands(merged.numPermutations, merged.numBands)
        ) {
          markLshBandsMigrated(tx, now);
        }
        const weightKeys = [
          'confidenceWeightJaccard',
          'confidenceWeightFuzzy',
          'discriminativePenaltyStrength',
        ] as const;
        if (migrateWeights && weightKeys.some((key) => key in patch)) {
          // Writing the modern penalty must not strand the old, unscaled weights.
          for (const key of weightKeys)
            persistableSettings[`${DEDUP_CONFIG_PREFIX}${key}`] = String(merged[key]);
        }
      }
      for (const [key, value] of Object.entries(persistableSettings)) {
        tx.insert(appConfig)
          .values({ key, value, updatedAt: now })
          .onConflictDoUpdate({
            target: appConfig.key,
            set: { value, updatedAt: now },
          })
          .run();
      }
      assertCustomFieldPolicyInvariant(tx as unknown as AppDatabase);
    },
    { behavior: dedupSettings.length > 0 ? 'immediate' : 'deferred' },
  );
}
