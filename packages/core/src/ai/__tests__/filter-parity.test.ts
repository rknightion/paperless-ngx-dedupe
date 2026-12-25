import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabaseWithHandle, type AppDatabase } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { type PaperlessClient } from '../../paperless/client.js';
import { aiProcessingResult } from '../../schema/sqlite/ai-processing.js';
import { document } from '../../schema/sqlite/documents.js';
import { getAiResultGroups } from '../grouping.js';
import { computeApplyPreflight } from '../preflight.js';
import { type AiResultFilters, getAiResults, listAiReviewInbox } from '../queries.js';
import { computeAiAverageConfidence, parseAiConfidence } from '../result-filters.js';
import { resolveProcessScope, resolveResultIdsForApplyScope } from '../scopes.js';

function createMockClient(): PaperlessClient {
  return {
    getCorrespondents: vi.fn().mockResolvedValue([]),
    getDocumentTypes: vi.fn().mockResolvedValue([]),
    getTags: vi.fn().mockResolvedValue([]),
  } as unknown as PaperlessClient;
}

function seedChangedOnlyFixtures(db: AppDatabase) {
  db.insert(document)
    .values([
      {
        id: 'doc-title',
        paperlessId: 1,
        title: 'Title change doc',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'doc-cf',
        paperlessId: 2,
        title: 'Custom field change doc',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'doc-corr',
        paperlessId: 3,
        title: 'Correspondent change doc',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'doc-unchanged',
        paperlessId: 4,
        title: 'Unchanged doc',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      },
    ])
    .run();

  db.insert(aiProcessingResult)
    .values([
      {
        id: 'res-title',
        documentId: 'doc-title',
        paperlessId: 1,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        currentTitle: 'Old Title',
        suggestedTitle: 'New Title',
        currentCorrespondent: 'Acme',
        suggestedCorrespondent: 'Acme',
        currentDocumentType: 'Invoice',
        suggestedDocumentType: 'Invoice',
        currentTagsJson: '["tax"]',
        suggestedTagsJson: '["tax"]',
        suggestedCustomFieldsJson: '[]',
        confidenceJson: '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'res-cf',
        documentId: 'doc-cf',
        paperlessId: 2,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        currentTitle: 'Same Title',
        suggestedTitle: 'Same Title',
        currentCorrespondent: 'Acme',
        suggestedCorrespondent: 'Acme',
        currentDocumentType: 'Invoice',
        suggestedDocumentType: 'Invoice',
        currentTagsJson: '["tax"]',
        suggestedTagsJson: '["tax"]',
        suggestedCustomFieldsJson: JSON.stringify([
          { fieldId: 1, fieldName: 'Amount', value: '42.00', confidence: 0.9 },
        ]),
        confidenceJson: '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-02T00:00:00Z',
      },
      {
        id: 'res-corr',
        documentId: 'doc-corr',
        paperlessId: 3,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        currentTitle: 'Same Title',
        suggestedTitle: 'Same Title',
        currentCorrespondent: null,
        suggestedCorrespondent: 'Beta Corp',
        currentDocumentType: 'Receipt',
        suggestedDocumentType: 'Receipt',
        currentTagsJson: '[]',
        suggestedTagsJson: '[]',
        suggestedCustomFieldsJson: '[]',
        confidenceJson: '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-03T00:00:00Z',
      },
      {
        id: 'res-unchanged',
        documentId: 'doc-unchanged',
        paperlessId: 4,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        currentTitle: 'Same Title',
        suggestedTitle: 'Same Title',
        currentCorrespondent: 'Acme',
        suggestedCorrespondent: 'Acme',
        currentDocumentType: 'Invoice',
        suggestedDocumentType: 'Invoice',
        currentTagsJson: '["tax"]',
        suggestedTagsJson: '["tax"]',
        suggestedCustomFieldsJson: '[]',
        confidenceJson: '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-04T00:00:00Z',
      },
    ])
    .run();
}

function seedConfidenceFixtures(db: AppDatabase) {
  db.insert(document)
    .values([
      {
        id: 'doc-high',
        paperlessId: 10,
        title: 'Full high confidence',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'doc-legacy-partial',
        paperlessId: 11,
        title: 'Legacy missing title confidence',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'doc-title-only-conf',
        paperlessId: 12,
        title: 'Partial title-only confidence',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'doc-null-conf',
        paperlessId: 13,
        title: 'Null confidence',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      },
    ])
    .run();

  db.insert(aiProcessingResult)
    .values([
      {
        id: 'res-high',
        documentId: 'doc-high',
        paperlessId: 10,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCorrespondent: 'Vendor A',
        confidenceJson: '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      },
      {
        id: 'res-legacy-partial',
        documentId: 'doc-legacy-partial',
        paperlessId: 11,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCorrespondent: 'Vendor B',
        // Missing title -> 0 in inbox formula: (0 + 0.9 + 0.95 + 0.85) / 4 = 0.675 (medium)
        confidenceJson: '{"correspondent":0.9,"documentType":0.95,"tags":0.85}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-02T00:00:00Z',
      },
      {
        id: 'res-title-only-conf',
        documentId: 'doc-title-only-conf',
        paperlessId: 12,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedTitle: 'Updated Title',
        // (0.75 + 0 + 0 + 0) / 4 = 0.1875 (low)
        confidenceJson: '{"title":0.75,"correspondent":0,"documentType":0,"tags":0}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-03T00:00:00Z',
      },
      {
        id: 'res-null-conf',
        documentId: 'doc-null-conf',
        paperlessId: 13,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCorrespondent: 'Vendor C',
        confidenceJson: null,
        appliedStatus: 'pending_review',
        createdAt: '2024-01-04T00:00:00Z',
      },
    ])
    .run();
}

describe('AI filter and confidence parity across views and actions', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  it('includes title-only and custom-field-only changes across inbox, list, groups, scoped actions, and preflight', async () => {
    seedChangedOnlyFixtures(db);

    const expectedIds = ['res-cf', 'res-corr', 'res-title'];
    const expectedDocIds = ['doc-cf', 'doc-corr', 'doc-title'];
    const filters: AiResultFilters = { changedOnly: true };

    const inbox = listAiReviewInbox(db, { queue: 'review', changedOnly: true, limit: 20 });
    expect(inbox.items.map((item) => item.id).sort()).toEqual(expectedIds);

    const offsetList = getAiResults(db, filters, 20, 0);
    expect(offsetList.items.map((item) => item.id).sort()).toEqual(expectedIds);

    const grouped = getAiResultGroups(db, 'suggestedCorrespondent', filters);
    const groupedIds = grouped.groups.flatMap((group) => group.resultIds).sort();
    expect(groupedIds).toEqual(expectedIds);

    const applyScopeIds = resolveResultIdsForApplyScope(db, {
      type: 'current_filter',
      filters,
    }).sort();
    expect(applyScopeIds).toEqual(expectedIds);

    const processScope = resolveProcessScope(db, { type: 'current_filter', filters });
    expect(processScope.documentIds?.slice().sort()).toEqual(expectedDocIds);

    const preflight = await computeApplyPreflight(
      db,
      createMockClient(),
      { type: 'current_filter', filters },
      {
        fields: ['title', 'correspondent', 'customFields'],
        allowClearing: false,
        createMissingEntities: true,
      },
    );
    expect(preflight.totalDocuments).toBe(3);
  });

  it('uses the 4-field inbox confidence formula (missing = 0) across list, groups, scoped actions, and preflight', async () => {
    seedConfidenceFixtures(db);

    const inbox = listAiReviewInbox(db, { queue: 'review', limit: 20 });
    expect(inbox.items.map((item) => item.id)).toEqual([
      'res-high',
      'res-legacy-partial',
      'res-title-only-conf',
      'res-null-conf',
    ]);

    const offsetSorted = getAiResults(db, { sort: 'confidence_desc' }, 20, 0);
    expect(offsetSorted.items.map((item) => item.id)).toEqual([
      'res-high',
      'res-legacy-partial',
      'res-title-only-conf',
      'res-null-conf',
    ]);

    const highFilter: AiResultFilters = { minConfidence: 0.8 };
    expect(getAiResults(db, highFilter, 20, 0).items.map((item) => item.id)).toEqual(['res-high']);
    expect(
      getAiResultGroups(db, 'suggestedCorrespondent', highFilter).groups.flatMap(
        (group) => group.resultIds,
      ),
    ).toEqual(['res-high']);
    expect(
      resolveResultIdsForApplyScope(db, { type: 'current_filter', filters: highFilter }),
    ).toEqual(['res-high']);
    expect(
      resolveProcessScope(db, { type: 'current_filter', filters: highFilter }).documentIds,
    ).toEqual(['doc-high']);

    const mediumFilter: AiResultFilters = { minConfidence: 0.5, maxConfidence: 0.79 };
    expect(getAiResults(db, mediumFilter, 20, 0).items.map((item) => item.id)).toEqual([
      'res-legacy-partial',
    ]);
    expect(
      getAiResultGroups(db, 'suggestedCorrespondent', mediumFilter).groups.flatMap(
        (group) => group.resultIds,
      ),
    ).toEqual(['res-legacy-partial']);
    expect(
      resolveResultIdsForApplyScope(db, { type: 'current_filter', filters: mediumFilter }),
    ).toEqual(['res-legacy-partial']);

    const bands = getAiResultGroups(db, 'confidenceBand');
    const bandCounts = Object.fromEntries(bands.groups.map((group) => [group.key, group.count]));
    expect(bandCounts).toEqual({
      'High Confidence (>=80%)': 1,
      'Medium Confidence (50-79%)': 1,
      'Low Confidence (<50%)': 2,
    });

    const preflight = await computeApplyPreflight(
      db,
      createMockClient(),
      { type: 'all_pending' },
      { fields: ['title', 'correspondent'], allowClearing: false, createMissingEntities: true },
    );
    expect(preflight.confidenceDistribution).toEqual({
      high: 1,
      medium: 1,
      low: 2,
    });
  });

  it('includes suggested date changes in changedOnly and ignores null suggestedCreated', () => {
    db.insert(document)
      .values([
        {
          id: 'doc-date-changed',
          paperlessId: 20,
          title: 'Date changed doc',
          createdDate: '2024-01-01',
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'doc-date-null',
          paperlessId: 21,
          title: 'Null suggested date doc',
          createdDate: '2024-01-01',
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'doc-date-same',
          paperlessId: 22,
          title: 'Same date doc',
          createdDate: '2024-03-15',
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        },
      ])
      .run();

    db.insert(aiProcessingResult)
      .values([
        {
          id: 'res-date-changed',
          documentId: 'doc-date-changed',
          paperlessId: 20,
          provider: 'openai',
          model: 'gpt-5.4-mini',
          currentTitle: 'Same',
          suggestedTitle: 'Same',
          currentCorrespondent: 'Acme',
          suggestedCorrespondent: 'Acme',
          currentDocumentType: 'Invoice',
          suggestedDocumentType: 'Invoice',
          currentTagsJson: '[]',
          suggestedTagsJson: '[]',
          currentCreated: '2024-01-01',
          suggestedCreated: '2024-03-15',
          suggestedCustomFieldsJson: '[]',
          confidenceJson:
            '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9,"created":0.95}',
          appliedStatus: 'pending_review',
          createdAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'res-date-null',
          documentId: 'doc-date-null',
          paperlessId: 21,
          provider: 'openai',
          model: 'gpt-5.4-mini',
          currentTitle: 'Same',
          suggestedTitle: 'Same',
          currentCorrespondent: 'Acme',
          suggestedCorrespondent: 'Acme',
          currentDocumentType: 'Invoice',
          suggestedDocumentType: 'Invoice',
          currentTagsJson: '[]',
          suggestedTagsJson: '[]',
          currentCreated: '2024-01-01',
          suggestedCreated: null,
          suggestedCustomFieldsJson: '[]',
          confidenceJson:
            '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9,"created":0.0}',
          appliedStatus: 'pending_review',
          createdAt: '2024-01-02T00:00:00Z',
        },
        {
          id: 'res-date-same',
          documentId: 'doc-date-same',
          paperlessId: 22,
          provider: 'openai',
          model: 'gpt-5.4-mini',
          currentTitle: 'Same',
          suggestedTitle: 'Same',
          currentCorrespondent: 'Acme',
          suggestedCorrespondent: 'Acme',
          currentDocumentType: 'Invoice',
          suggestedDocumentType: 'Invoice',
          currentTagsJson: '[]',
          suggestedTagsJson: '[]',
          currentCreated: '2024-03-15',
          suggestedCreated: '2024-03-15',
          suggestedCustomFieldsJson: '[]',
          confidenceJson:
            '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9,"created":0.95}',
          appliedStatus: 'pending_review',
          createdAt: '2024-01-03T00:00:00Z',
        },
      ])
      .run();

    const inbox = listAiReviewInbox(db, { queue: 'review', changedOnly: true, limit: 20 });
    expect(inbox.items.map((item) => item.id)).toEqual(['res-date-changed']);

    const offsetList = getAiResults(db, { changedOnly: true }, 20, 0);
    expect(offsetList.items.map((item) => item.id)).toEqual(['res-date-changed']);
  });

  it('maintains SQL and JS confidence parity across 4-field, 5-field (integer and real), and malformed created values', async () => {
    db.insert(document)
      .values([
        {
          id: 'doc-4f',
          paperlessId: 30,
          title: 'Four field high',
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'doc-5f-int',
          paperlessId: 31,
          title: 'Five field integer created',
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'doc-5f-real',
          paperlessId: 32,
          title: 'Five field real created',
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'doc-malformed-created',
          paperlessId: 33,
          title: 'Malformed string created',
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        },
      ])
      .run();

    db.insert(aiProcessingResult)
      .values([
        {
          id: 'res-4f',
          documentId: 'doc-4f',
          paperlessId: 30,
          provider: 'openai',
          model: 'gpt-5.4-mini',
          suggestedTitle: 'A',
          // 4-field average: 3.6 / 4 = 0.90 (high)
          confidenceJson: '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9}',
          appliedStatus: 'pending_review',
          createdAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'res-5f-int',
          documentId: 'doc-5f-int',
          paperlessId: 31,
          provider: 'openai',
          model: 'gpt-5.4-mini',
          suggestedTitle: 'B',
          suggestedCreated: '2024-03-15',
          // 5-field average with integer created=1: (0.8 + 0.8 + 0.8 + 0.8 + 1) / 5 = 0.84 (high)
          confidenceJson:
            '{"title":0.8,"correspondent":0.8,"documentType":0.8,"tags":0.8,"created":1}',
          appliedStatus: 'pending_review',
          createdAt: '2024-01-02T00:00:00Z',
        },
        {
          id: 'res-5f-real',
          documentId: 'doc-5f-real',
          paperlessId: 32,
          provider: 'openai',
          model: 'gpt-5.4-mini',
          suggestedTitle: 'C',
          suggestedCreated: '2024-03-15',
          // 5-field average with real created=0.2: (0.9 + 0.9 + 0.9 + 0.9 + 0.2) / 5 = 0.76 (medium)
          confidenceJson:
            '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9,"created":0.2}',
          appliedStatus: 'pending_review',
          createdAt: '2024-01-03T00:00:00Z',
        },
        {
          id: 'res-malformed-created',
          documentId: 'doc-malformed-created',
          paperlessId: 33,
          provider: 'openai',
          model: 'gpt-5.4-mini',
          suggestedTitle: 'D',
          // Malformed non-numeric created must fall back to 4-field average: 3.6 / 4 = 0.90 (high)
          confidenceJson:
            '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9,"created":"bad"}',
          appliedStatus: 'pending_review',
          createdAt: '2024-01-04T00:00:00Z',
        },
      ])
      .run();

    // Verify JS average helper matches expected values
    expect(
      computeAiAverageConfidence(
        parseAiConfidence('{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9}'),
      ),
    ).toBeCloseTo(0.9, 6);
    expect(
      computeAiAverageConfidence(
        parseAiConfidence(
          '{"title":0.8,"correspondent":0.8,"documentType":0.8,"tags":0.8,"created":1}',
        ),
      ),
    ).toBeCloseTo(0.84, 6);
    expect(
      computeAiAverageConfidence(
        parseAiConfidence(
          '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9,"created":0.2}',
        ),
      ),
    ).toBeCloseTo(0.76, 6);
    expect(
      computeAiAverageConfidence(
        parseAiConfidence(
          '{"title":0.9,"correspondent":0.9,"documentType":0.9,"tags":0.9,"created":"bad"}',
        ),
      ),
    ).toBeCloseTo(0.9, 6);

    // SQL sorting matches JS averages: 0.90 (newer first: res-malformed-created, res-4f), 0.84 (res-5f-int), 0.76 (res-5f-real)
    const inbox = listAiReviewInbox(db, { queue: 'review', limit: 20 });
    expect(inbox.items.map((item) => item.id)).toEqual([
      'res-malformed-created',
      'res-4f',
      'res-5f-int',
      'res-5f-real',
    ]);

    const highResults = getAiResults(db, { minConfidence: 0.8 }, 20, 0);
    expect(highResults.items.map((item) => item.id).sort()).toEqual([
      'res-4f',
      'res-5f-int',
      'res-malformed-created',
    ]);

    const mediumResults = getAiResults(db, { minConfidence: 0.5, maxConfidence: 0.79 }, 20, 0);
    expect(mediumResults.items.map((item) => item.id)).toEqual(['res-5f-real']);

    const bands = getAiResultGroups(db, 'confidenceBand');
    const bandCounts = Object.fromEntries(bands.groups.map((group) => [group.key, group.count]));
    expect(bandCounts).toEqual({
      'High Confidence (>=80%)': 3,
      'Medium Confidence (50-79%)': 1,
    });

    const preflight = await computeApplyPreflight(
      db,
      createMockClient(),
      { type: 'all_pending' },
      { fields: ['title'], allowClearing: false, createMissingEntities: true },
    );
    expect(preflight.confidenceDistribution).toEqual({
      high: 3,
      medium: 1,
      low: 0,
    });
  });
});
