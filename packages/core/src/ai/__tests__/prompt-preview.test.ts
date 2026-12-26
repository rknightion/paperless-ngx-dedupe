import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabaseWithHandle, type AppDatabase } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { type PaperlessClient } from '../../paperless/client.js';
import { updateAutomationSchedule } from '../../scheduler/settings.js';
import { aiProcessingResult } from '../../schema/sqlite/ai-processing.js';
import { aiResultRevision } from '../../schema/sqlite/ai-result-revisions.js';
import { appConfig } from '../../schema/sqlite/app.js';
import { document, documentContent } from '../../schema/sqlite/documents.js';
import { reserveAiBudget } from '../budget.js';
import { getAiConfig, setAiConfig } from '../config.js';
import { replaceCustomFieldPolicy } from '../custom-field-policy.js';
import {
  previewAiPrompt,
  PromptPreviewDocumentNotFoundError,
  PromptPreviewNoContentError,
  PromptPreviewValidationError,
} from '../prompt-preview.js';
import { AiExtractionError, type AiProviderInterface } from '../providers/types.js';

function createMockPaperlessClient(): PaperlessClient {
  return {
    getCorrespondents: vi
      .fn()
      .mockResolvedValue([{ id: 1, name: 'Acme Corp', slug: 'acme-corp', matchingAlgorithm: 0 }]),
    getDocumentTypes: vi
      .fn()
      .mockResolvedValue([{ id: 10, name: 'Invoice', slug: 'invoice', matchingAlgorithm: 0 }]),
    getTags: vi
      .fn()
      .mockResolvedValue([{ id: 20, name: 'finance', slug: 'finance', color: '#000' }]),
    getCustomFields: vi.fn().mockResolvedValue([
      {
        id: 7,
        name: 'Due date',
        dataType: 'date',
        extraData: { selectOptions: [] },
        documentCount: 1,
      },
    ]),
    updateDocument: vi.fn(),
    createTag: vi.fn(),
    createCorrespondent: vi.fn(),
    createDocumentType: vi.fn(),
    deleteDocument: vi.fn(),
  } as unknown as PaperlessClient;
}

describe('previewAiPrompt', () => {
  let db: AppDatabase;
  let sqlite: Database.Database;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    sqlite = handle.sqlite;
    await migrateDatabase(sqlite);
  });

  afterEach(() => {
    sqlite.close();
  });

  function seedDocument(options: { id?: string; paperlessId?: number; fullText?: string | null }) {
    const id = options.id ?? 'doc-1';
    const paperlessId = options.paperlessId ?? 42;
    db.insert(document)
      .values({
        id,
        paperlessId,
        title: 'Scan_2026_01.pdf',
        correspondent: 'Old Vendor',
        documentType: 'Receipt',
        tagsJson: '["legacy"]',
        customFieldsJson: '[]',
        processingStatus: 'completed',
        syncedAt: '2026-01-01T00:00:00Z',
      })
      .run();

    if (options.fullText !== null) {
      db.insert(documentContent)
        .values({
          documentId: id,
          fullText:
            options.fullText ?? 'Acme Corp Invoice #INV-99 due 2026-02-15 for finance services.',
          normalizedText: 'acme corp invoice inv-99',
          wordCount: 9,
          contentHash: `hash-${id}`,
        })
        .run();
    }
  }

  it('refuses a prompt preview for a tag-excluded document before creating a provider', async () => {
    seedDocument({});
    setAiConfig(db, { includedTagNames: ['legacy'], excludedTagNames: ['legacy'] });
    const extract = vi.fn();
    const providerFactory = vi.fn(async (): Promise<AiProviderInterface> => ({
      provider: 'openai',
      extract,
    }));
    await expect(
      previewAiPrompt({
        db,
        sqlite,
        client: createMockPaperlessClient(),
        apiKey: 'test-key',
        documentId: 'doc-1',
        promptTemplate: 'Unsaved draft',
        providerFactory,
      }),
    ).rejects.toThrow('Document is outside the saved AI processing tag scope');
    expect(providerFactory).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
  });

  it('AC1: previews an unsaved prompt for one document with normalised suggestions and zero side effects', async () => {
    seedDocument({ id: 'doc-ac1', paperlessId: 101 });
    setAiConfig(db, {
      model: 'gpt-6-luna',
      promptTemplate: 'SAVED_PROMPT_SHOULD_REMAIN_UNCHANGED',
      includeCorrespondents: false,
      includeTags: false,
      extractCustomFields: false,
    });
    replaceCustomFieldPolicy(
      db,
      [{ fieldId: 7, guidance: 'ISO date' }],
      [
        {
          id: 7,
          name: 'Due date',
          dataType: 'date',
          extraData: { selectOptions: [] },
          documentCount: 1,
        },
      ],
    );
    db.insert(appConfig)
      .values({
        key: 'ai.modelPricingCache',
        value: JSON.stringify({
          'gpt-5.4-mini': {
            inputPerToken: 0.000001,
            outputPerToken: 0.000004,
            cacheReadPerToken: null,
            cacheCreationPerToken: null,
          },
        }),
        updatedAt: '2026-01-01T00:00:00Z',
      })
      .run();

    const configBefore = db.select().from(appConfig).all();
    const client = createMockPaperlessClient();

    const seenRequests: Array<{ model: string; systemPrompt: string; userPrompt: string }> = [];
    const providerFactory = vi.fn(async (_apiKey, model): Promise<AiProviderInterface> => ({
      provider: 'openai',
      async extract(request) {
        seenRequests.push({
          model,
          systemPrompt: request.systemPrompt,
          userPrompt: request.userPrompt,
        });
        return {
          response: {
            title: '  Acme Invoice INV-99  ',
            correspondent: '  Acme Corp  ',
            documentType: ' unknown ',
            tags: [' Finance ', 'finance', 'unknown', ' tax '],
            customFields: [
              {
                fieldId: 7,
                value: '2026-02-15',
                confidence: 0.91,
                evidence: 'due 2026-02-15',
              },
            ],
            confidence: { title: 0.92, correspondent: 0.95, documentType: 0.2, tags: 0.85 },
            evidence: 'Acme Corp Invoice #INV-99',
          },
          usage: { promptTokens: 200, completionTokens: 40 },
        };
      },
    }));

    const unsavedPrompt =
      'UNSAVED_DRAFT_PROMPT\n{{existing_correspondents}}\n{{existing_tags}}\n{{tag_aliases}}';
    const result = await previewAiPrompt({
      db,
      sqlite,
      client,
      apiKey: 'sk-test-key',
      documentId: 'doc-ac1',
      promptTemplate: unsavedPrompt,
      model: 'gpt-5.4-mini',
      includeCorrespondents: true,
      includeTags: true,
      extractCustomFields: true,
      confidenceThresholdGlobal: 0.5,
      providerFactory,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0].model).toBe('gpt-5.4-mini');
    expect(seenRequests[0].systemPrompt).toContain('UNSAVED_DRAFT_PROMPT');
    expect(seenRequests[0].systemPrompt).toContain('Acme Corp');
    expect(seenRequests[0].systemPrompt).toContain('finance');

    expect(result.document).toEqual({
      id: 'doc-ac1',
      paperlessId: 101,
      title: 'Scan_2026_01.pdf',
      correspondent: 'Old Vendor',
      documentType: 'Receipt',
      tags: ['legacy'],
      created: null,
    });
    expect(result.suggestions).toEqual({
      title: 'Acme Invoice INV-99',
      correspondent: 'Acme Corp',
      documentType: null,
      tags: ['Finance', 'tax'],
      created: null,
      customFields: [
        {
          fieldId: 7,
          fieldName: 'Due date',
          value: '2026-02-15',
          confidence: 0.91,
        },
      ],
    });
    expect(result.gates.passes).toBe(true);
    expect(result.usage).toEqual({ promptTokens: 200, completionTokens: 40 });
    expect(result.estimatedCostUsd).toBeCloseTo(200 * 0.000001 + 40 * 0.000004, 12);

    // AC1: no settings, AI results, or Paperless data mutated
    expect(getAiConfig(db).promptTemplate).toBe('SAVED_PROMPT_SHOULD_REMAIN_UNCHANGED');
    expect(db.select().from(appConfig).all()).toEqual(configBefore);
    expect(db.select().from(aiProcessingResult).all()).toHaveLength(0);
    expect(db.select().from(aiResultRevision).all()).toHaveLength(0);
    expect(client.updateDocument).not.toHaveBeenCalled();
    expect(client.createTag).not.toHaveBeenCalled();
    expect(client.createCorrespondent).not.toHaveBeenCalled();
    expect(client.createDocumentType).not.toHaveBeenCalled();
  });

  it('exercises OpenAI responses.parse via OpenAiProvider when apiStyle is responses', async () => {
    seedDocument({ id: 'doc-responses', paperlessId: 77 });
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      expect(String(input)).toBe('https://api.openai.com/v1/responses');
      return new Response(
        JSON.stringify({
          id: 'resp-preview',
          object: 'response',
          status: 'completed',
          model: 'gpt-6-luna',
          service_tier: 'default',
          output: [
            {
              id: 'msg-preview',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: JSON.stringify({
                    title: 'Acme Invoice',
                    correspondent: 'Acme Corp',
                    documentType: 'Invoice',
                    tags: ['finance'],
                    customFields: [],
                    confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.8 },
                    evidence: 'Acme Corp Invoice',
                  }),
                  annotations: [],
                },
              ],
            },
          ],
          usage: { input_tokens: 55, output_tokens: 22, total_tokens: 77 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const result = await previewAiPrompt({
        db,
        sqlite,
        client: createMockPaperlessClient(),
        apiKey: 'sk-test-secret',
        apiStyle: 'responses',
        documentId: 'doc-responses',
        promptTemplate: 'Classify {{existing_tags}}',
      });

      expect(result).toMatchObject({
        ok: true,
        model: 'gpt-6-luna',
        apiStyle: 'responses',
        suggestions: {
          title: 'Acme Invoice',
          correspondent: 'Acme Corp',
          documentType: 'Invoice',
          tags: ['finance'],
        },
        usage: { promptTokens: 55, completionTokens: 22 },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('AC2: never exposes raw OCR text, assembled prompt, evidence quotes, or raw provider errors/secrets', async () => {
    const rawOcrSentinel = 'SENTINEL_RAW_OCR_SECRET_TEXT_9988';
    const unsavedPromptSentinel = 'SENTINEL_UNSAVED_PROMPT_TEMPLATE_7766';
    const apiKeySecret = 'sk-must-never-appear-in-preview-output';
    const privateHost = 'https://private-ai.internal.test/v1';

    seedDocument({ id: 'doc-ac2', paperlessId: 55, fullText: rawOcrSentinel });
    replaceCustomFieldPolicy(
      db,
      [{ fieldId: 7 }],
      [
        {
          id: 7,
          name: 'Due date',
          dataType: 'date',
          extraData: { selectOptions: [] },
          documentCount: 1,
        },
      ],
    );

    const successResult = await previewAiPrompt({
      db,
      sqlite,
      client: createMockPaperlessClient(),
      apiKey: apiKeySecret,
      baseURL: privateHost,
      documentId: 'doc-ac2',
      promptTemplate: unsavedPromptSentinel,
      extractCustomFields: true,
      providerFactory: async () => ({
        provider: 'openai',
        async extract() {
          return {
            response: {
              title: 'Clean Title',
              correspondent: 'Acme Corp',
              documentType: 'Invoice',
              tags: ['finance'],
              customFields: [
                {
                  fieldId: 7,
                  value: '2026-03-01',
                  confidence: 0.9,
                  evidence: rawOcrSentinel,
                },
              ],
              confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.9 },
              evidence: rawOcrSentinel,
            },
            usage: { promptTokens: 100, completionTokens: 25 },
          };
        },
      }),
    });

    const successJson = JSON.stringify(successResult);
    expect(successResult.ok).toBe(true);
    expect(successJson).not.toContain(rawOcrSentinel);
    expect(successJson).not.toContain(unsavedPromptSentinel);
    expect(successJson).not.toContain(apiKeySecret);
    expect(successJson).not.toContain('private-ai.internal.test');
    expect(successResult).not.toHaveProperty('evidence');
    expect(successResult).not.toHaveProperty('systemPrompt');
    expect(successResult).not.toHaveProperty('userPrompt');
    expect(successResult).not.toHaveProperty('fullText');

    const failureResult = await previewAiPrompt({
      db,
      sqlite,
      client: createMockPaperlessClient(),
      apiKey: apiKeySecret,
      baseURL: privateHost,
      documentId: 'doc-ac2',
      promptTemplate: unsavedPromptSentinel,
      providerFactory: async () => ({
        provider: 'openai',
        async extract() {
          throw Object.assign(
            new Error(
              `401 invalid key ${apiKeySecret} at ${privateHost} for ${rawOcrSentinel} and ${unsavedPromptSentinel}`,
            ),
            { status: 401 },
          );
        },
      }),
    });

    const failureJson = JSON.stringify(failureResult);
    expect(failureResult).toMatchObject({
      ok: false,
      category: 'authentication',
    });
    expect(failureJson).not.toContain(rawOcrSentinel);
    expect(failureJson).not.toContain(unsavedPromptSentinel);
    expect(failureJson).not.toContain(apiKeySecret);
    expect(failureJson).not.toContain('private-ai.internal.test');
  });

  it('AC3: reserves and reconciles AI budget and refuses cleanly when the monthly budget is exhausted', async () => {
    seedDocument({ id: 'doc-ac3', paperlessId: 88 });
    setAiConfig(db, {
      model: 'custom-local-model',
      customInputPricePerMTok: 10,
      customOutputPricePerMTok: 20,
      maxOutputTokens: 200,
    });
    updateAutomationSchedule(sqlite, {
      task: 'ai_processing',
      enabled: true,
      cadence: { kind: 'daily', hour: 3, minute: 0 },
      timezone: 'UTC',
      ai: { monthlyBudgetUsd: 0.05, maxDocumentsPerRun: 25 },
    });

    const extract = vi.fn(async () => ({
      response: {
        title: 'Invoice 88',
        correspondent: 'Acme Corp',
        documentType: 'Invoice',
        tags: ['finance'],
        customFields: [],
        confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.9 },
        evidence: 'Invoice 88',
      },
      usage: { promptTokens: 50, completionTokens: 25 },
    }));

    const first = await previewAiPrompt({
      db,
      sqlite,
      client: createMockPaperlessClient(),
      baseURL: 'http://localhost:11434/v1',
      apiStyle: 'chat',
      documentId: 'doc-ac3',
      promptTemplate: 'Classify document',
      providerFactory: async () => ({ provider: 'openai', extract }),
    });
    expect(first.ok).toBe(true);
    expect(extract).toHaveBeenCalledTimes(1);

    const reservations = sqlite
      .prepare(
        'SELECT schedule_id AS scheduleId, status, actual_cost_usd AS actualCostUsd FROM ai_budget_reservation',
      )
      .all() as Array<{ scheduleId: string; status: string; actualCostUsd: number }>;
    expect(reservations).toHaveLength(1);
    expect(reservations[0].scheduleId).toBe('automation-ai_processing');
    expect(reservations[0].status).toBe('reconciled');
    expect(reservations[0].actualCostUsd).toBeGreaterThan(0);

    // Exhaust the remaining monthly budget
    reserveAiBudget(sqlite, {
      dispatchIntentId: 'exhaust-intent',
      scheduleId: 'automation-ai_processing',
      requestKey: 'exhaust-key',
      ownerToken: 'exhaust-owner',
      model: 'custom-local-model',
      pricing: {
        inputPerToken: 0.0005,
        outputPerToken: 0.0005,
        cacheReadPerToken: null,
        cacheCreationPerToken: null,
      },
      promptTokens: 80,
      maxOutputTokens: 10,
      monthlyBudgetUsd: 0.05,
    });

    const refused = await previewAiPrompt({
      db,
      sqlite,
      client: createMockPaperlessClient(),
      baseURL: 'http://localhost:11434/v1',
      apiStyle: 'chat',
      documentId: 'doc-ac3',
      promptTemplate: 'Classify document',
      providerFactory: async () => ({ provider: 'openai', extract }),
    });

    expect(refused).toMatchObject({
      ok: false,
      category: 'budget_exceeded',
    });
    // Provider must NOT be called when budget is exhausted
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('settles billed usage or zero on provider failure when budget is active', async () => {
    seedDocument({ id: 'doc-settle', paperlessId: 89 });
    setAiConfig(db, {
      model: 'custom-local-model',
      customInputPricePerMTok: 10,
      customOutputPricePerMTok: 20,
      maxOutputTokens: 200,
    });
    updateAutomationSchedule(sqlite, {
      task: 'ai_processing',
      enabled: true,
      cadence: { kind: 'daily', hour: 3, minute: 0 },
      timezone: 'UTC',
      ai: { monthlyBudgetUsd: 1, maxDocumentsPerRun: 25 },
    });

    const billedErr = await previewAiPrompt({
      db,
      sqlite,
      client: createMockPaperlessClient(),
      baseURL: 'http://localhost:11434/v1',
      apiStyle: 'chat',
      documentId: 'doc-settle',
      promptTemplate: 'Classify document',
      providerFactory: async () => ({
        provider: 'openai',
        async extract() {
          throw new AiExtractionError('max_tokens', 'Truncated', undefined, undefined, {
            promptTokens: 30,
            completionTokens: 20,
          });
        },
      }),
    });
    expect(billedErr).toMatchObject({ ok: false, category: 'invalid_response' });

    const authErr = await previewAiPrompt({
      db,
      sqlite,
      client: createMockPaperlessClient(),
      baseURL: 'http://localhost:11434/v1',
      apiStyle: 'chat',
      documentId: 'doc-settle',
      promptTemplate: 'Classify document',
      providerFactory: async () => ({
        provider: 'openai',
        async extract() {
          throw Object.assign(new Error('Unauthorized'), { status: 401 });
        },
      }),
    });
    expect(authErr).toMatchObject({ ok: false, category: 'authentication' });

    const rows = sqlite
      .prepare(
        'SELECT status, actual_cost_usd AS actualCostUsd FROM ai_budget_reservation ORDER BY rowid',
      )
      .all() as Array<{ status: string; actualCostUsd: number }>;
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe('reconciled');
    expect(rows[0].actualCostUsd).toBeGreaterThan(0);
    expect(rows[1].status).toBe('reconciled');
    expect(rows[1].actualCostUsd).toBe(0);
  });

  it('rejects missing documents, documents without OCR text, and invalid YAML tag alias maps', async () => {
    seedDocument({ id: 'doc-no-ocr', paperlessId: 90, fullText: null });
    seedDocument({ id: 'doc-valid', paperlessId: 91 });

    await expect(
      previewAiPrompt({
        db,
        sqlite,
        client: createMockPaperlessClient(),
        apiKey: 'sk-test',
        documentId: 'missing-doc',
        promptTemplate: 'Classify',
      }),
    ).rejects.toThrow(PromptPreviewDocumentNotFoundError);

    await expect(
      previewAiPrompt({
        db,
        sqlite,
        client: createMockPaperlessClient(),
        apiKey: 'sk-test',
        documentId: 'doc-no-ocr',
        promptTemplate: 'Classify',
      }),
    ).rejects.toThrow(PromptPreviewNoContentError);

    await expect(
      previewAiPrompt({
        db,
        sqlite,
        client: createMockPaperlessClient(),
        apiKey: 'sk-test',
        documentId: 'doc-valid',
        promptTemplate: 'Classify',
        tagAliasMap: 'not_a_list: true',
      }),
    ).rejects.toThrow(PromptPreviewValidationError);
  });

  it('includes normalized current and suggested document dates and honors extractCreated=false and custom prompts without dates', async () => {
    db.insert(document)
      .values({
        id: 'doc-dated',
        paperlessId: 120,
        title: 'Invoice_120.pdf',
        correspondent: 'Old Vendor',
        documentType: 'Receipt',
        tagsJson: '["legacy"]',
        createdDate: '2024-01-01T00:00:00Z',
        customFieldsJson: '[]',
        processingStatus: 'completed',
        syncedAt: '2026-01-01T00:00:00Z',
      })
      .run();
    db.insert(documentContent)
      .values({
        documentId: 'doc-dated',
        fullText: 'Acme Corp Invoice dated 15 Mar 2024',
        normalizedText: 'acme corp invoice dated 15 mar 2024',
        wordCount: 7,
        contentHash: 'hash-dated',
      })
      .run();

    const enabled = await previewAiPrompt({
      db,
      sqlite,
      client: createMockPaperlessClient(),
      apiKey: 'sk-test',
      documentId: 'doc-dated',
      promptTemplate: 'Extract title and date',
      confidenceThresholdCreated: 0.9,
      providerFactory: async () => ({
        provider: 'openai',
        async extract() {
          return {
            response: {
              title: 'Acme Invoice',
              correspondent: 'Acme Corp',
              documentType: 'Invoice',
              tags: ['finance'],
              created: '2024-03-15',
              customFields: [],
              confidence: {
                title: 0.95,
                correspondent: 0.95,
                documentType: 0.95,
                tags: 0.95,
                created: 0.75,
              },
              evidence: 'dated 15 Mar 2024',
            },
            usage: { promptTokens: 50, completionTokens: 20 },
          };
        },
      }),
    });

    expect(enabled.ok).toBe(true);
    if (enabled.ok) {
      expect(enabled.document.created).toBe('2024-01-01');
      expect(enabled.suggestions.created).toBe('2024-03-15');
      expect(enabled.confidence.created).toBe(0.75);
      expect(enabled.gates.fieldsFailing).toContain('created');
    }

    const disabled = await previewAiPrompt({
      db,
      sqlite,
      client: createMockPaperlessClient(),
      apiKey: 'sk-test',
      documentId: 'doc-dated',
      promptTemplate: 'Extract title only',
      extractCreated: false,
      providerFactory: async () => ({
        provider: 'openai',
        async extract() {
          return {
            response: {
              title: 'Acme Invoice',
              correspondent: 'Acme Corp',
              documentType: 'Invoice',
              tags: [],
              created: '2024-03-15',
              customFields: [],
              confidence: {
                title: 0.95,
                correspondent: 0.95,
                documentType: 0.95,
                tags: 0.95,
                created: 0.95,
              },
              evidence: 'Acme',
            },
            usage: { promptTokens: 50, completionTokens: 20 },
          };
        },
      }),
    });

    expect(disabled.ok).toBe(true);
    if (disabled.ok) {
      expect(disabled.suggestions.created).toBeNull();
      expect(disabled.confidence).not.toHaveProperty('created');
    }

    // Saved custom prompt response that never asks for or returns created
    const legacyPrompt = await previewAiPrompt({
      db,
      sqlite,
      client: createMockPaperlessClient(),
      apiKey: 'sk-test',
      documentId: 'doc-dated',
      promptTemplate: 'Legacy custom prompt mentioning only title and correspondent',
      providerFactory: async () => ({
        provider: 'openai',
        async extract() {
          return {
            response: {
              title: 'Acme Invoice',
              correspondent: 'Acme Corp',
              documentType: 'Invoice',
              tags: [],
              confidence: { title: 0.95, correspondent: 0.95, documentType: 0.95, tags: 0.95 },
              evidence: 'Acme',
            },
            usage: { promptTokens: 40, completionTokens: 15 },
          };
        },
      }),
    });

    expect(legacyPrompt.ok).toBe(true);
    if (legacyPrompt.ok) {
      expect(legacyPrompt.suggestions.created).toBeNull();
      expect(legacyPrompt.confidence).not.toHaveProperty('created');
    }
  });
});
