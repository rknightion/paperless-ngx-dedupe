import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDatabaseWithHandle } from '../../db/client.js';
import type { AppDatabase } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { document } from '../../schema/sqlite/documents.js';
import { aiProcessingResult } from '../../schema/sqlite/ai-processing.js';
import type { PaperlessClient } from '../../paperless/client.js';
import type { AiApplyField } from '../apply.js';
import { setAiConfig } from '../config.js';
import {
  AiOverrideValidationError,
  computeApplyPreflight,
  createAiApplyPlan,
} from '../preflight.js';
import type { ApplyScope } from '../scopes.js';

function createMockClient(): PaperlessClient {
  return {
    getCorrespondents: vi.fn().mockResolvedValue([]),
    getDocumentTypes: vi.fn().mockResolvedValue([]),
    getTags: vi.fn().mockResolvedValue([]),
    getDocumentMetadata: vi.fn().mockResolvedValue({ customFields: [] }),
  } as unknown as PaperlessClient;
}

describe('computeApplyPreflight', () => {
  let db: AppDatabase;
  let resultId: string;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);

    db.insert(document)
      .values({
        id: 'doc-1',
        paperlessId: 1,
        title: 'Invoice',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      })
      .run();

    resultId = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-1',
        paperlessId: 1,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedTitle: 'April Invoice',
        confidenceJson: '{"title":0.75,"correspondent":0,"documentType":0,"tags":0}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      })
      .returning()
      .get().id;
  });

  async function tagPreview(current: string[], suggested: string[], allowClearing = false) {
    db.update(aiProcessingResult)
      .set({
        currentTagsJson: JSON.stringify(current),
        suggestedTagsJson: JSON.stringify(suggested),
      })
      .where(eq(aiProcessingResult.id, resultId))
      .run();
    return computeApplyPreflight(
      db,
      createMockClient(),
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        fields: ['tags'],
        allowClearing,
        createMissingEntities: true,
      },
    );
  }

  it('counts five removals when three of eight current tags are retained', async () => {
    const preview = await tagPreview(
      ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'],
      ['one', 'TWO', 'Three'],
    );
    expect(preview).toMatchObject({
      tagsRemoved: 5,
      documentsLosingTags: 1,
      fieldsChanged: { tags: 1 },
      noOpCount: 0,
      destructiveClearCount: 0,
    });
  });

  it('counts clearing tags as a destructive change', async () => {
    const preview = await tagPreview(['One', 'Two'], [], true);
    expect(preview).toMatchObject({
      tagsRemoved: 2,
      documentsLosingTags: 1,
      fieldsChanged: { tags: 1 },
      noOpCount: 0,
      destructiveClearCount: 1,
    });
  });

  it('preserves protected current tags and excludes protected suggestions from new tags', async () => {
    setAiConfig(db, { protectedTagsEnabled: true, protectedTagNames: ['Keep', 'Never create'] });
    const preview = await tagPreview(['KEEP', 'Remove'], ['keep', 'NEVER CREATE', 'New']);
    expect(preview).toMatchObject({
      tagsRemoved: 1,
      documentsLosingTags: 1,
      fieldsChanged: { tags: 1 },
      newEntitiesCreated: { tags: ['New'] },
    });
  });

  it('counts removals when keeping a protected tag makes apply write tags', async () => {
    setAiConfig(db, { protectedTagsEnabled: true, protectedTagNames: ['Keep'] });
    const preview = await tagPreview(['KEEP', 'Remove'], []);
    expect(preview).toMatchObject({
      tagsRemoved: 1,
      documentsLosingTags: 1,
      fieldsChanged: { tags: 1 },
      noOpCount: 0,
      destructiveClearCount: 0,
    });
  });

  it('counts clearing unprotected tags while preserving protected ones', async () => {
    setAiConfig(db, { protectedTagsEnabled: true, protectedTagNames: ['Keep'] });
    const preview = await tagPreview(['KEEP', 'Remove'], ['keep'], true);
    expect(preview).toMatchObject({
      tagsRemoved: 1,
      documentsLosingTags: 1,
      fieldsChanged: { tags: 1 },
      noOpCount: 0,
      destructiveClearCount: 1,
    });
  });

  it.each([
    [['Existing'], [], false],
    [['KEEP'], ['keep'], false],
    [['Existing'], ['Protected absent'], false],
    [[], [], true],
  ] as const)(
    'keeps no-op accounting when tags stay unchanged: %j',
    async (current, suggested, allowClearing) => {
      setAiConfig(db, {
        protectedTagsEnabled: true,
        protectedTagNames: ['Keep', 'Protected absent'],
      });
      const preview = await tagPreview([...current], [...suggested], allowClearing);
      expect(preview).toMatchObject({
        tagsRemoved: 0,
        documentsLosingTags: 0,
        fieldsChanged: { tags: 0 },
        noOpCount: 1,
        destructiveClearCount: 0,
        newEntitiesCreated: { tags: [] },
      });
    },
  );

  it('does not count removals when tags are not selected', async () => {
    db.update(aiProcessingResult)
      .set({ currentTagsJson: '["Existing"]', suggestedTagsJson: '[]' })
      .run();
    const preview = await computeApplyPreflight(
      db,
      createMockClient(),
      { type: 'selected_result_ids', resultIds: [resultId] },
      { fields: ['title'], allowClearing: true, createMissingEntities: true },
    );
    expect(preview).toMatchObject({
      tagsRemoved: 0,
      documentsLosingTags: 0,
      fieldsChanged: { tags: 0 },
      destructiveClearCount: 0,
    });
  });

  it('custom field parity: reviewed preflight counts only documents with a checked suggestion', async () => {
    db.update(aiProcessingResult)
      .set({ suggestedCustomFieldsJson: '[{"fieldId":71,"value":"REF-1"}]' })
      .where(eq(aiProcessingResult.id, resultId))
      .run();
    db.insert(document)
      .values({
        id: 'doc-2',
        paperlessId: 2,
        title: 'Receipt',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      })
      .run();
    const second = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-2',
        paperlessId: 2,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCustomFieldsJson: '[{"fieldId":72,"value":"REF-2"}]',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      })
      .returning({ id: aiProcessingResult.id })
      .get();

    const { preflight } = await createAiApplyPlan(
      db,
      createMockClient(),
      { type: 'selected_result_ids', resultIds: [resultId, second.id] },
      {
        title: false,
        correspondent: false,
        documentType: false,
        tags: false,
        created: false,
        processedTag: false,
        customFieldIds: [72],
      },
    );
    expect(preflight).toMatchObject({
      totalDocuments: 2,
      fieldsChanged: { customFields: 1 },
      noOpCount: 1,
    });
  });

  it('returns numeric zero counts for an empty selection', async () => {
    const preview = await computeApplyPreflight(
      db,
      createMockClient(),
      { type: 'selected_result_ids', resultIds: [] },
      { fields: ['tags'], allowClearing: true, createMissingEntities: true },
    );
    expect(preview).toMatchObject({ totalDocuments: 0, tagsRemoved: 0, documentsLosingTags: 0 });
  });

  it('uses configured thresholds to flag suggestions for human review without auto-apply eligibility', async () => {
    const scope: ApplyScope = { type: 'selected_result_ids', resultIds: [resultId] };
    const options = {
      fields: ['title'] as AiApplyField[],
      allowClearing: false,
      createMissingEntities: false,
    };

    const beforeThreshold = await computeApplyPreflight(db, createMockClient(), scope, options);
    expect(beforeThreshold.lowConfidenceCount).toBe(0);

    setAiConfig(db, { confidenceThresholdTitle: 0.8 });

    const afterThreshold = await computeApplyPreflight(db, createMockClient(), scope, options);
    expect(afterThreshold.lowConfidenceCount).toBe(1);
    expect(afterThreshold).not.toHaveProperty('gateResults');
  });

  it('evaluates preflight counts and new entities using apply-time overrides without mutating stored rows', async () => {
    db.update(aiProcessingResult)
      .set({
        suggestedTitle: 'Invoice', // matches currentTitle -> would be no-op without override
        suggestedCorrespondent: 'Existing Corp',
        suggestedTagsJson: '["ExistingTag"]',
        suggestedCreated: '2024-01-01',
      })
      .where(eq(aiProcessingResult.id, resultId))
      .run();

    const client = {
      getCorrespondents: vi.fn().mockResolvedValue([{ id: 1, name: 'Existing Corp' }]),
      getDocumentTypes: vi.fn().mockResolvedValue([]),
      getTags: vi.fn().mockResolvedValue([{ id: 1, name: 'ExistingTag' }]),
      getCustomFields: vi.fn().mockResolvedValue([
        {
          id: 71,
          name: 'Reference',
          dataType: 'string',
          extraData: { selectOptions: [] },
          documentCount: 0,
        },
      ]),
      getDocumentMetadata: vi.fn().mockResolvedValue({
        id: 1,
        title: 'Invoice',
        correspondent: 1,
        documentType: null,
        tags: [1],
        created: '2024-01-01T00:00:00Z',
        customFields: [],
      }),
    } as unknown as PaperlessClient;

    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: true,
        documentType: false,
        tags: true,
        created: true,
        processedTag: false,
        customFieldIds: [71],
      },
      {
        overrides: {
          [resultId]: {
            title: '  Edited Invoice Title  ',
            correspondent: 'Brand New Corp',
            tags: ['EditedTag', 'editedtag'],
            created: '2024-06-15',
            customFields: [{ fieldId: 71, value: '  REF-999  ' }],
          },
        },
      },
    );

    expect(preview.overrides).toEqual({
      [resultId]: {
        title: 'Edited Invoice Title',
        correspondent: 'Brand New Corp',
        tags: ['EditedTag'],
        created: '2024-06-15',
        customFields: [{ fieldId: 71, value: 'REF-999' }],
      },
    });
    expect(preview.preflight).toMatchObject({
      totalDocuments: 1,
      fieldsChanged: {
        title: 1,
        correspondent: 1,
        tags: 1,
        created: 1,
        customFields: 1,
      },
      newEntitiesCreated: {
        correspondents: ['Brand New Corp'],
        tags: ['EditedTag'],
      },
      noOpCount: 0,
    });

    // Stored AI suggestions remain untouched
    const stored = db
      .select()
      .from(aiProcessingResult)
      .where(eq(aiProcessingResult.id, resultId))
      .get()!;
    expect(stored.suggestedTitle).toBe('Invoice');
    expect(stored.suggestedCorrespondent).toBe('Existing Corp');
    expect(stored.suggestedCreated).toBe('2024-01-01');
  });

  it('refuses invalid override values at preflight before fetching live document metadata', async () => {
    const client = {
      getCorrespondents: vi.fn().mockResolvedValue([]),
      getDocumentTypes: vi.fn().mockResolvedValue([]),
      getTags: vi.fn().mockResolvedValue([]),
      getCustomFields: vi.fn().mockResolvedValue([
        {
          id: 7,
          name: 'Status',
          dataType: 'select',
          extraData: { selectOptions: [{ id: 'open', label: 'Open' }] },
          documentCount: 0,
        },
      ]),
      getDocumentMetadata: vi.fn(),
    } as unknown as PaperlessClient;

    const baseSelection = {
      title: true,
      correspondent: true,
      documentType: true,
      tags: true,
      created: true,
      processedTag: false,
      customFieldIds: [7],
    };

    for (const badOverride of [
      { title: '   ' },
      { title: 'a'.repeat(129) },
      { correspondent: '' },
      { correspondent: null },
      { documentType: ' ' },
      { tags: [] },
      { tags: ['valid', '   '] },
      { created: '2026-02-30' },
      { created: 'not-a-date' },
      { customFields: [{ fieldId: 999, value: 'anything' }] },
      { customFields: [{ fieldId: 7, value: 'unknown-option' }] },
    ]) {
      await expect(
        createAiApplyPlan(
          db,
          client,
          { type: 'selected_result_ids', resultIds: [resultId] },
          baseSelection,
          { overrides: { [resultId]: badOverride } },
        ),
      ).rejects.toBeInstanceOf(AiOverrideValidationError);
    }

    // Also reject override keys outside the reviewed scope
    await expect(
      createAiApplyPlan(
        db,
        client,
        { type: 'selected_result_ids', resultIds: [resultId] },
        baseSelection,
        { overrides: { 'other-result-id': { title: 'Valid Title' } } },
      ),
    ).rejects.toBeInstanceOf(AiOverrideValidationError);

    // Also reject custom field overrides not selected in customFieldIds
    await expect(
      createAiApplyPlan(
        db,
        client,
        { type: 'selected_result_ids', resultIds: [resultId] },
        { ...baseSelection, customFieldIds: [] },
        { overrides: { [resultId]: { customFields: [{ fieldId: 7, value: 'open' }] } } },
      ),
    ).rejects.toBeInstanceOf(AiOverrideValidationError);

    expect(client.getDocumentMetadata).not.toHaveBeenCalled();
  });
});
