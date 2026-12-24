import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDatabaseWithHandle, type AppDatabase } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { type PaperlessClient } from '../../paperless/client.js';
import { appConfig } from '../../schema/sqlite/app.js';
import { document, documentContent } from '../../schema/sqlite/documents.js';
import { aiProcessingResult } from '../../schema/sqlite/ai-processing.js';
import { replaceCustomFieldPolicy } from '../custom-field-policy.js';
import {
  buildProcessDocumentOptions,
  estimateUsageCost,
  extractFailureDetails,
  fetchExtractionReferenceData,
  normalizeExtractionConfidence,
  normalizeExtractionSuggestions,
  runDocumentExtraction,
} from '../extraction-pipeline.js';
import { computeAiAverageConfidence, parseAiConfidence } from '../result-filters.js';
import {
  AiExtractionError,
  type AiExtractionRequest,
  type AiExtractionResult,
  type AiProviderInterface,
} from '../providers/types.js';
import { DEFAULT_AI_CONFIG, type AiConfig } from '../types.js';

vi.mock('../../telemetry/spans.js', () => ({
  withSpan: vi
    .fn()
    .mockImplementation((_name, _attrs, fn) =>
      fn({ setAttribute: vi.fn(), setAttributes: vi.fn() }),
    ),
}));

vi.mock('../../telemetry/metrics.js', () => ({
  aiDocumentsTotal: vi.fn(() => ({ add: vi.fn() })),
  aiTokensTotal: vi.fn(() => ({ add: vi.fn() })),
  aiRunsTotal: vi.fn(() => ({ add: vi.fn() })),
  aiBatchDuration: vi.fn(() => ({ record: vi.fn() })),
  aiDocumentDuration: vi.fn(() => ({ record: vi.fn() })),
}));

const { processBatch } = await import('../batch.js');
const { reprocessSingleResult } = await import('../reprocess.js');

function createReferenceClient(): PaperlessClient {
  return {
    getCorrespondents: vi.fn().mockResolvedValue([
      { id: 1, name: 'Acme Corp', slug: 'acme-corp', matchingAlgorithm: 0 },
      { id: 2, name: 'Northwind', slug: 'northwind', matchingAlgorithm: 0 },
    ]),
    getDocumentTypes: vi
      .fn()
      .mockResolvedValue([{ id: 10, name: 'Invoice', slug: 'invoice', matchingAlgorithm: 0 }]),
    getTags: vi.fn().mockResolvedValue([
      { id: 20, name: 'finance', slug: 'finance', color: '#000' },
      { id: 21, name: 'tax', slug: 'tax', color: '#111' },
    ]),
    getCustomFields: vi.fn().mockResolvedValue([
      {
        id: 7,
        name: 'Due date',
        dataType: 'date',
        extraData: { selectOptions: [] },
        documentCount: 1,
      },
      {
        id: 8,
        name: 'Unselected field',
        dataType: 'string',
        extraData: { selectOptions: [] },
        documentCount: 1,
      },
    ]),
  } as unknown as PaperlessClient;
}

describe('ai extraction pipeline helpers and batch/reprocess parity', () => {
  let db: AppDatabase;
  let sqlite: ReturnType<typeof createDatabaseWithHandle>['sqlite'];

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    sqlite = handle.sqlite;
    await migrateDatabase(handle.sqlite);
  });

  afterEach(() => {
    sqlite.close();
  });

  function seedModelPricing(model: string) {
    db.insert(appConfig)
      .values({
        key: 'ai.modelPricingCache',
        value: JSON.stringify({
          [model]: {
            inputPerToken: 0.000002,
            outputPerToken: 0.000005,
            cacheReadPerToken: 0.0000005,
            cacheCreationPerToken: null,
          },
        }),
        updatedAt: '2026-01-01T00:00:00Z',
      })
      .run();
  }

  it('fetches Paperless reference data only for enabled toggles and resolves custom field policy', async () => {
    const client = createReferenceClient();
    replaceCustomFieldPolicy(
      db,
      [{ fieldId: 7, guidance: 'Use the payment due date.' }],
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

    const disabled = await fetchExtractionReferenceData(db, client, {
      includeCorrespondents: false,
      includeDocumentTypes: false,
      includeTags: false,
      extractCustomFields: false,
    });
    expect(disabled).toEqual({
      correspondentNames: [],
      documentTypeNames: [],
      tagNames: [],
      customFields: [],
    });
    expect(client.getCorrespondents).not.toHaveBeenCalled();
    expect(client.getDocumentTypes).not.toHaveBeenCalled();
    expect(client.getTags).not.toHaveBeenCalled();
    expect(client.getCustomFields).not.toHaveBeenCalled();

    const enabled = await fetchExtractionReferenceData(db, client, {
      includeCorrespondents: true,
      includeDocumentTypes: true,
      includeTags: true,
      extractCustomFields: true,
    });
    expect(enabled.correspondentNames).toEqual(['Acme Corp', 'Northwind']);
    expect(enabled.documentTypeNames).toEqual(['Invoice']);
    expect(enabled.tagNames).toEqual(['finance', 'tax']);
    expect(enabled.customFields).toEqual([
      {
        id: 7,
        name: 'Due date',
        dataType: 'date',
        extraData: { selectOptions: [] },
        documentCount: 1,
        guidance: 'Use the payment due date.',
      },
    ]);
  });

  it('wires config, reference data, and optional budget into extraction', async () => {
    const provider: AiProviderInterface = {
      provider: 'openai',
      extract: vi.fn().mockResolvedValue({
        response: {
          title: 'Invoice',
          correspondent: 'Acme Corp',
          documentType: 'Invoice',
          tags: ['finance'],
          confidence: { title: 0.9, correspondent: 0.8, documentType: 0.9, tags: 0.7 },
          evidence: 'Acme header',
        },
        usage: { promptTokens: 10, completionTokens: 5 },
      }),
    };
    const requestBudget = {
      reserve: vi.fn(async () => ({ id: 'res-1' })),
      reconcile: vi.fn(async () => undefined),
      settleFailure: vi.fn(async () => undefined),
    };
    const config: AiConfig = {
      ...DEFAULT_AI_CONFIG,
      reasoningEffort: 'high',
      maxOutputTokens: 750,
      maxContentLength: 500,
      tagAliasesEnabled: true,
      tagAliasMap: 'aliases:\n  billing: finance\n',
      extractCustomFields: true,
    };
    const referenceData = {
      correspondentNames: ['Acme Corp'],
      documentTypeNames: ['Invoice'],
      tagNames: ['finance'],
      customFields: [
        {
          id: 7,
          name: 'Due date',
          dataType: 'date' as const,
          extraData: { selectOptions: [] },
          documentCount: 1,
          guidance: 'Use YYYY-MM-DD.',
        },
      ],
    };

    const built = buildProcessDocumentOptions({
      provider,
      documentTitle: 'Test doc',
      documentContent: 'Test body',
      referenceData,
      config,
      budgetRequestKey: 'doc-1:1',
      requestBudget,
    });
    expect(built).toMatchObject({
      existingCorrespondents: ['Acme Corp'],
      existingDocumentTypes: ['Invoice'],
      existingTags: ['finance'],
      reasoningEffort: 'high',
      maxOutputTokens: 750,
      maxContentLength: 500,
      tagAliasesEnabled: true,
      extractCustomFields: true,
      budgetRequestKey: 'doc-1:1',
    });

    await runDocumentExtraction({
      provider,
      documentTitle: 'Test doc',
      documentContent: 'Test body',
      referenceData,
      config,
      budgetRequestKey: 'doc-1:1',
      requestBudget,
    });
    expect(requestBudget.reserve).toHaveBeenCalledTimes(1);
    expect(requestBudget.reconcile).toHaveBeenCalledWith(
      { id: 'res-1' },
      {
        promptTokens: 10,
        completionTokens: 5,
      },
    );
    expect(provider.extract).toHaveBeenCalledWith(
      expect.objectContaining({
        reasoningEffort: 'high',
        maxOutputTokens: 750,
      }),
    );
  });

  it('normalizes suggestions and gates custom field normalization by extractCustomFields', () => {
    const response = {
      title: '  unknown  ',
      correspondent: '  Acme Corp  ',
      documentType: '   ',
      tags: [' finance ', 'FINANCE', 'unknown', ' tax ', ''],
      customFields: [
        {
          fieldId: 7,
          value: '2026-04-01',
          confidence: 0.95,
          evidence: 'Due on 2026-04-01',
        },
        {
          fieldId: 7,
          value: '2026-04-02',
          confidence: 0.5,
          evidence: 'Duplicate field',
        },
      ],
      confidence: { title: 0.1, correspondent: 0.9, documentType: 0.1, tags: 0.8 },
      evidence: 'Sample evidence',
    };
    const customFields = [
      {
        id: 7,
        name: 'Due date',
        dataType: 'date' as const,
        extraData: { selectOptions: [] },
        documentCount: 1,
      },
    ];

    expect(
      normalizeExtractionSuggestions(response, { extractCustomFields: false, customFields }),
    ).toEqual({
      title: null,
      correspondent: 'Acme Corp',
      documentType: null,
      tags: ['finance', 'tax'],
      created: null,
      customFields: [],
    });

    expect(
      normalizeExtractionSuggestions(response, { extractCustomFields: true, customFields }),
    ).toEqual({
      title: null,
      correspondent: 'Acme Corp',
      documentType: null,
      tags: ['finance', 'tax'],
      created: null,
      customFields: [
        {
          fieldId: 7,
          fieldName: 'Due date',
          value: '2026-04-01',
          confidence: 0.95,
          evidence: 'Due on 2026-04-01',
        },
      ],
    });
  });

  it('computes usage cost and extracts failure details consistently', () => {
    const model = DEFAULT_AI_CONFIG.model;
    expect(estimateUsageCost(db, model, { promptTokens: 3000, completionTokens: 50 })).toBeNull();

    seedModelPricing(model);
    expect(estimateUsageCost(db, model, undefined)).toBeNull();
    expect(
      estimateUsageCost(db, model, {
        promptTokens: 3000,
        completionTokens: 50,
        cachedTokens: 2000,
      }),
    ).toBeCloseTo(0.00325, 12);

    const aiErr = new AiExtractionError('schema_mismatch', 'Invalid JSON', 'req-1', undefined, {
      promptTokens: 3000,
      completionTokens: 50,
      cachedTokens: 2000,
    });
    const aiDetails = extractFailureDetails(db, model, aiErr);
    expect(aiDetails.failureType).toBe('schema_mismatch');
    expect(aiDetails.errorMessage).toBe('[schema_mismatch] Invalid JSON');
    expect(aiDetails.usage).toEqual(aiErr.usage);
    expect(aiDetails.estimatedCostUsd).toBeCloseTo(0.00325, 12);

    const genericDetails = extractFailureDetails(db, model, new Error('Socket closed'));
    expect(genericDetails).toEqual({
      failureType: null,
      errorMessage: 'Socket closed',
      usage: undefined,
      estimatedCostUsd: null,
    });
  });

  it('produces identical requests, normalized suggestions, and usage pricing across batch and reprocess', async () => {
    const model = DEFAULT_AI_CONFIG.model;
    seedModelPricing(model);
    replaceCustomFieldPolicy(
      db,
      [{ fieldId: 7, guidance: 'Extract ISO due date.' }],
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

    db.insert(document)
      .values([
        {
          id: 'doc-batch',
          paperlessId: 101,
          title: 'Monthly Utility Bill',
          correspondent: 'Old Vendor',
          documentType: 'Receipt',
          tagsJson: '["legacy"]',
          customFieldsJson: '[]',
          processingStatus: 'completed',
          syncedAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'doc-reprocess',
          paperlessId: 102,
          title: 'Monthly Utility Bill',
          correspondent: 'Old Vendor',
          documentType: 'Receipt',
          tagsJson: '["legacy"]',
          customFieldsJson: '[]',
          processingStatus: 'completed',
          syncedAt: '2026-01-01T00:00:00Z',
        },
      ])
      .run();

    db.insert(documentContent)
      .values([
        {
          documentId: 'doc-batch',
          fullText: 'Acme Corp invoice due 2026-05-15 for finance review.',
          contentHash: 'hash-a',
        },
        {
          documentId: 'doc-reprocess',
          fullText: 'Acme Corp invoice due 2026-05-15 for finance review.',
          contentHash: 'hash-b',
        },
      ])
      .run();

    db.insert(aiProcessingResult)
      .values({
        id: 'res-reprocess',
        documentId: 'doc-reprocess',
        paperlessId: 102,
        provider: 'openai',
        model,
        appliedStatus: 'failed',
        createdAt: '2026-01-01T00:00:00Z',
      })
      .run();

    const config: AiConfig = {
      ...DEFAULT_AI_CONFIG,
      rateDelayMs: 0,
      includeCorrespondents: true,
      includeDocumentTypes: true,
      includeTags: true,
      extractCustomFields: true,
      reasoningEffort: 'medium',
      maxOutputTokens: 900,
    };

    const requests: AiExtractionRequest[] = [];
    const extractionResult: AiExtractionResult = {
      response: {
        title: '  Acme Utility Invoice  ',
        correspondent: '  Acme Corp ',
        documentType: ' unknown ',
        tags: [' Finance ', 'finance', 'unknown', ' Tax '],
        customFields: [
          {
            fieldId: 7,
            value: '2026-05-15',
            confidence: 0.92,
            evidence: 'due 2026-05-15',
          },
          {
            fieldId: 8,
            value: 'ignored-unselected',
            confidence: 0.9,
            evidence: 'unselected',
          },
        ],
        confidence: { title: 0.9, correspondent: 0.95, documentType: 0.2, tags: 0.85 },
        evidence: 'Acme Corp invoice due 2026-05-15',
      },
      usage: {
        promptTokens: 3000,
        completionTokens: 50,
        cachedTokens: 2000,
      },
    };

    const provider: AiProviderInterface = {
      provider: 'openai',
      extract: vi.fn(async (req) => {
        requests.push(req);
        return extractionResult;
      }),
    };

    await processBatch(db, {
      provider,
      client: createReferenceClient(),
      config,
      documentIds: ['doc-batch'],
    });

    await reprocessSingleResult(db, 'res-reprocess', {
      provider,
      client: createReferenceClient(),
      config,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(requests[1]);

    const batchRow = db
      .select()
      .from(aiProcessingResult)
      .where(eq(aiProcessingResult.documentId, 'doc-batch'))
      .get()!;
    const reprocessRow = db
      .select()
      .from(aiProcessingResult)
      .where(eq(aiProcessingResult.documentId, 'doc-reprocess'))
      .get()!;

    const parityFields = (row: typeof batchRow) => ({
      model: row.model,
      suggestedTitle: row.suggestedTitle,
      suggestedCorrespondent: row.suggestedCorrespondent,
      suggestedDocumentType: row.suggestedDocumentType,
      suggestedTagsJson: row.suggestedTagsJson,
      suggestedCustomFieldsJson: row.suggestedCustomFieldsJson,
      promptTokens: row.promptTokens,
      completionTokens: row.completionTokens,
      estimatedCostUsd: row.estimatedCostUsd,
      appliedStatus: row.appliedStatus,
    });

    expect(parityFields(batchRow)).toEqual(parityFields(reprocessRow));
    expect(batchRow.suggestedTitle).toBe('Acme Utility Invoice');
    expect(batchRow.suggestedDocumentType).toBeNull();
    expect(JSON.parse(batchRow.suggestedTagsJson!)).toEqual(['Finance', 'Tax']);
    expect(JSON.parse(batchRow.suggestedCustomFieldsJson!)).toEqual([
      {
        fieldId: 7,
        fieldName: 'Due date',
        value: '2026-05-15',
        confidence: 0.92,
        evidence: 'due 2026-05-15',
      },
    ]);
    expect(batchRow.estimatedCostUsd).toBeCloseTo(0.00325, 12);

    // Also verify parity on failure with billed usage
    const billedError = new AiExtractionError(
      'max_tokens',
      'Token limit reached',
      undefined,
      undefined,
      { promptTokens: 3000, completionTokens: 50, cachedTokens: 2000 },
    );
    const failingProvider: AiProviderInterface = {
      provider: 'openai',
      extract: vi.fn().mockRejectedValue(billedError),
    };

    await processBatch(db, {
      provider: failingProvider,
      client: createReferenceClient(),
      config,
      documentIds: ['doc-batch'],
    });
    await expect(
      reprocessSingleResult(db, 'res-reprocess', {
        provider: failingProvider,
        client: createReferenceClient(),
        config,
      }),
    ).rejects.toBe(billedError);

    const failedBatchRow = db
      .select()
      .from(aiProcessingResult)
      .where(eq(aiProcessingResult.documentId, 'doc-batch'))
      .get()!;
    const failedReprocessRow = db
      .select()
      .from(aiProcessingResult)
      .where(eq(aiProcessingResult.documentId, 'doc-reprocess'))
      .get()!;

    expect({
      appliedStatus: failedBatchRow.appliedStatus,
      failureType: failedBatchRow.failureType,
      errorMessage: failedBatchRow.errorMessage,
      promptTokens: failedBatchRow.promptTokens,
      completionTokens: failedBatchRow.completionTokens,
      estimatedCostUsd: failedBatchRow.estimatedCostUsd,
    }).toEqual({
      appliedStatus: failedReprocessRow.appliedStatus,
      failureType: failedReprocessRow.failureType,
      errorMessage: failedReprocessRow.errorMessage,
      promptTokens: failedReprocessRow.promptTokens,
      completionTokens: failedReprocessRow.completionTokens,
      estimatedCostUsd: failedReprocessRow.estimatedCostUsd,
    });
    expect(failedBatchRow.estimatedCostUsd).toBeCloseTo(0.00325, 12);
  });

  it('extracts validated calendar dates when enabled, coerces invalid dates to null, and suppresses dates when disabled', async () => {
    const valid = normalizeExtractionSuggestions(
      {
        title: 'Invoice',
        correspondent: 'Acme',
        documentType: 'Invoice',
        tags: ['finance'],
        created: '2024-02-29',
        confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.8, created: 0.95 },
        evidence: 'Date: 29 Feb 2024',
      },
      { extractCustomFields: false, customFields: [], extractCreated: true },
    );
    expect(valid.created).toBe('2024-02-29');

    const invalid = normalizeExtractionSuggestions(
      {
        title: 'Invoice',
        correspondent: 'Acme',
        documentType: 'Invoice',
        tags: [],
        created: '2026-02-29',
        confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.8, created: 0.9 },
        evidence: 'Bad leap day',
      },
      { extractCustomFields: false, customFields: [], extractCreated: true },
    );
    expect(invalid.created).toBeNull();

    const disabled = normalizeExtractionSuggestions(
      {
        title: 'Invoice',
        correspondent: 'Acme',
        documentType: 'Invoice',
        tags: [],
        created: '2024-03-15',
        confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.8, created: 0.9 },
        evidence: 'Date: 15 Mar 2024',
      },
      { extractCustomFields: false, customFields: [], extractCreated: false },
    );
    expect(disabled.created).toBeNull();

    // Saved custom prompt that omits created entirely
    const legacyCustomPrompt = normalizeExtractionSuggestions(
      {
        title: 'Invoice',
        correspondent: 'Acme',
        documentType: 'Invoice',
        tags: [],
        confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.8 },
        evidence: 'Legacy prompt',
      },
      { extractCustomFields: false, customFields: [], extractCreated: true },
    );
    expect(legacyCustomPrompt.created).toBeNull();
  });

  it('omits confidence.created when extractCreated is false or omitted by a custom prompt so 4-field confidence is not diluted', async () => {
    // Unit-level helper verification
    expect(
      normalizeExtractionConfidence(
        { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.9, created: 0 },
        { extractCreated: false },
      ),
    ).toEqual({ title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.9 });

    expect(
      normalizeExtractionConfidence(
        { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.9 },
        { extractCreated: true },
      ),
    ).toEqual({ title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.9 });

    // End-to-end batch and reprocess persistence verification
    db.insert(document)
      .values([
        {
          id: 'doc-disabled-date',
          paperlessId: 301,
          title: 'Disabled Date Doc',
          createdDate: '2024-01-01',
          processingStatus: 'completed',
          syncedAt: '2026-01-01T00:00:00Z',
        },
        {
          id: 'doc-custom-prompt',
          paperlessId: 302,
          title: 'Custom Prompt Doc',
          createdDate: '2024-01-01',
          processingStatus: 'completed',
          syncedAt: '2026-01-01T00:00:00Z',
        },
      ])
      .run();
    db.insert(documentContent)
      .values([
        {
          documentId: 'doc-disabled-date',
          fullText: 'Acme Invoice 2024-03-15',
          normalizedText: 'acme invoice 2024-03-15',
          wordCount: 3,
          contentHash: 'hash-disabled-date',
        },
        {
          documentId: 'doc-custom-prompt',
          fullText: 'Acme Invoice without date instruction',
          normalizedText: 'acme invoice without date instruction',
          wordCount: 5,
          contentHash: 'hash-custom-prompt',
        },
      ])
      .run();

    const createClient = (): PaperlessClient =>
      ({
        getCorrespondents: vi.fn().mockResolvedValue([]),
        getDocumentTypes: vi.fn().mockResolvedValue([]),
        getTags: vi.fn().mockResolvedValue([]),
        getCustomFields: vi.fn().mockResolvedValue([]),
      }) as unknown as PaperlessClient;

    // 1. extractCreated === false: model returned confidence.created = 0, must NOT dilute 4-field average
    await processBatch(db, {
      provider: {
        provider: 'openai',
        extract: vi.fn().mockResolvedValue({
          response: {
            title: 'Acme Invoice',
            correspondent: 'Acme',
            documentType: 'Invoice',
            tags: ['finance'],
            created: '2024-03-15',
            confidence: {
              title: 0.9,
              correspondent: 0.9,
              documentType: 0.9,
              tags: 0.9,
              created: 0,
            },
            evidence: 'Acme',
          },
          usage: { promptTokens: 50, completionTokens: 20 },
        }),
      },
      client: createClient(),
      config: { ...DEFAULT_AI_CONFIG, extractCreated: false },
      documentIds: ['doc-disabled-date'],
    });

    const disabledRow = db
      .select()
      .from(aiProcessingResult)
      .where(eq(aiProcessingResult.documentId, 'doc-disabled-date'))
      .get()!;
    expect(disabledRow.suggestedCreated).toBeNull();
    expect(JSON.parse(disabledRow.confidenceJson!)).toEqual({
      title: 0.9,
      correspondent: 0.9,
      documentType: 0.9,
      tags: 0.9,
    });
    expect(computeAiAverageConfidence(parseAiConfidence(disabledRow.confidenceJson))).toBeCloseTo(
      0.9,
      6,
    );

    // 2. Saved custom prompt omits created & confidence.created: must NOT dilute 4-field average
    await processBatch(db, {
      provider: {
        provider: 'openai',
        extract: vi.fn().mockResolvedValue({
          response: {
            title: 'Acme Invoice',
            correspondent: 'Acme',
            documentType: 'Invoice',
            tags: ['finance'],
            confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.9 },
            evidence: 'Acme',
          },
          usage: { promptTokens: 50, completionTokens: 20 },
        }),
      },
      client: createClient(),
      config: { ...DEFAULT_AI_CONFIG, extractCreated: true },
      documentIds: ['doc-custom-prompt'],
    });

    const customRow = db
      .select()
      .from(aiProcessingResult)
      .where(eq(aiProcessingResult.documentId, 'doc-custom-prompt'))
      .get()!;
    expect(customRow.suggestedCreated).toBeNull();
    expect(JSON.parse(customRow.confidenceJson!)).toEqual({
      title: 0.9,
      correspondent: 0.9,
      documentType: 0.9,
      tags: 0.9,
    });
    expect(computeAiAverageConfidence(parseAiConfidence(customRow.confidenceJson))).toBeCloseTo(
      0.9,
      6,
    );
  });
});
