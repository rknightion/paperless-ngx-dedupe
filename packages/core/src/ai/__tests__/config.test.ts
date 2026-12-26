import { describe, it, expect, beforeEach } from 'vitest';
import { createDatabaseWithHandle } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import type { AppDatabase } from '../../db/client.js';
import { getAiConfig, setAiConfig } from '../config.js';
import { DEFAULT_AI_CONFIG } from '../types.js';
import { replaceCustomFieldPolicy } from '../custom-field-policy.js';

describe('getAiConfig', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  it('returns defaults for a fresh database', () => {
    const config = getAiConfig(db);
    expect(config.provider).toBe('openai');
    expect(config.model).toBe('gpt-6-luna');
    expect(config.maxContentLength).toBe(8000);
    expect(config.batchSize).toBe(100);
    expect(config).not.toHaveProperty('autoProcess');
    expect(config.addProcessedTag).toBe(false);
    expect(config.includeCorrespondents).toBe(false);
    expect(config.includeDocumentTypes).toBe(false);
    expect(config.includeTags).toBe(false);
    expect(config.includedTagNames).toEqual([]);
    expect(config.excludedTagNames).toEqual([]);
    expect(config.rateDelayMs).toBe(0);
    expect(config.reasoningEffort).toBe('low');
    expect(config.maxRetries).toBe(10);
    expect(config.maxOutputTokens).toBe(1000);
    expect(config.extractCreated).toBe(true);
    expect(config.confidenceThresholdCreated).toBe(0);
    expect(config.extractCustomFields).toBe(false);
    expect(config).not.toHaveProperty('flexProcessing');
  });

  it('starts and loads AI settings when a stored ai.flexProcessing value exists', async () => {
    const now = new Date().toISOString();
    for (const storedValue of ['true', 'false']) {
      db.$client
        .prepare(
          'INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run('ai.flexProcessing', storedValue, now);
      db.$client
        .prepare(
          'INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run('ai.model', 'gpt-6.2-sol', now);

      await migrateDatabase(db.$client);

      const config = getAiConfig(db);
      expect(config.model).toBe('gpt-6.2-sol');
      expect(config).not.toHaveProperty('flexProcessing');
    }
  });
});

describe('setAiConfig', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  it('persists and retrieves config', () => {
    setAiConfig(db, {
      provider: 'openai',
      model: 'gpt-5.4',
      extractCreated: false,
      confidenceThresholdCreated: 0.75,
    });
    const config = getAiConfig(db);
    expect(config.provider).toBe('openai');
    expect(config.model).toBe('gpt-5.4');
    expect(config.extractCreated).toBe(false);
    expect(config.confidenceThresholdCreated).toBe(0.75);
  });

  it('persists free-text custom model IDs and rejects empty or whitespace-only model IDs', () => {
    const updated = setAiConfig(db, { model: '  anthropic/claude-sonnet-4:free  ' });
    expect(updated.model).toBe('anthropic/claude-sonnet-4:free');
    expect(getAiConfig(db).model).toBe('anthropic/claude-sonnet-4:free');

    expect(() => setAiConfig(db, { model: '' })).toThrow();
    expect(() => setAiConfig(db, { model: '   ' })).toThrow();
  });

  it('merges partial updates with existing config', () => {
    setAiConfig(db, { provider: 'openai' });
    setAiConfig(db, { model: 'gpt-5.4-nano' });

    const config = getAiConfig(db);
    expect(config.provider).toBe('openai');
    expect(config.model).toBe('gpt-5.4-nano');
    // Other defaults should remain
    expect(config.maxContentLength).toBe(8000);
    expect(config.batchSize).toBe(100);
  });

  it('resets promptTemplate to default when null is passed while leaving other fields intact', () => {
    setAiConfig(db, {
      model: 'gpt-5.4',
      promptTemplate: 'Custom extraction prompt',
      tagAliasMap: 'utilities: [energy-bill]',
    });

    const updated = setAiConfig(db, { promptTemplate: null });
    expect(updated.promptTemplate).toBe(DEFAULT_AI_CONFIG.promptTemplate);
    expect(updated.model).toBe('gpt-5.4');
    expect(updated.tagAliasMap).toBe('utilities: [energy-bill]');

    const persisted = getAiConfig(db);
    expect(persisted.promptTemplate).toBe(DEFAULT_AI_CONFIG.promptTemplate);
    expect(persisted.model).toBe('gpt-5.4');
    expect(persisted.tagAliasMap).toBe('utilities: [energy-bill]');
  });

  it('resets tagAliasMap to default when null is passed while leaving other fields intact', () => {
    setAiConfig(db, {
      model: 'gpt-5.4',
      promptTemplate: 'Custom extraction prompt',
      tagAliasMap: 'utilities: [energy-bill]',
    });

    const updated = setAiConfig(db, { tagAliasMap: null });
    expect(updated.tagAliasMap).toBe(DEFAULT_AI_CONFIG.tagAliasMap);
    expect(updated.model).toBe('gpt-5.4');
    expect(updated.promptTemplate).toBe('Custom extraction prompt');

    const persisted = getAiConfig(db);
    expect(persisted.tagAliasMap).toBe(DEFAULT_AI_CONFIG.tagAliasMap);
    expect(persisted.model).toBe('gpt-5.4');
    expect(persisted.promptTemplate).toBe('Custom extraction prompt');
  });

  it('leaves promptTemplate and tagAliasMap unchanged when omitted or undefined', () => {
    setAiConfig(db, {
      promptTemplate: 'Custom extraction prompt',
      tagAliasMap: 'utilities: [energy-bill]',
    });

    setAiConfig(db, { model: 'gpt-5.4', promptTemplate: undefined });

    const persisted = getAiConfig(db);
    expect(persisted.model).toBe('gpt-5.4');
    expect(persisted.promptTemplate).toBe('Custom extraction prompt');
    expect(persisted.tagAliasMap).toBe('utilities: [energy-bill]');
  });

  it('rejects null for non-resettable AI config keys', () => {
    expect(() => setAiConfig(db, { model: null as unknown as string })).toThrow();
  });

  it('parses boolean values correctly', () => {
    replaceCustomFieldPolicy(
      db,
      [{ fieldId: 7 }],
      [
        {
          id: 7,
          name: 'Reference',
          dataType: 'string',
          extraData: { selectOptions: [] },
          documentCount: 0,
        },
      ],
    );
    setAiConfig(db, {
      addProcessedTag: true,
      includeCorrespondents: true,
      includeDocumentTypes: true,
      includeTags: true,
      extractCustomFields: true,
    });

    const config = getAiConfig(db);
    expect(config.addProcessedTag).toBe(true);
    expect(config.includeCorrespondents).toBe(true);
    expect(config.includeDocumentTypes).toBe(true);
    expect(config.includeTags).toBe(true);
    expect(config.extractCustomFields).toBe(true);
  });

  it('rejects enabling custom-field extraction with an empty allowlist atomically', () => {
    expect(() => setAiConfig(db, { model: 'gpt-5.4', extractCustomFields: true })).toThrowError(
      expect.objectContaining({ code: 'empty_policy' }),
    );
    expect(getAiConfig(db)).toEqual(DEFAULT_AI_CONFIG);
  });

  it('rejects the retired autoProcess key without persisting it', () => {
    expect(() =>
      setAiConfig(db, { autoProcess: true } as unknown as Parameters<typeof setAiConfig>[1]),
    ).toThrow();
    expect(getAiConfig(db)).not.toHaveProperty('autoProcess');
  });

  it.each(['not-a-map', '[]', '__proto__:\n  - unsafe'])(
    'shares semantic tag alias validation for %s',
    (tagAliasMap) => {
      expect(() => setAiConfig(db, { tagAliasMap })).toThrow();
      expect(getAiConfig(db).tagAliasMap).toBe(DEFAULT_AI_CONFIG.tagAliasMap);
    },
  );

  it('parses number values correctly', () => {
    setAiConfig(db, {
      maxContentLength: 16000,
      batchSize: 25,
      rateDelayMs: 1000,
      maxRetries: 5,
    });

    const config = getAiConfig(db);
    expect(config.maxContentLength).toBe(16000);
    expect(config.batchSize).toBe(25);
    expect(config.rateDelayMs).toBe(1000);
    expect(config.maxRetries).toBe(5);
  });

  it('returns the validated config', () => {
    const result = setAiConfig(db, { provider: 'openai', batchSize: 50 });
    expect(result.provider).toBe('openai');
    expect(result.batchSize).toBe(50);
    expect(result.model).toBe('gpt-6-luna'); // default preserved
  });

  it('preserves string fields that look numeric', () => {
    // Provider, model, and promptTemplate should remain strings
    setAiConfig(db, { processedTagName: 'ai-processed-v2' });
    const config = getAiConfig(db);
    expect(config.processedTagName).toBe('ai-processed-v2');
    expect(typeof config.processedTagName).toBe('string');
  });

  it('round-trips protectedTagNames array', () => {
    setAiConfig(db, {
      protectedTagsEnabled: true,
      protectedTagNames: ['email', 'inbox'],
    });

    const config = getAiConfig(db);
    expect(config.protectedTagsEnabled).toBe(true);
    expect(config.protectedTagNames).toEqual(['email', 'inbox']);
  });

  it('defaults protectedTagNames to ["email"] and protectedTagsEnabled to false', () => {
    const config = getAiConfig(db);
    expect(config.protectedTagsEnabled).toBe(false);
    expect(config.protectedTagNames).toEqual(['email']);
  });

  it('accepts and ignores retired flexProcessing updates without persisting them', () => {
    const updated = setAiConfig(db, {
      model: 'gpt-6.2-sol',
      flexProcessing: true,
    } as unknown as Parameters<typeof setAiConfig>[1]);

    expect(updated.model).toBe('gpt-6.2-sol');
    expect(updated).not.toHaveProperty('flexProcessing');
    expect(
      db.$client.prepare("SELECT value FROM app_config WHERE key = 'ai.flexProcessing'").get(),
    ).toBeUndefined();
  });

  it('removes retired auto-apply settings during migration and ignores them in config reads', async () => {
    const legacyKeys = [
      'ai.autoApplyEnabled',
      'ai.autoApplyRequireAllAboveThreshold',
      'ai.autoApplyRequireNoNewEntities',
      'ai.autoApplyRequireNoClearing',
      'ai.autoApplyRequireOcrText',
      'ai.tagsOnlyAutoApply',
    ];
    const now = new Date().toISOString();

    for (const key of legacyKeys) {
      db.$client
        .prepare('INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)')
        .run(key, 'true', now);
    }

    const configBeforeMigration = getAiConfig(db) as Record<string, unknown>;
    for (const key of legacyKeys) {
      expect(configBeforeMigration).not.toHaveProperty(key.replace('ai.', ''));
    }

    await migrateDatabase(db.$client);
    await migrateDatabase(db.$client);

    const remainingLegacyKeys = db.$client
      .prepare(
        "SELECT key FROM app_config WHERE key LIKE 'ai.autoApply%' OR key = 'ai.tagsOnlyAutoApply'",
      )
      .all();
    expect(remainingLegacyKeys).toEqual([]);

    const config = getAiConfig(db) as Record<string, unknown>;
    for (const key of legacyKeys) {
      expect(config).not.toHaveProperty(key.replace('ai.', ''));
    }
  });
});
