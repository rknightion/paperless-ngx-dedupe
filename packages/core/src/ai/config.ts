import { like } from 'drizzle-orm';
import { coerceConfigBatch } from '../config/registry.js';
import { appConfig } from '../schema/sqlite/app.js';
import type { AppDatabase } from '../db/client.js';
import { aiConfigSchema, AI_CONFIG_PREFIX, DEFAULT_AI_CONFIG } from './types.js';
import type { AiConfig, AiConfigUpdate } from './types.js';
import { assertCustomFieldPolicyInvariant } from './custom-field-policy.js';

function parseConfigValue(key: string, value: string): unknown {
  const shortKey = key.replace(AI_CONFIG_PREFIX, '');
  if (
    shortKey === 'addProcessedTag' ||
    shortKey === 'createMissingEntities' ||
    shortKey === 'includeCorrespondents' ||
    shortKey === 'includeDocumentTypes' ||
    shortKey === 'includeTags' ||
    shortKey === 'protectedTagsEnabled' ||
    shortKey === 'extractTitle' ||
    shortKey === 'extractCorrespondent' ||
    shortKey === 'extractDocumentType' ||
    shortKey === 'extractTags' ||
    shortKey === 'extractCreated' ||
    shortKey === 'extractCustomFields' ||
    shortKey === 'tagAliasesEnabled'
  ) {
    return value === 'true';
  }
  if (
    shortKey === 'protectedTagNames' ||
    shortKey === 'includedTagNames' ||
    shortKey === 'excludedTagNames'
  ) {
    try {
      return JSON.parse(value);
    } catch {
      // A corrupt scope must not silently allow documents to be sent to the provider.
      if (shortKey !== 'protectedTagNames') throw new Error('Invalid saved AI tag scope');
      return [];
    }
  }
  const num = Number(value);
  if (
    !isNaN(num) &&
    shortKey !== 'promptTemplate' &&
    shortKey !== 'provider' &&
    shortKey !== 'model' &&
    shortKey !== 'processedTagName' &&
    shortKey !== 'reasoningEffort' &&
    shortKey !== 'tagAliasMap'
  ) {
    return num;
  }
  return value;
}

export function getAiConfig(db: AppDatabase): AiConfig {
  const rows = db
    .select()
    .from(appConfig)
    .where(like(appConfig.key, `${AI_CONFIG_PREFIX}%`))
    .all();

  const raw: Record<string, unknown> = {};
  for (const row of rows) {
    const shortKey = row.key.replace(AI_CONFIG_PREFIX, '');
    if (!Object.hasOwn(DEFAULT_AI_CONFIG, shortKey)) continue;
    raw[shortKey] = parseConfigValue(row.key, row.value);
  }

  return aiConfigSchema.parse(raw) as AiConfig;
}

const RESETTABLE_AI_DEFAULT_KEYS = new Set<keyof AiConfig>(['promptTemplate', 'tagAliasMap']);

export function setAiConfig(db: AppDatabase, config: AiConfigUpdate): AiConfig {
  // Accept and ignore retired ai.flexProcessing from legacy callers.
  // Explicit null on resettable fields restores the built-in default; omitted/undefined keys stay unchanged.
  const normalizedEntries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(config)) {
    if (key === 'flexProcessing' || value === undefined) continue;
    if (value === null && RESETTABLE_AI_DEFAULT_KEYS.has(key as keyof AiConfig)) {
      normalizedEntries.push([key, DEFAULT_AI_CONFIG[key as keyof AiConfig]]);
    } else {
      normalizedEntries.push([key, value]);
    }
  }
  const filteredConfig = Object.fromEntries(normalizedEntries) as Partial<AiConfig>;
  coerceConfigBatch(
    Object.fromEntries(
      Object.entries(filteredConfig).map(([key, value]) => [`${AI_CONFIG_PREFIX}${key}`, value]),
    ),
  );
  const existing = getAiConfig(db);
  const merged = { ...existing, ...filteredConfig };
  const validated = aiConfigSchema.parse(merged) as AiConfig;
  const now = new Date().toISOString();

  db.transaction((tx) => {
    for (const [key, value] of Object.entries(validated)) {
      const prefixedKey = `${AI_CONFIG_PREFIX}${key}`;
      const serialized = Array.isArray(value) ? JSON.stringify(value) : String(value);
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
    assertCustomFieldPolicyInvariant(tx as unknown as AppDatabase);
  });

  return validated;
}
