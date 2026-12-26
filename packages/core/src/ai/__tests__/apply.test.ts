import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { eq } from 'drizzle-orm';
import { createDatabaseWithHandle } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import type { AppDatabase } from '../../db/client.js';
import { document } from '../../schema/sqlite/documents.js';
import { aiProcessingResult } from '../../schema/sqlite/ai-processing.js';
import { reviewedMutationPlan } from '../../schema/sqlite/review.js';
import type { PaperlessClient } from '../../paperless/client.js';
import { PaperlessApiError } from '../../paperless/errors.js';
import { getAiResult } from '../queries.js';
import { getFeedbackSummary } from '../feedback.js';
import { setAiConfig } from '../config.js';
import { type TaskFunction } from '../../jobs/worker-entry.js';
import { sqliteFor } from '../../review/mutation-plan-lifecycle.js';
import { acquireOperation } from '../../scheduler/coordinator.js';

vi.mock('../../telemetry/spans.js', () => ({
  withSpan: vi
    .fn()
    .mockImplementation((_name, _attrs, fn) =>
      fn({ setAttribute: vi.fn(), setAttributes: vi.fn() }),
    ),
}));

vi.mock('../../telemetry/metrics.js', () => ({
  aiApplyTotal: vi.fn(() => ({ add: vi.fn() })),
  paperlessRequestsTotal: vi.fn(() => ({ add: vi.fn() })),
}));

// Import after mocks are registered
const { applyAiResult, rejectAiResult, batchRejectAiResults } = await import('../apply.js');
const { revertAiResult } = await import('../revert.js');
const { claimAiMutationPlan, createAiApplyPlan, executeClaimedAiApplyPlan } =
  await import('../preflight.js');
const { createAiRevertPlan, executeClaimedAiRevertPlan } = await import('../revert.js');

function createMockClient() {
  return {
    getCorrespondents: vi.fn().mockResolvedValue([
      { id: 1, name: 'Amazon', slug: 'amazon', matchingAlgorithm: 0 },
      { id: 2, name: 'Barclays', slug: 'barclays', matchingAlgorithm: 0 },
    ]),
    getDocumentTypes: vi.fn().mockResolvedValue([
      { id: 1, name: 'Invoice', slug: 'invoice', matchingAlgorithm: 0 },
      { id: 2, name: 'Receipt', slug: 'receipt', matchingAlgorithm: 0 },
    ]),
    getTags: vi.fn().mockResolvedValue([
      { id: 1, name: 'finance', slug: 'finance', color: '#000' },
      { id: 2, name: 'shopping', slug: 'shopping', color: '#000' },
    ]),
    getCustomFields: vi.fn().mockResolvedValue([
      {
        id: 7,
        name: 'Payment Status',
        dataType: 'select',
        extraData: {
          selectOptions: [
            { id: 'open-id', label: 'Open' },
            { id: 'paid-id', label: 'Paid' },
          ],
        },
        documentCount: 0,
      },
      {
        id: 8,
        name: 'Due Date',
        dataType: 'date',
        extraData: { selectOptions: [] },
        documentCount: 0,
      },
      {
        id: 99,
        name: 'Existing Field',
        dataType: 'string',
        extraData: { selectOptions: [] },
        documentCount: 0,
      },
    ]),
    createCorrespondent: vi
      .fn()
      .mockImplementation((name: string) =>
        Promise.resolve({ id: 99, name, slug: name.toLowerCase(), matchingAlgorithm: 0 }),
      ),
    createDocumentType: vi
      .fn()
      .mockImplementation((name: string) =>
        Promise.resolve({ id: 99, name, slug: name.toLowerCase(), matchingAlgorithm: 0 }),
      ),
    createTag: vi
      .fn()
      .mockImplementation((name: string) =>
        Promise.resolve({ id: 99, name, slug: name.toLowerCase(), color: '#000' }),
      ),
    updateDocument: vi.fn().mockResolvedValue(undefined),
    getDocumentMetadata: vi.fn().mockResolvedValue({
      id: 1,
      title: 'Invoice A',
      content: '',
      tags: [],
      correspondent: null,
      documentType: null,
      created: '2024-01-01T00:00:00Z',
      modified: '2024-01-01T00:00:00Z',
      added: '2024-01-01T00:00:00Z',
      originalFileName: null,
      archivedFileName: null,
      archiveSerialNumber: null,
      customFields: [
        { field: 7, value: 'open-id' },
        { field: 99, value: 'preserve me' },
      ],
    }),
  } as unknown as PaperlessClient;
}

function seedDocumentAndResult(db: AppDatabase): string {
  db.insert(document)
    .values({
      id: 'doc-1',
      paperlessId: 1,
      title: 'Invoice A',
      processingStatus: 'completed',
      syncedAt: '2024-01-01T00:00:00Z',
    })
    .run();

  const result = db
    .insert(aiProcessingResult)
    .values({
      documentId: 'doc-1',
      paperlessId: 1,
      provider: 'openai',
      model: 'gpt-5.4-mini',
      suggestedCorrespondent: 'Amazon',
      suggestedDocumentType: 'Invoice',
      suggestedTagsJson: '["finance","new-tag"]',
      confidenceJson: '{"correspondent":0.9,"documentType":0.95,"tags":0.8}',
      appliedStatus: 'pending_review',
      promptTokens: 100,
      completionTokens: 50,
      createdAt: '2024-01-01T00:00:00Z',
    })
    .returning()
    .get();

  return result.id;
}

describe('applyAiResult', () => {
  let db: AppDatabase;
  let resultId: string;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    resultId = seedDocumentAndResult(db);
  });

  it('resolves existing correspondent by name (case-insensitive) and applies', async () => {
    const client = createMockClient();
    await applyAiResult(db, client, resultId, {
      fields: ['correspondent', 'documentType', 'tags'],
    });

    expect(client.updateDocument).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ correspondent: 1 }), // Amazon has id 1
    );
    expect(client.createCorrespondent).not.toHaveBeenCalled();
  });

  it('creates new correspondent when not found in list', async () => {
    const client = createMockClient();
    // Change suggested correspondent to something not in the list
    db.update(aiProcessingResult).set({ suggestedCorrespondent: 'HMRC' }).run();

    await applyAiResult(db, client, resultId, {
      fields: ['correspondent', 'documentType', 'tags'],
    });

    expect(client.createCorrespondent).toHaveBeenCalledWith('HMRC');
    expect(client.updateDocument).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ correspondent: 99 }),
    );
  });

  it('resolves existing document type', async () => {
    const client = createMockClient();
    await applyAiResult(db, client, resultId, {
      fields: ['documentType'],
    });

    expect(client.updateDocument).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ documentType: 1 }), // Invoice has id 1
    );
    expect(client.createDocumentType).not.toHaveBeenCalled();
  });

  it('resolves existing tags and creates missing ones', async () => {
    const client = createMockClient();
    await applyAiResult(db, client, resultId, {
      fields: ['tags'],
    });

    // 'finance' exists (id 1), 'new-tag' does not
    expect(client.createTag).toHaveBeenCalledWith('new-tag');
    expect(client.updateDocument).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        tags: expect.arrayContaining([1, 99]),
      }),
    );
  });

  it('applies only selected fields', async () => {
    const client = createMockClient();
    await applyAiResult(db, client, resultId, {
      fields: ['correspondent'],
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg).toHaveProperty('correspondent');
    expect(updateArg).not.toHaveProperty('documentType');
    expect(updateArg).not.toHaveProperty('tags');
  });

  it('calls client.updateDocument with resolved numeric IDs', async () => {
    const client = createMockClient();
    await applyAiResult(db, client, resultId, {
      fields: ['correspondent', 'documentType', 'tags'],
    });

    expect(client.updateDocument).toHaveBeenCalledTimes(1);
    const [paperlessId, update] = vi.mocked(client.updateDocument).mock.calls[0];
    expect(paperlessId).toBe(1);
    expect(typeof update.correspondent).toBe('number');
    expect(typeof update.documentType).toBe('number');
    expect(Array.isArray(update.tags)).toBe(true);
  });

  it('throws for missing result ID', async () => {
    const client = createMockClient();
    await expect(
      applyAiResult(db, client, 'nonexistent-id', { fields: ['correspondent'] }),
    ).rejects.toThrow('AI result not found');
  });

  it('throws when result has no suggestions', async () => {
    const client = createMockClient();
    // Insert a result with null suggestions
    db.insert(document)
      .values({
        id: 'doc-empty',
        paperlessId: 99,
        title: 'Empty',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      })
      .run();

    const emptyResult = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-empty',
        paperlessId: 99,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCorrespondent: null,
        suggestedDocumentType: null,
        suggestedTagsJson: null,
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      })
      .returning()
      .get();

    await expect(
      applyAiResult(db, client, emptyResult.id, { fields: ['correspondent'] }),
    ).rejects.toThrow('No suggestions to apply');
  });

  it('marks DB as failed with no_suggestions failure type when no suggestions', async () => {
    const client = createMockClient();
    db.insert(document)
      .values({
        id: 'doc-empty2',
        paperlessId: 100,
        title: 'Empty 2',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      })
      .run();

    const emptyResult = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-empty2',
        paperlessId: 100,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCorrespondent: null,
        suggestedDocumentType: null,
        suggestedTagsJson: null,
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      })
      .returning()
      .get();

    await expect(
      applyAiResult(db, client, emptyResult.id, { fields: ['correspondent'] }),
    ).rejects.toThrow('No suggestions to apply');

    const result = getAiResult(db, emptyResult.id);
    expect(result!.appliedStatus).toBe('failed');
    expect(result!.failureType).toBe('no_suggestions');
    expect(result!.errorMessage).toBe('No suggestions to apply');
  });

  it('adds ai-processed tag when addProcessedTag is true', async () => {
    const client = createMockClient();
    await applyAiResult(db, client, resultId, {
      fields: ['tags'],
      addProcessedTag: true,
      processedTagName: 'ai-processed',
    });

    // 'ai-processed' is not in the existing tags, so createTag should be called
    expect(client.createTag).toHaveBeenCalledWith('ai-processed');
    // The update should include the ai-processed tag id
    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg.tags).toContain(99);
  });

  it('marks result as applied in DB after successful apply', async () => {
    const client = createMockClient();
    await applyAiResult(db, client, resultId, {
      fields: ['title', 'correspondent', 'documentType', 'tags'],
    });

    const result = getAiResult(db, resultId);
    expect(result!.appliedStatus).toBe('applied');
  });

  it('marks result as partial when only some fields applied', async () => {
    const client = createMockClient();
    await applyAiResult(db, client, resultId, {
      fields: ['correspondent'],
    });

    const result = getAiResult(db, resultId);
    expect(result!.appliedStatus).toBe('partial');
  });

  it('merges custom field recommendations with live values without removing unrelated fields', async () => {
    const client = createMockClient();
    db.update(aiProcessingResult)
      .set({
        suggestedCustomFieldsJson: JSON.stringify([
          {
            fieldId: 7,
            value: 'paid-id',
            confidence: 0.95,
            evidence: 'Paid in full',
          },
          {
            fieldId: 8,
            value: '2026-08-01',
            confidence: 0.9,
            evidence: 'Due 1 August 2026',
          },
        ]),
      })
      .run();

    await applyAiResult(db, client, resultId, { fields: ['customFields'] });

    expect(client.updateDocument).toHaveBeenCalledWith(1, {
      customFields: [
        { field: 7, value: 'paid-id' },
        { field: 99, value: 'preserve me' },
        { field: 8, value: '2026-08-01' },
      ],
    });
  });

  it('audits and restores custom fields when an applied result is reverted', async () => {
    const client = createMockClient();
    db.update(aiProcessingResult)
      .set({
        suggestedCustomFieldsJson: JSON.stringify([
          {
            fieldId: 7,
            value: 'paid-id',
            confidence: 0.95,
            evidence: 'Paid in full',
          },
        ]),
      })
      .run();

    await applyAiResult(db, client, resultId, { fields: ['customFields'] });

    const applied = getAiResult(db, resultId);
    expect(applied!.preApplyCustomFields).toEqual([
      { field: 7, value: 'open-id' },
      { field: 99, value: 'preserve me' },
    ]);
    expect(applied!.appliedCustomFields).toEqual([
      { field: 7, value: 'paid-id' },
      { field: 99, value: 'preserve me' },
    ]);

    await revertAiResult(db, client, resultId);

    expect(client.updateDocument).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({
        customFields: [
          { field: 7, value: 'open-id' },
          { field: 99, value: 'preserve me' },
        ],
      }),
    );
    expect(getAiResult(db, resultId)!.appliedStatus).toBe('reverted');
  });
});

describe('reviewed AI apply plans', () => {
  let db: AppDatabase;
  let resultId: string;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    resultId = seedDocumentAndResult(db);
    db.update(aiProcessingResult)
      .set({
        suggestedTitle: 'Reviewed title',
        suggestedCustomFieldsJson: JSON.stringify([
          { fieldId: 7, value: 'paid-id', confidence: 0.95, evidence: 'Paid' },
          { fieldId: 8, value: '2026-08-01', confidence: 0.9, evidence: 'Due' },
        ]),
      })
      .run();
  });

  function seedAdditionalResults(count: number) {
    const ids = [resultId];
    for (let i = 2; i <= count; i++) {
      db.insert(document)
        .values({
          id: `plan-doc-${i}`,
          paperlessId: i,
          title: `Document ${i}`,
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        })
        .run();
      const row = db
        .insert(aiProcessingResult)
        .values({
          documentId: `plan-doc-${i}`,
          paperlessId: i,
          provider: 'openai',
          model: 'test-model',
          suggestedTitle: `Suggested ${i}`,
          appliedStatus: 'pending_review',
          createdAt: '2024-01-01T00:00:00Z',
        })
        .returning()
        .get();
      ids.push(row.id);
    }
    return ids;
  }

  const titleSelection = {
    title: true,
    correspondent: false,
    documentType: false,
    tags: false,
    processedTag: false,
    customFieldIds: [],
  };

  it('fetches twelve plan documents concurrently with a four-request bound and stable order', async () => {
    const resultIds = seedAdditionalResults(12).reverse();
    const client = createMockClient();
    const template = await client.getDocumentMetadata(1);
    let active = 0;
    let peak = 0;
    const finished: number[] = [];
    const fetch = vi.fn(async (id: number) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, id * 2));
      active--;
      finished.push(id);
      return { ...template, id, title: `Live ${id}` };
    });
    vi.spyOn(client, 'getDocumentMetadata').mockImplementation(fetch);
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds },
      titleSelection,
    );
    const plan = claimAiMutationPlan(db, preview.token, 'ai_apply', 'metadata-plan-job');
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(fetch).toHaveBeenCalledTimes(12);
    expect(plan.resultIds).toEqual(resultIds);
    expect(plan.results.map((row) => row.resultId)).toEqual(resultIds);
    expect(plan.results.map((row) => row.paperlessId)).toEqual(
      Array.from({ length: 12 }, (_, i) => 12 - i),
    );
    expect(plan.results.map((row) => row.reviewedState.title)).toEqual(
      Array.from({ length: 12 }, (_, i) => `Live ${12 - i}`),
    );
    expect(finished).not.toEqual(plan.results.map((row) => row.paperlessId));
  });

  it('validates every result before fetching any plan document', async () => {
    const resultIds = seedAdditionalResults(2);
    db.update(aiProcessingResult)
      .set({ appliedStatus: 'rejected' })
      .where(eq(aiProcessingResult.id, resultIds[1]))
      .run();
    const client = createMockClient();
    await expect(
      createAiApplyPlan(db, client, { type: 'selected_result_ids', resultIds }, titleSelection),
    ).rejects.toThrow('AI result is not pending review');
    expect(client.getDocumentMetadata).not.toHaveBeenCalled();
    expect(db.select().from(reviewedMutationPlan).all()).toEqual([]);
  });

  it('propagates metadata fetch failures without storing a partial plan', async () => {
    const client = createMockClient();
    const error = new Error('Synthetic metadata failure');
    vi.mocked(client.getDocumentMetadata).mockRejectedValue(error);
    await expect(
      createAiApplyPlan(
        db,
        client,
        { type: 'selected_result_ids', resultIds: [resultId] },
        titleSelection,
      ),
    ).rejects.toBe(error);
    expect(db.select().from(reviewedMutationPlan).all()).toEqual([]);
  });

  it('rejects an empty field selection before creating a plan', async () => {
    await expect(
      createAiApplyPlan(
        db,
        createMockClient(),
        { type: 'selected_result_ids', resultIds: [resultId] },
        {
          title: false,
          correspondent: false,
          documentType: false,
          tags: false,
          processedTag: false,
          customFieldIds: [],
        },
      ),
    ).rejects.toThrow('At least one AI field must be selected');
  });

  it('freezes ordered result IDs and exact selected custom-field IDs for fifteen minutes', async () => {
    const now = new Date('2026-07-24T10:00:00.000Z');
    const preview = await createAiApplyPlan(
      db,
      createMockClient(),
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [7],
      },
      { now, tokenFactory: () => 'opaque-review-token' },
    );

    expect(preview).toMatchObject({
      token: 'opaque-review-token',
      expiresAt: '2026-07-24T10:15:00.000Z',
      resultIds: [resultId],
      selection: {
        title: true,
        customFieldIds: [7],
        processedTag: false,
      },
    });

    const claimed = claimAiMutationPlan(
      db,
      preview.token,
      'ai_apply',
      'job-1',
      new Date('2026-07-24T10:01:00.000Z'),
    );
    expect(claimed.resultIds).toEqual([resultId]);
    expect(claimed.selection.customFieldIds).toEqual([7]);
    expect(JSON.stringify(claimed)).not.toContain('opaque-review-token');
  });

  it('does not preview or create missing taxonomy when creation is explicitly disabled', async () => {
    db.update(aiProcessingResult)
      .set({
        suggestedCorrespondent: 'New correspondent',
        suggestedDocumentType: 'New type',
        suggestedTagsJson: '["new-tag"]',
      })
      .where(eq(aiProcessingResult.id, resultId))
      .run();
    const client = createMockClient();
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        ...titleSelection,
        title: false,
        correspondent: true,
        documentType: true,
        tags: true,
        processedTag: true,
      },
      { createMissingEntities: false },
    );
    expect(preview.preflight.newEntitiesCreated).toEqual({
      correspondents: [],
      documentTypes: [],
      tags: [],
    });
    expect(preview.preflight).toMatchObject({
      skippedEntities: {
        correspondents: ['New correspondent'],
        documentTypes: ['New type'],
        tags: ['new-tag', 'ai-processed'],
      },
      fieldsChanged: { correspondent: 0, documentType: 0, tags: 0 },
      noOpCount: 1,
    });
    const plan = claimAiMutationPlan(db, preview.token, 'ai_apply', 'existing-taxonomy-job');
    await expect(
      executeClaimedAiApplyPlan(db, client, plan, 'existing-taxonomy-job'),
    ).resolves.toMatchObject({
      skipped: 1,
      applied: 0,
    });
    expect(client.createCorrespondent).not.toHaveBeenCalled();
    expect(client.createDocumentType).not.toHaveBeenCalled();
    expect(client.createTag).not.toHaveBeenCalled();
    expect(client.updateDocument).not.toHaveBeenCalled();
  });

  it.each([
    { saved: undefined, override: undefined, createsTag: true },
    { saved: false, override: undefined, createsTag: false },
    { saved: false, override: true, createsTag: true },
  ])(
    'uses the saved taxonomy default unless the preview request overrides it (%j)',
    async ({ saved, override, createsTag }) => {
      if (saved !== undefined) setAiConfig(db, { createMissingEntities: saved });
      const client = createMockClient();
      const preview = await createAiApplyPlan(
        db,
        client,
        { type: 'selected_result_ids', resultIds: [resultId] },
        { ...titleSelection, title: false, tags: true },
        { createMissingEntities: override },
      );
      expect(preview.preflight.newEntitiesCreated.tags).toEqual(createsTag ? ['new-tag'] : []);
      expect(preview.preflight.skippedEntities.tags).toEqual(createsTag ? [] : ['new-tag']);
      expect(preview.preflight.fieldsChanged.tags).toBe(1);

      const plan = claimAiMutationPlan(db, preview.token, 'ai_apply', 'taxonomy-default-job');
      await expect(
        executeClaimedAiApplyPlan(db, client, plan, 'taxonomy-default-job'),
      ).resolves.toMatchObject({ applied: 1 });
      expect(client.updateDocument).toHaveBeenCalledExactlyOnceWith(1, {
        tags: createsTag ? [1, 99] : [1],
      });
      expect(vi.mocked(client.createTag).mock.calls).toEqual(createsTag ? [['new-tag']] : []);
    },
  );

  it('keeps live protected tags and excludes protected suggestions in a reviewed plan', async () => {
    const client = createMockClient();
    const live = await client.getDocumentMetadata(1);
    vi.mocked(client.getDocumentMetadata).mockResolvedValue({ ...live, tags: [2] });
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: false,
        correspondent: false,
        documentType: false,
        tags: true,
        processedTag: true,
        customFieldIds: [],
      },
    );
    const outcome = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', 'protected-tags-job'),
      'protected-tags-job',
      { protectedTagsEnabled: true, protectedTagNames: ['SHOPPING', 'FINANCE', 'new-tag'] },
    );

    expect(outcome).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(client.updateDocument).toHaveBeenCalledWith(1, { tags: [2, 99] });
    expect(client.createTag).toHaveBeenCalledExactlyOnceWith('ai-processed');
  });

  it('uses the suggested tags unchanged when protection is disabled', async () => {
    const client = createMockClient();
    const live = await client.getDocumentMetadata(1);
    vi.mocked(client.getDocumentMetadata).mockResolvedValue({ ...live, tags: [2] });
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: false,
        correspondent: false,
        documentType: false,
        tags: true,
        processedTag: true,
        customFieldIds: [],
      },
    );
    const outcome = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', 'protected-tags-job'),
      'protected-tags-job',
      { protectedTagsEnabled: false, protectedTagNames: ['SHOPPING', 'FINANCE', 'new-tag'] },
    );

    expect(outcome).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(client.updateDocument).toHaveBeenCalledWith(1, { tags: [1, 99] });
    expect(client.createTag).toHaveBeenCalledWith('new-tag');
    expect(client.createTag).toHaveBeenCalledWith('ai-processed');
  });

  it('creates and executes a newly reviewed plan after an apply conflict', async () => {
    db.update(aiProcessingResult)
      .set({ appliedStatus: 'failed', failureType: 'review_conflict' })
      .where(eq(aiProcessingResult.id, resultId))
      .run();
    const client = createMockClient();
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
    );
    const outcome = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', 'review-conflict-job'),
      'review-conflict-job',
    );

    expect(outcome).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(getAiResult(db, resultId)?.appliedStatus).toBe('partial');
  });

  it('preserves the reviewed request order while stably deduplicating result IDs', async () => {
    db.insert(document)
      .values({
        id: 'doc-order-2',
        paperlessId: 2,
        title: 'Second',
        processingStatus: 'completed',
        syncedAt: '2026-07-24T10:00:00.000Z',
      })
      .run();
    const second = db
      .insert(aiProcessingResult)
      .values({
        id: 'zzzz-order-result',
        documentId: 'doc-order-2',
        paperlessId: 2,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedTitle: 'Second reviewed',
        appliedStatus: 'pending_review',
        createdAt: '2026-07-24T10:00:00.000Z',
      })
      .returning()
      .get();
    const client = createMockClient();
    vi.mocked(client.getDocumentMetadata).mockImplementation(async (id) => ({
      ...(await createMockClient().getDocumentMetadata(id)),
      id,
      title: id === 2 ? 'Second' : 'Invoice A',
    }));

    const preview = await createAiApplyPlan(
      db,
      client,
      {
        type: 'selected_result_ids',
        resultIds: [second.id, resultId, second.id],
      },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
    );

    expect(preview.resultIds).toEqual([second.id, resultId]);
  });

  it.each([
    {
      name: 'null title',
      patch: { suggestedTitle: null },
      selection: {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
      options: {},
    },
    {
      name: 'uncreatable correspondent',
      patch: { suggestedCorrespondent: 'Not in Paperless' },
      selection: {
        title: false,
        correspondent: true,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
      options: { createMissingEntities: false },
    },
    {
      name: 'absent custom recommendation',
      patch: {},
      selection: {
        title: false,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [77],
      },
      options: {},
    },
  ])('skips an unavailable $name without an empty mutation or false audit', async (testCase) => {
    if (Object.keys(testCase.patch).length > 0) {
      db.update(aiProcessingResult)
        .set(testCase.patch)
        .where(eq(aiProcessingResult.id, resultId))
        .run();
    }
    const client = createMockClient();
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      testCase.selection,
      testCase.options,
    );

    const result = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', `no-op-${testCase.name}`),
      `no-op-${testCase.name}`,
    );

    expect(result).toMatchObject({ applied: 0, skipped: 1, conflicts: 0, failed: 0 });
    expect(result.results).toEqual([{ resultId, status: 'skipped' }]);
    expect(client.updateDocument).not.toHaveBeenCalled();
    expect(getAiResult(db, resultId)).toMatchObject({
      appliedStatus: 'pending_review',
      appliedFields: null,
    });
  });

  it('applies only reviewed fields and preserves unrelated live custom fields', async () => {
    const client = createMockClient();
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [7],
      },
      { tokenFactory: () => 'apply-token' },
    );
    const claimed = claimAiMutationPlan(db, preview.token, 'ai_apply', 'job-apply');

    const result = await executeClaimedAiApplyPlan(db, client, claimed, 'job-apply');

    expect(result).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(client.createTag).not.toHaveBeenCalledWith('ai-processed');
    expect(client.updateDocument).toHaveBeenCalledWith(1, {
      title: 'Reviewed title',
      customFields: [
        { field: 7, value: 'paid-id' },
        { field: 99, value: 'preserve me' },
      ],
    });
    const stored = getAiResult(db, resultId)!;
    expect(stored.appliedFields).toEqual(['title', 'customField:7']);
    expect(stored.preApplyCustomFields).toEqual([{ field: 7, value: 'open-id' }]);
    expect(stored.appliedCustomFields).toEqual([{ field: 7, value: 'paid-id' }]);
  });

  describe('reviewed processed tag', () => {
    const selection = { ...titleSelection, title: false, processedTag: true };

    it('uses the reviewed existing tag in the worker after the setting changes', async () => {
      const client = createMockClient();
      setAiConfig(db, { processedTagName: 'finance' });
      const preview = await createAiApplyPlan(
        db,
        client,
        { type: 'selected_result_ids', resultIds: [resultId] },
        selection,
      );
      setAiConfig(db, { processedTagName: 'shopping' });
      const sqlite = sqliteFor(db);
      const jobId = 'reviewed-tag-job';
      acquireOperation(sqlite, 'ai_apply', jobId);
      const runWorkerTask = vi.fn<(task: TaskFunction) => void>();
      vi.doMock('../../jobs/worker-entry.js', () => ({ runWorkerTask }));
      vi.doMock('../../index.js', () => ({
        parseConfig: () => ({}),
        toPaperlessConfig: () => ({}),
        PaperlessClient: vi.fn(function () {
          return client;
        }),
      }));
      try {
        await import('../../jobs/workers/ai-apply-worker.js');
        const [[task]] = runWorkerTask.mock.calls;
        await task({ db, sqlite, jobId, taskData: { planToken: preview.token } }, vi.fn());
        expect(client.updateDocument).toHaveBeenCalledExactlyOnceWith(1, { tags: [1] });
        expect(getAiResult(db, resultId)!.appliedFields).toEqual(['processedTag:1']);
      } finally {
        vi.doUnmock('../../jobs/worker-entry.js');
        vi.doUnmock('../../index.js');
      }
    });

    it.each([true, false])(
      'honours the reviewed missing tag with creation %s',
      async (createMissingEntities) => {
        const client = createMockClient();
        setAiConfig(db, { processedTagName: 'reviewed', createMissingEntities });
        const preview = await createAiApplyPlan(
          db,
          client,
          { type: 'selected_result_ids', resultIds: [resultId] },
          selection,
        );
        expect(preview.preflight.newEntitiesCreated.tags).toEqual(
          createMissingEntities ? ['reviewed'] : [],
        );
        expect(preview.preflight.skippedEntities.tags).toEqual(
          createMissingEntities ? [] : ['reviewed'],
        );
        setAiConfig(db, {
          processedTagName: 'shopping',
          createMissingEntities: !createMissingEntities,
        });
        const plan = claimAiMutationPlan(db, preview.token, 'ai_apply', 'missing-tag-job');
        const result = await executeClaimedAiApplyPlan(db, client, plan, 'missing-tag-job', {
          processedTagName: 'shopping',
        });
        if (createMissingEntities) {
          expect(client.createTag).toHaveBeenCalledExactlyOnceWith('reviewed');
          expect(client.updateDocument).toHaveBeenCalledExactlyOnceWith(1, { tags: [99] });
        } else {
          expect(result.skipped).toBe(1);
          expect(client.createTag).not.toHaveBeenCalled();
          expect(client.updateDocument).not.toHaveBeenCalled();
        }
      },
    );

    it('rejects a legacy apply plan without the selected tag name', async () => {
      const client = createMockClient();
      const preview = await createAiApplyPlan(
        db,
        client,
        { type: 'selected_result_ids', resultIds: [resultId] },
        selection,
      );
      const payload = JSON.parse(db.select().from(reviewedMutationPlan).get()!.payloadJson);
      delete payload.processedTagName;
      db.update(reviewedMutationPlan)
        .set({ payloadJson: JSON.stringify(payload) })
        .run();
      const plan = claimAiMutationPlan(db, preview.token, 'ai_apply', 'legacy-tag-job');
      await expect(
        executeClaimedAiApplyPlan(db, client, plan, 'legacy-tag-job'),
      ).rejects.toMatchObject({ reason: 'invalid_payload' });
      expect(client.createTag).not.toHaveBeenCalled();
      expect(client.updateDocument).not.toHaveBeenCalled();
    });
  });

  it('creates and adds the processed tag only when that field is explicitly selected', async () => {
    const client = createMockClient();
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: false,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: true,
        customFieldIds: [],
      },
      { tokenFactory: () => 'processed-tag-token' },
    );
    await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', 'processed-tag-job'),
      'processed-tag-job',
      { processedTagName: 'ai-processed' },
    );

    expect(client.createTag).toHaveBeenCalledWith('ai-processed');
    expect(client.updateDocument).toHaveBeenCalledWith(1, { tags: [99] });
    expect(getAiResult(db, resultId)!.appliedFields).toEqual(['processedTag:99']);
  });

  it('ignores unrelated tag edits for processed-tag apply and preserves them on revert', async () => {
    const client = createMockClient();
    let live = {
      ...(await client.getDocumentMetadata(1)),
      tags: [1],
    };
    vi.mocked(client.getDocumentMetadata).mockImplementation(async () => live);
    vi.mocked(client.updateDocument).mockImplementation(async (_id, update) => {
      live = { ...live, tags: update.tags ?? live.tags };
    });
    const selection = {
      title: false,
      correspondent: false,
      documentType: false,
      tags: false,
      processedTag: true,
      customFieldIds: [],
    };
    const applyPreview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      selection,
      { tokenFactory: () => 'processed-tag-isolated-apply' },
    );

    live = { ...live, tags: [1, 2] };
    const applied = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, applyPreview.token, 'ai_apply', 'processed-tag-isolated-apply-job'),
      'processed-tag-isolated-apply-job',
      { processedTagName: 'ai-processed' },
    );

    expect(applied).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(live.tags).toEqual([1, 2, 99]);

    const revertPreview = await createAiRevertPlan(db, client, [resultId], selection, {
      tokenFactory: () => 'processed-tag-isolated-revert',
    });
    live = { ...live, tags: [1, 2, 4, 99] };
    const reverted = await executeClaimedAiRevertPlan(
      db,
      client,
      claimAiMutationPlan(
        db,
        revertPreview.token,
        'ai_revert',
        'processed-tag-isolated-revert-job',
      ),
      'processed-tag-isolated-revert-job',
    );

    expect(reverted).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(client.updateDocument).toHaveBeenLastCalledWith(1, { tags: [1, 2, 4] });
    expect(live.tags).toEqual([1, 2, 4]);
  });

  it.each([
    {
      name: 'tags only',
      selection: {
        title: false,
        correspondent: false,
        documentType: false,
        tags: true,
        processedTag: false,
        customFieldIds: [],
      },
      expectedApplied: [1, 2],
      liveBeforeRevert: [1, 2, 3, 4],
      expectedReverted: [2, 3, 4],
    },
    {
      name: 'tags and processed tag',
      selection: {
        title: false,
        correspondent: false,
        documentType: false,
        tags: true,
        processedTag: true,
        customFieldIds: [],
      },
      expectedApplied: [1, 2, 3],
      liveBeforeRevert: [1, 2, 3, 4],
      expectedReverted: [2, 4],
    },
  ])('reverts the exact audited tag delta for $name', async (testCase) => {
    db.update(aiProcessingResult)
      .set({ suggestedTagsJson: '["finance","shopping"]' })
      .where(eq(aiProcessingResult.id, resultId))
      .run();
    const client = createMockClient();
    const tag = (id: number, name: string) => ({
      id,
      name,
      slug: name,
      color: '#000',
      textColor: '#fff',
      isInboxTag: false,
      matchingAlgorithm: 0,
      match: '',
      documentCount: 0,
    });
    vi.mocked(client.getTags).mockResolvedValue([
      tag(1, 'finance'),
      tag(2, 'shopping'),
      tag(3, 'ai-processed'),
      tag(4, 'unrelated'),
    ]);
    let live = { ...(await client.getDocumentMetadata(1)), tags: [2] };
    vi.mocked(client.getDocumentMetadata).mockImplementation(async () => live);
    vi.mocked(client.updateDocument).mockImplementation(async (_id, update) => {
      live = { ...live, tags: update.tags ?? live.tags };
    });
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      testCase.selection,
      { processedTagName: 'ai-processed' },
    );
    await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', `tag-apply-${testCase.name}`),
      `tag-apply-${testCase.name}`,
      { processedTagName: 'ai-processed' },
    );
    expect(live.tags).toEqual(testCase.expectedApplied);
    const stored = getAiResult(db, resultId)!;
    if (testCase.selection.processedTag) {
      expect(stored.appliedFields).toContain('processedTag:3');
    }

    live = { ...live, tags: testCase.liveBeforeRevert };
    const revertPreview = await createAiRevertPlan(db, client, [resultId], testCase.selection);
    const reverted = await executeClaimedAiRevertPlan(
      db,
      client,
      claimAiMutationPlan(db, revertPreview.token, 'ai_revert', `tag-revert-${testCase.name}`),
      `tag-revert-${testCase.name}`,
    );

    expect(reverted).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(live.tags).toEqual(testCase.expectedReverted);
  });

  it('preserves a pre-existing processed tag when reverting only combined suggested tags', async () => {
    db.update(aiProcessingResult)
      .set({ suggestedTagsJson: '["finance","shopping"]' })
      .where(eq(aiProcessingResult.id, resultId))
      .run();
    const client = createMockClient();
    const tag = (id: number, name: string) => ({
      id,
      name,
      slug: name,
      color: '#000',
      textColor: '#fff',
      isInboxTag: false,
      matchingAlgorithm: 0,
      match: '',
      documentCount: 0,
    });
    vi.mocked(client.getTags).mockResolvedValue([
      tag(1, 'finance'),
      tag(2, 'shopping'),
      tag(3, 'ai-processed'),
    ]);
    let live = { ...(await client.getDocumentMetadata(1)), tags: [2, 3] };
    vi.mocked(client.getDocumentMetadata).mockImplementation(async () => live);
    vi.mocked(client.updateDocument).mockImplementation(async (_id, update) => {
      live = { ...live, tags: update.tags ?? live.tags };
    });
    const applySelection = {
      title: false,
      correspondent: false,
      documentType: false,
      tags: true,
      processedTag: true,
      customFieldIds: [] as number[],
    };
    const applyPreview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      applySelection,
      { processedTagName: 'ai-processed' },
    );
    await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, applyPreview.token, 'ai_apply', 'preexisting-processed-apply'),
      'preexisting-processed-apply',
      { processedTagName: 'ai-processed' },
    );
    expect(live.tags).toEqual([1, 2, 3]);

    const tagsOnly = { ...applySelection, processedTag: false };
    const revertPreview = await createAiRevertPlan(db, client, [resultId], tagsOnly);
    const reverted = await executeClaimedAiRevertPlan(
      db,
      client,
      claimAiMutationPlan(db, revertPreview.token, 'ai_revert', 'preexisting-processed-revert'),
      'preexisting-processed-revert',
    );

    expect(reverted).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(live.tags).toEqual([2, 3]);
  });

  it('re-fetches live state after reference resolution and preserves a concurrent unrelated edit', async () => {
    const client = createMockClient();
    db.update(aiProcessingResult)
      .set({ suggestedCorrespondent: 'New correspondent' })
      .where(eq(aiProcessingResult.id, resultId))
      .run();
    const original = await client.getDocumentMetadata(1);
    let reads = 0;
    vi.mocked(client.getDocumentMetadata).mockImplementation(async () => {
      reads++;
      return reads < 3
        ? original
        : {
            ...original,
            customFields: [
              { field: 7, value: 'open-id' },
              { field: 99, value: 'edited during reference resolution' },
            ],
          };
    });
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: false,
        correspondent: true,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [7],
      },
    );

    const result = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', 'final-live-race'),
      'final-live-race',
    );

    expect(result).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(client.updateDocument).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        customFields: [
          { field: 7, value: 'paid-id' },
          { field: 99, value: 'edited during reference resolution' },
        ],
      }),
    );
  });

  it.each([
    new PaperlessApiError('rate limited', 429),
    new PaperlessApiError('server unavailable', 503),
    new Error('network socket disconnected'),
  ])('leaves the plan retryable for transient Paperless failure %#', async (failure) => {
    const client = createMockClient();
    vi.mocked(client.updateDocument).mockRejectedValue(failure);
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
    );
    const claimed = claimAiMutationPlan(db, preview.token, 'ai_apply', 'transient-job');

    await expect(executeClaimedAiApplyPlan(db, client, claimed, 'transient-job')).rejects.toThrow();
    const plan = db.select().from(reviewedMutationPlan).get()!;
    expect(plan.completedAt).toBeNull();
    expect(plan.consumedAt).toBeNull();
  });

  it('records a missing Paperless document and continues applying later reviewed documents', async () => {
    db.insert(document)
      .values({
        id: 'doc-after-missing',
        paperlessId: 2,
        title: 'Second invoice',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      })
      .run();
    const secondResult = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-after-missing',
        paperlessId: 2,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedTitle: 'Reviewed second invoice',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      })
      .returning()
      .get();
    const client = createMockClient();
    let firstDocumentReads = 0;
    vi.mocked(client.getDocumentMetadata).mockImplementation(async (paperlessId) => {
      if (paperlessId === 1 && firstDocumentReads++ > 0) {
        throw new PaperlessApiError('document not found', 404);
      }
      return {
        ...(await createMockClient().getDocumentMetadata(paperlessId)),
        id: paperlessId,
        title: paperlessId === 2 ? 'Second invoice' : 'Invoice A',
      };
    });
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId, secondResult.id] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
    );

    const outcome = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', 'missing-document-job'),
      'missing-document-job',
    );

    expect(outcome).toMatchObject({ applied: 1, conflicts: 0, failed: 1 });
    expect(client.updateDocument).toHaveBeenCalledOnce();
    expect(client.updateDocument).toHaveBeenCalledWith(2, {
      title: 'Reviewed second invoice',
    });
    const plan = db.select().from(reviewedMutationPlan).get()!;
    expect(plan.completedAt).not.toBeNull();
    expect(plan.consumedAt).not.toBeNull();
  });

  it('conflicts a live reviewed-field edit without marking extraction failed', async () => {
    const client = createMockClient();
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
      { tokenFactory: () => 'conflict-token' },
    );
    vi.mocked(client.getDocumentMetadata).mockResolvedValueOnce({
      ...(await client.getDocumentMetadata(1)),
      title: 'Edited after review',
    });

    const result = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', 'job-conflict'),
      'job-conflict',
    );

    expect(result).toMatchObject({ applied: 0, conflicts: 1, failed: 0 });
    expect(client.updateDocument).not.toHaveBeenCalled();
    const stored = getAiResult(db, resultId)!;
    expect(stored.appliedStatus).toBe('pending_review');
    expect(stored.failureType).toBeNull();
  });

  it('continues an apply batch after a field-level conflict on another document', async () => {
    db.insert(document)
      .values({
        id: 'doc-2',
        paperlessId: 2,
        title: 'Second original',
        processingStatus: 'completed',
        syncedAt: '2026-07-24T10:00:00.000Z',
      })
      .run();
    const second = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-2',
        paperlessId: 2,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedTitle: 'Second reviewed',
        appliedStatus: 'pending_review',
        createdAt: '2026-07-24T10:00:00.000Z',
      })
      .returning()
      .get();
    const client = createMockClient();
    const firstLive = await client.getDocumentMetadata(1);
    const live = new Map([
      [1, firstLive],
      [2, { ...firstLive, id: 2, title: 'Second original' }],
    ]);
    vi.mocked(client.getDocumentMetadata).mockImplementation(async (id) => live.get(id)!);
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId, second.id] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
      { tokenFactory: () => 'partial-batch-token' },
    );
    live.set(2, { ...live.get(2)!, title: 'Edited after review' });

    const result = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', 'partial-batch-job'),
      'partial-batch-job',
    );

    expect(result).toMatchObject({ applied: 1, conflicts: 1, failed: 0 });
    expect(result.results).toEqual(
      expect.arrayContaining([
        { resultId, status: 'applied' },
        { resultId: second.id, status: 'conflict', conflictFields: ['title'] },
      ]),
    );
    expect(client.updateDocument).toHaveBeenCalledTimes(1);
    expect(getAiResult(db, second.id)!.appliedStatus).toBe('pending_review');
  });

  it('does not include results that begin matching the scope after preview', async () => {
    const client = createMockClient();
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'all_pending' },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
      { tokenFactory: () => 'frozen-scope-token' },
    );
    db.insert(document)
      .values({
        id: 'doc-new',
        paperlessId: 2,
        title: 'New',
        processingStatus: 'completed',
        syncedAt: '2026-07-24T10:00:00.000Z',
      })
      .run();
    const newResult = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-new',
        paperlessId: 2,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedTitle: 'New suggestion',
        appliedStatus: 'pending_review',
        createdAt: '2026-07-24T10:00:00.000Z',
      })
      .returning()
      .get();

    const claimed = claimAiMutationPlan(db, preview.token, 'ai_apply', 'job-frozen');
    expect(claimed.resultIds).toEqual([resultId]);
    expect(claimed.resultIds).not.toContain(newResult.id);
  });

  it('conflicts when a reviewed suggestion is reprocessed before execution', async () => {
    const client = createMockClient();
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
      { tokenFactory: () => 'reprocessed-token' },
    );
    db.update(aiProcessingResult)
      .set({
        suggestedTitle: 'Replacement suggestion',
        createdAt: '2026-07-24T11:00:00.000Z',
      })
      .where(eq(aiProcessingResult.id, resultId))
      .run();

    const result = await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, preview.token, 'ai_apply', 'reprocessed-job'),
      'reprocessed-job',
    );

    expect(result).toMatchObject({ applied: 0, conflicts: 1, failed: 0 });
    expect(result.results[0]).toMatchObject({ conflictFields: ['suggestion'] });
    expect(client.updateDocument).not.toHaveBeenCalled();
  });

  it('rejects expired plans and prevents a different job reusing a claimed plan', async () => {
    const preview = await createAiApplyPlan(
      db,
      createMockClient(),
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
      {
        now: new Date('2026-07-24T10:00:00.000Z'),
        tokenFactory: () => 'single-use-token',
      },
    );
    expect(() =>
      claimAiMutationPlan(
        db,
        preview.token,
        'ai_apply',
        'late-job',
        new Date('2026-07-24T10:16:00.000Z'),
      ),
    ).toThrow('expired');

    const second = await createAiApplyPlan(
      db,
      createMockClient(),
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
      { tokenFactory: () => 'claimed-token' },
    );
    claimAiMutationPlan(db, second.token, 'ai_apply', 'first-job');
    expect(() => claimAiMutationPlan(db, second.token, 'ai_apply', 'other-job')).toThrow('claimed');
  });

  it('rejects a corrupted AI plan with a bounded mutation-plan error', async () => {
    const preview = await createAiApplyPlan(
      db,
      createMockClient(),
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
      { tokenFactory: () => 'corrupt-plan-token' },
    );
    db.update(reviewedMutationPlan).set({ payloadJson: '{"resultIds":' }).run();

    expect(() => claimAiMutationPlan(db, preview.token, 'ai_apply', 'corrupt-job')).toThrow(
      'invalid payload',
    );
  });

  it('allows only one of two file-backed connections to claim an AI plan', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-review-claim-'));
    const databasePath = join(directory, 'claim.sqlite');
    const handle = createDatabaseWithHandle(databasePath);
    try {
      await migrateDatabase(handle.sqlite);
      const fileResultId = seedDocumentAndResult(handle.db);
      handle.db.update(aiProcessingResult).set({ suggestedTitle: 'Reviewed title' }).run();
      const preview = await createAiApplyPlan(
        handle.db,
        createMockClient(),
        { type: 'selected_result_ids', resultIds: [fileResultId] },
        {
          title: true,
          correspondent: false,
          documentType: false,
          tags: false,
          processedTag: false,
          customFieldIds: [],
        },
        {
          now: new Date('2026-07-24T10:00:00.000Z'),
          tokenFactory: () => 'concurrent-ai-review-token-000000000001',
        },
      );
      handle.sqlite.close();
      const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
      const view = new Int32Array(barrier);
      const workers = ['job-one', 'job-two'].map(
        (jobId) =>
          new Worker(new URL('./fixtures/claim-ai-plan-worker.ts', import.meta.url), {
            workerData: { databasePath, token: preview.token, jobId, barrier },
            execArgv: ['--import', 'tsx'],
          }),
      );
      const results = await new Promise<Array<{ status: string; reason?: string }>>(
        (resolve, reject) => {
          let ready = 0;
          const received: Array<{ status: string; reason?: string }> = [];
          for (const worker of workers) {
            worker.on('error', reject);
            worker.on('message', (message: { type: string; status?: string; reason?: string }) => {
              if (message.type === 'ready') {
                ready++;
                if (ready === workers.length) {
                  Atomics.store(view, 0, 1);
                  Atomics.notify(view, 0, workers.length);
                }
              } else if (message.type === 'result' && message.status) {
                received.push({ status: message.status, reason: message.reason });
                if (received.length === workers.length) resolve(received);
              }
            });
          }
        },
      );
      expect(results).toEqual(
        expect.arrayContaining([
          { status: 'claimed', reason: undefined },
          { status: 'rejected', reason: 'claimed' },
        ]),
      );
      await Promise.all(workers.map((worker) => worker.terminate()));
    } finally {
      if (handle.sqlite.open) handle.sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it('reverts only reviewed title and custom field when live applied values still match', async () => {
    const client = createMockClient();
    const applyPreview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [7],
      },
      { tokenFactory: () => 'apply-before-revert' },
    );
    await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, applyPreview.token, 'ai_apply', 'apply-job'),
      'apply-job',
    );
    vi.mocked(client.getDocumentMetadata).mockResolvedValue({
      ...(await client.getDocumentMetadata(1)),
      title: 'Reviewed title',
      customFields: [
        { field: 7, value: 'paid-id' },
        { field: 99, value: 'changed independently' },
      ],
    });

    const revertPreview = await createAiRevertPlan(
      db,
      client,
      [resultId],
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [7],
      },
      { tokenFactory: () => 'revert-token' },
    );
    const reverted = await executeClaimedAiRevertPlan(
      db,
      client,
      claimAiMutationPlan(db, revertPreview.token, 'ai_revert', 'revert-job'),
      'revert-job',
    );

    expect(reverted).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(client.updateDocument).toHaveBeenLastCalledWith(1, {
      title: 'Invoice A',
      customFields: [
        { field: 7, value: 'open-id' },
        { field: 99, value: 'changed independently' },
      ],
    });
    expect(getAiResult(db, resultId)!.appliedStatus).toBe('reverted');
  });

  it('reconciles apply after Paperless success without repeating the remote mutation', async () => {
    const client = createMockClient();
    let live = await client.getDocumentMetadata(1);
    vi.mocked(client.getDocumentMetadata).mockImplementation(async () => live);
    vi.mocked(client.updateDocument).mockImplementation(async (_id, update) => {
      live = {
        ...live,
        title: update.title ?? live.title,
        customFields: update.customFields ?? live.customFields,
      };
    });
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [7],
      },
      { tokenFactory: () => 'crash-apply-token' },
    );
    const claimed = claimAiMutationPlan(db, preview.token, 'ai_apply', 'crash-apply-job');

    const crashed = await executeClaimedAiApplyPlan(db, client, claimed, 'crash-apply-job', {
      afterRemoteMutation: () => {
        throw new Error('simulated process crash');
      },
    });
    expect(crashed.failed).toBe(1);
    expect(client.updateDocument).toHaveBeenCalledTimes(1);

    const recovered = await executeClaimedAiApplyPlan(db, client, claimed, 'crash-apply-job');
    expect(recovered).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(client.updateDocument).toHaveBeenCalledTimes(1);
    expect(getAiResult(db, resultId)!.appliedStatus).toBe('partial');
  });

  it('reconciles revert after Paperless success without repeating the remote mutation', async () => {
    const client = createMockClient();
    let live = await client.getDocumentMetadata(1);
    vi.mocked(client.getDocumentMetadata).mockImplementation(async () => live);
    vi.mocked(client.updateDocument).mockImplementation(async (_id, update) => {
      live = {
        ...live,
        title: update.title ?? live.title,
        customFields: update.customFields ?? live.customFields,
      };
    });
    const applyPreview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [7],
      },
      { tokenFactory: () => 'crash-revert-apply-token' },
    );
    await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, applyPreview.token, 'ai_apply', 'before-revert-job'),
      'before-revert-job',
    );
    const revertPreview = await createAiRevertPlan(
      db,
      client,
      [resultId],
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [7],
      },
      { tokenFactory: () => 'crash-revert-token' },
    );
    const claimed = claimAiMutationPlan(db, revertPreview.token, 'ai_revert', 'crash-revert-job');
    vi.mocked(client.updateDocument).mockClear();

    const crashed = await executeClaimedAiRevertPlan(db, client, claimed, 'crash-revert-job', {
      afterRemoteMutation: () => {
        throw new Error('simulated process crash');
      },
    });
    expect(crashed.failed).toBe(1);
    expect(client.updateDocument).toHaveBeenCalledTimes(1);

    const recovered = await executeClaimedAiRevertPlan(db, client, claimed, 'crash-revert-job');
    expect(recovered).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(client.updateDocument).toHaveBeenCalledTimes(1);
    expect(getAiResult(db, resultId)!.appliedStatus).toBe('reverted');
  });

  it('reconciles a selective custom-field revert after remote success and preserves other applied fields', async () => {
    const client = createMockClient();
    let live: Awaited<ReturnType<PaperlessClient['getDocumentMetadata']>> = {
      ...(await client.getDocumentMetadata(1)),
      customFields: [
        { field: 7, value: 'open-id' },
        { field: 99, value: 'preserve me' },
        { field: 8, value: '2025-01-01' },
      ],
    };
    vi.mocked(client.getDocumentMetadata).mockImplementation(async () => live);
    vi.mocked(client.updateDocument).mockImplementation(async (_id, update) => {
      live = {
        ...live,
        customFields: update.customFields ?? live.customFields,
      };
    });
    const applySelection = {
      title: false,
      correspondent: false,
      documentType: false,
      tags: false,
      processedTag: false,
      customFieldIds: [7, 8],
    };
    const applyPreview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      applySelection,
    );
    await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, applyPreview.token, 'ai_apply', 'selective-cf-apply'),
      'selective-cf-apply',
    );
    expect(live.customFields).toEqual([
      { field: 7, value: 'paid-id' },
      { field: 99, value: 'preserve me' },
      { field: 8, value: '2026-08-01' },
    ]);

    const revertSelection = { ...applySelection, customFieldIds: [7] };
    const revertPreview = await createAiRevertPlan(db, client, [resultId], revertSelection);
    const claimed = claimAiMutationPlan(
      db,
      revertPreview.token,
      'ai_revert',
      'selective-cf-revert',
    );
    vi.mocked(client.updateDocument).mockClear();

    const crashed = await executeClaimedAiRevertPlan(db, client, claimed, 'selective-cf-revert', {
      afterRemoteMutation: () => {
        throw new Error('simulated process crash');
      },
    });
    expect(crashed.failed).toBe(1);
    expect(client.updateDocument).toHaveBeenCalledOnce();
    expect(live.customFields).toEqual([
      { field: 7, value: 'open-id' },
      { field: 99, value: 'preserve me' },
      { field: 8, value: '2026-08-01' },
    ]);

    const recovered = await executeClaimedAiRevertPlan(db, client, claimed, 'selective-cf-revert');

    expect(recovered).toMatchObject({ applied: 1, conflicts: 0, failed: 0 });
    expect(client.updateDocument).toHaveBeenCalledOnce();
    expect(getAiResult(db, resultId)).toMatchObject({
      appliedStatus: 'partial',
      appliedFields: ['customField:8'],
    });
    expect(db.select().from(document).where(eq(document.id, 'doc-1')).get()).toMatchObject({
      customFieldsJson: JSON.stringify([
        { field: 7, value: 'open-id' },
        { field: 99, value: 'preserve me' },
        { field: 8, value: '2026-08-01' },
      ]),
    });
  });

  it('leaves a revert plan retryable after a transient Paperless failure', async () => {
    const client = createMockClient();
    const selection = {
      title: true,
      correspondent: false,
      documentType: false,
      tags: false,
      processedTag: false,
      customFieldIds: [] as number[],
    };
    const applyPreview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      selection,
    );
    await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, applyPreview.token, 'ai_apply', 'revert-transient-apply'),
      'revert-transient-apply',
    );
    vi.mocked(client.getDocumentMetadata).mockResolvedValue({
      ...(await createMockClient().getDocumentMetadata(1)),
      title: 'Reviewed title',
    });
    const revertPreview = await createAiRevertPlan(db, client, [resultId], selection);
    vi.mocked(client.updateDocument).mockRejectedValue(
      new PaperlessApiError('server unavailable', 503),
    );
    const claimed = claimAiMutationPlan(
      db,
      revertPreview.token,
      'ai_revert',
      'revert-transient-job',
    );

    await expect(
      executeClaimedAiRevertPlan(db, client, claimed, 'revert-transient-job'),
    ).rejects.toThrow('server unavailable');
    const plan = db
      .select()
      .from(reviewedMutationPlan)
      .where(eq(reviewedMutationPlan.id, claimed.planId))
      .get()!;
    expect(plan.completedAt).toBeNull();
    expect(plan.consumedAt).toBeNull();
  });

  it('repairs the local cache when replaying after apply status commit', async () => {
    const client = createMockClient();
    let live = await client.getDocumentMetadata(1);
    vi.mocked(client.getDocumentMetadata).mockImplementation(async () => live);
    vi.mocked(client.updateDocument).mockImplementation(async (_id, update) => {
      live = {
        ...live,
        title: update.title ?? live.title,
        customFields: update.customFields ?? live.customFields,
      };
    });
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [7],
      },
    );
    const claimed = claimAiMutationPlan(db, preview.token, 'ai_apply', 'apply-cache-replay');
    await executeClaimedAiApplyPlan(db, client, claimed, 'apply-cache-replay');
    vi.mocked(client.updateDocument).mockClear();
    db.update(document)
      .set({
        title: 'stale local title',
        customFieldsJson: JSON.stringify([{ field: 7, value: 'open-id' }]),
      })
      .where(eq(document.id, 'doc-1'))
      .run();
    db.update(reviewedMutationPlan).set({ completedAt: null, consumedAt: null }).run();

    await executeClaimedAiApplyPlan(db, client, claimed, 'apply-cache-replay');

    expect(client.updateDocument).not.toHaveBeenCalled();
    expect(db.select().from(document).where(eq(document.id, 'doc-1')).get()).toMatchObject({
      title: 'Reviewed title',
      customFieldsJson: JSON.stringify([
        { field: 7, value: 'paid-id' },
        { field: 99, value: 'preserve me' },
      ]),
    });
  });

  it('repairs the local cache when replaying after revert status commit', async () => {
    const client = createMockClient();
    let live = await client.getDocumentMetadata(1);
    vi.mocked(client.getDocumentMetadata).mockImplementation(async () => live);
    vi.mocked(client.updateDocument).mockImplementation(async (_id, update) => {
      live = {
        ...live,
        title: update.title ?? live.title,
        customFields: update.customFields ?? live.customFields,
      };
    });
    const selection = {
      title: true,
      correspondent: false,
      documentType: false,
      tags: false,
      processedTag: false,
      customFieldIds: [7],
    };
    const applyPreview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      selection,
    );
    await executeClaimedAiApplyPlan(
      db,
      client,
      claimAiMutationPlan(db, applyPreview.token, 'ai_apply', 'revert-cache-apply'),
      'revert-cache-apply',
    );
    const revertPreview = await createAiRevertPlan(db, client, [resultId], selection);
    const claimed = claimAiMutationPlan(
      db,
      revertPreview.token,
      'ai_revert',
      'revert-cache-replay',
    );
    await executeClaimedAiRevertPlan(db, client, claimed, 'revert-cache-replay');
    vi.mocked(client.updateDocument).mockClear();
    db.update(document)
      .set({
        title: 'Reviewed title',
        customFieldsJson: JSON.stringify([{ field: 7, value: 'paid-id' }]),
      })
      .where(eq(document.id, 'doc-1'))
      .run();
    db.update(reviewedMutationPlan).set({ completedAt: null, consumedAt: null }).run();

    await executeClaimedAiRevertPlan(db, client, claimed, 'revert-cache-replay');

    expect(client.updateDocument).not.toHaveBeenCalled();
    expect(db.select().from(document).where(eq(document.id, 'doc-1')).get()).toMatchObject({
      title: 'Invoice A',
      customFieldsJson: JSON.stringify([
        { field: 7, value: 'open-id' },
        { field: 99, value: 'preserve me' },
      ]),
    });
  });
});

describe('applyAiResult - safe defaults', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  function seedResultWithNullSuggestions(
    overrides: Partial<{
      suggestedCorrespondent: string | null;
      suggestedDocumentType: string | null;
      suggestedTagsJson: string | null;
    }> = {},
  ): string {
    db.insert(document)
      .values({
        id: 'doc-safe',
        paperlessId: 10,
        title: 'Safe Test Doc',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      })
      .run();

    const result = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-safe',
        paperlessId: 10,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCorrespondent: null,
        suggestedDocumentType: null,
        suggestedTagsJson: '["finance"]',
        confidenceJson: '{"correspondent":0.5,"documentType":0.5,"tags":0.5}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
        ...overrides,
      })
      .returning()
      .get();

    return result.id;
  }

  it('does not clear existing correspondent when suggestion is null (default)', async () => {
    const resultId = seedResultWithNullSuggestions({
      suggestedCorrespondent: null,
      suggestedTagsJson: '["finance"]',
    });
    const client = createMockClient();

    await applyAiResult(db, client, resultId, {
      fields: ['correspondent', 'tags'],
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg).not.toHaveProperty('correspondent');
    expect(updateArg).toHaveProperty('tags');
  });

  it('does not clear existing document type when suggestion is null (default)', async () => {
    const resultId = seedResultWithNullSuggestions({
      suggestedDocumentType: null,
      suggestedTagsJson: '["finance"]',
    });
    const client = createMockClient();

    await applyAiResult(db, client, resultId, {
      fields: ['documentType', 'tags'],
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg).not.toHaveProperty('documentType');
  });

  it('does not clear existing tags when suggestions are empty (default)', async () => {
    const resultId = seedResultWithNullSuggestions({
      suggestedCorrespondent: 'Amazon',
      suggestedTagsJson: '[]',
    });
    const client = createMockClient();

    await applyAiResult(db, client, resultId, {
      fields: ['correspondent', 'tags'],
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg).toHaveProperty('correspondent');
    expect(updateArg).not.toHaveProperty('tags');
  });

  it('clears correspondent when allowClearing is true and suggestion is null', async () => {
    const resultId = seedResultWithNullSuggestions({
      suggestedCorrespondent: null,
      suggestedTagsJson: '["finance"]',
    });
    const client = createMockClient();

    await applyAiResult(db, client, resultId, {
      fields: ['correspondent', 'tags'],
      allowClearing: true,
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg).toHaveProperty('correspondent', null);
  });

  it('does not create new entity when createMissingEntities is false', async () => {
    const resultId = seedResultWithNullSuggestions({
      suggestedCorrespondent: 'HMRC',
      suggestedTagsJson: '["finance"]',
    });
    const client = createMockClient();

    await applyAiResult(db, client, resultId, {
      fields: ['correspondent', 'tags'],
      createMissingEntities: false,
    });

    expect(client.createCorrespondent).not.toHaveBeenCalled();
    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg).not.toHaveProperty('correspondent');
  });

  it('never creates a correspondent named "unknown"', async () => {
    const resultId = seedResultWithNullSuggestions({
      suggestedCorrespondent: 'unknown',
      suggestedTagsJson: '["finance"]',
    });
    const client = createMockClient();

    await applyAiResult(db, client, resultId, {
      fields: ['correspondent', 'tags'],
    });

    expect(client.createCorrespondent).not.toHaveBeenCalled();
    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg).not.toHaveProperty('correspondent');
  });

  it('never creates a tag named "unknown"', async () => {
    const resultId = seedResultWithNullSuggestions({
      suggestedCorrespondent: 'Amazon',
      suggestedTagsJson: '["finance","unknown"]',
    });
    const client = createMockClient();

    await applyAiResult(db, client, resultId, {
      fields: ['correspondent', 'tags'],
    });

    expect(client.createTag).not.toHaveBeenCalledWith('unknown');
    expect(client.createTag).not.toHaveBeenCalledWith('Unknown');
  });
});

describe('applyAiResult - protected tags', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  function seedForProtectedTags(suggestedTags: string[]): string {
    db.insert(document)
      .values({
        id: 'doc-pt',
        paperlessId: 1,
        title: 'Protected Tag Test',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      })
      .run();

    const result = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-pt',
        paperlessId: 1,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCorrespondent: 'Amazon',
        suggestedDocumentType: 'Invoice',
        suggestedTagsJson: JSON.stringify(suggestedTags),
        confidenceJson: '{"correspondent":0.9,"documentType":0.95,"tags":0.8}',
        appliedStatus: 'pending_review',
        promptTokens: 100,
        completionTokens: 50,
        createdAt: '2024-01-01T00:00:00Z',
      })
      .returning()
      .get();

    return result.id;
  }

  function createMockClientWithTags(currentTags: number[] = []) {
    return {
      getCorrespondents: vi
        .fn()
        .mockResolvedValue([{ id: 1, name: 'Amazon', slug: 'amazon', matchingAlgorithm: 0 }]),
      getDocumentTypes: vi
        .fn()
        .mockResolvedValue([{ id: 1, name: 'Invoice', slug: 'invoice', matchingAlgorithm: 0 }]),
      getTags: vi.fn().mockResolvedValue([
        { id: 1, name: 'finance', slug: 'finance', color: '#000' },
        { id: 2, name: 'shopping', slug: 'shopping', color: '#000' },
        { id: 3, name: 'email', slug: 'email', color: '#000' },
      ]),
      createCorrespondent: vi.fn(),
      createDocumentType: vi.fn(),
      createTag: vi
        .fn()
        .mockImplementation((name: string) =>
          Promise.resolve({ id: 99, name, slug: name.toLowerCase(), color: '#000' }),
        ),
      updateDocument: vi.fn().mockResolvedValue(undefined),
      getDocumentMetadata: vi.fn().mockResolvedValue({
        id: 1,
        title: 'Protected Tag Test',
        content: '',
        tags: currentTags,
        correspondent: null,
        documentType: null,
        created: '2024-01-01T00:00:00Z',
        modified: '2024-01-01T00:00:00Z',
        added: '2024-01-01T00:00:00Z',
        originalFileName: null,
        archivedFileName: null,
        archiveSerialNumber: null,
      }),
    } as unknown as PaperlessClient;
  }

  it('filters protected tag from AI suggestions', async () => {
    const resultId = seedForProtectedTags(['finance', 'email']);
    const client = createMockClientWithTags();

    await applyAiResult(db, client, resultId, {
      fields: ['tags'],
      protectedTagsEnabled: true,
      protectedTagNames: ['email'],
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg.tags).toContain(1); // finance
    expect(updateArg.tags).not.toContain(3); // email filtered
  });

  it('preserves protected tag already on document', async () => {
    const resultId = seedForProtectedTags(['finance']);
    const client = createMockClientWithTags([3]); // document has email tag

    await applyAiResult(db, client, resultId, {
      fields: ['tags'],
      protectedTagsEnabled: true,
      protectedTagNames: ['email'],
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg.tags).toContain(1); // finance (from AI)
    expect(updateArg.tags).toContain(3); // email (preserved)
  });

  it('matches protected tags case-insensitively', async () => {
    const resultId = seedForProtectedTags(['finance', 'Email']);
    const client = createMockClientWithTags([3]); // document has email tag (id 3)

    await applyAiResult(db, client, resultId, {
      fields: ['tags'],
      protectedTagsEnabled: true,
      protectedTagNames: ['EMAIL'], // uppercase in config
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg.tags).toContain(1); // finance
    expect(updateArg.tags).toContain(3); // email preserved
    // 'Email' from suggestions should have been filtered (case-insensitive)
    expect(updateArg.tags).toHaveLength(2);
  });

  it('does not filter when protectedTagsEnabled is false', async () => {
    const resultId = seedForProtectedTags(['finance', 'email']);
    const client = createMockClientWithTags();

    await applyAiResult(db, client, resultId, {
      fields: ['tags'],
      protectedTagsEnabled: false,
      protectedTagNames: ['email'],
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg.tags).toContain(1); // finance
    expect(updateArg.tags).toContain(3); // email NOT filtered when disabled
  });

  it('does not filter when protectedTagNames is empty', async () => {
    const resultId = seedForProtectedTags(['finance', 'email']);
    const client = createMockClientWithTags();

    await applyAiResult(db, client, resultId, {
      fields: ['tags'],
      protectedTagsEnabled: true,
      protectedTagNames: [],
    });

    const updateArg = vi.mocked(client.updateDocument).mock.calls[0][1];
    expect(updateArg.tags).toContain(1); // finance
    expect(updateArg.tags).toContain(3); // email not filtered (empty list)
  });
});

describe('rejectAiResult', () => {
  let db: AppDatabase;
  let resultId: string;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
    resultId = seedDocumentAndResult(db);
  });

  it.each(['applied', 'partial', 'rejected', 'reverted', 'skipped'] as const)(
    'leaves every column unchanged when rejecting %s',
    (status) => {
      db.update(aiProcessingResult)
        .set({ appliedStatus: status, preApplyTitle: 'Original', appliedFieldsJson: '["title"]' })
        .where(eq(aiProcessingResult.id, resultId))
        .run();
      const before = db
        .select()
        .from(aiProcessingResult)
        .where(eq(aiProcessingResult.id, resultId))
        .get();
      expect(rejectAiResult(db, resultId)).toBe('not_rejectable');
      expect(
        db.select().from(aiProcessingResult).where(eq(aiProcessingResult.id, resultId)).get(),
      ).toEqual(before);
    },
  );

  it('counts only a pending row in a mixed rejection batch', () => {
    db.update(aiProcessingResult)
      .set({ appliedStatus: 'applied', preApplyTitle: 'Original', appliedFieldsJson: '["title"]' })
      .where(eq(aiProcessingResult.id, resultId))
      .run();
    db.insert(document)
      .values({
        id: 'pending-doc',
        paperlessId: 2,
        title: 'Pending',
        processingStatus: 'completed',
        syncedAt: '2024-01-01T00:00:00Z',
      })
      .run();
    db.insert(aiProcessingResult)
      .values({
        id: 'pending-result',
        documentId: 'pending-doc',
        paperlessId: 2,
        provider: 'openai',
        model: 'test-model',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      })
      .run();
    const before = db
      .select()
      .from(aiProcessingResult)
      .where(eq(aiProcessingResult.id, resultId))
      .get();
    expect(
      batchRejectAiResults(db, [resultId, 'pending-result', 'pending-result', 'missing']),
    ).toBe(1);
    expect(getAiResult(db, 'pending-result')?.appliedStatus).toBe('rejected');
    expect(
      db.select().from(aiProcessingResult).where(eq(aiProcessingResult.id, resultId)).get(),
    ).toEqual(before);
  });

  it('marks result as rejected in DB', () => {
    rejectAiResult(db, resultId);
    const result = getAiResult(db, resultId);
    expect(result!.appliedStatus).toBe('rejected');
  });
});

describe('batchRejectAiResults', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  it('marks all IDs as rejected', () => {
    // Seed multiple docs and results
    db.insert(document)
      .values([
        {
          id: 'doc-a',
          paperlessId: 10,
          title: 'Doc A',
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        },
        {
          id: 'doc-b',
          paperlessId: 11,
          title: 'Doc B',
          processingStatus: 'completed',
          syncedAt: '2024-01-01T00:00:00Z',
        },
      ])
      .run();

    const r1 = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-a',
        paperlessId: 10,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCorrespondent: 'Test',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      })
      .returning()
      .get();

    const r2 = db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-b',
        paperlessId: 11,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedCorrespondent: 'Test',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-01T00:00:00Z',
      })
      .returning()
      .get();

    batchRejectAiResults(db, [r1.id, r2.id]);

    expect(getAiResult(db, r1.id)!.appliedStatus).toBe('rejected');
    expect(getAiResult(db, r2.id)!.appliedStatus).toBe('rejected');
  });
});

describe('document created date apply, bulk default, and revert conflict detection', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    await migrateDatabase(handle.sqlite);
  });

  function seedDatedResult(overrides: Partial<typeof aiProcessingResult.$inferInsert> = {}) {
    db.insert(document)
      .values({
        id: 'doc-dated',
        paperlessId: 501,
        title: 'Invoice 501',
        createdDate: '2024-01-10',
        processingStatus: 'completed',
        syncedAt: '2024-01-11T00:00:00Z',
      })
      .run();

    return db
      .insert(aiProcessingResult)
      .values({
        documentId: 'doc-dated',
        paperlessId: 501,
        provider: 'openai',
        model: 'gpt-5.4-mini',
        suggestedTitle: 'Reviewed Invoice 501',
        currentTitle: 'Invoice 501',
        suggestedCreated: '2024-03-15',
        currentCreated: '2024-01-10',
        confidenceJson: '{"title":0.95,"correspondent":0,"documentType":0,"tags":0,"created":0.92}',
        appliedStatus: 'pending_review',
        createdAt: '2024-01-12T00:00:00Z',
        ...overrides,
      })
      .returning()
      .get().id;
  }

  it('defaults created to false when omitted from selection and writes created only when selected', async () => {
    const { aiFieldSelectionSchema } = await import('../types.js');
    const parsedDefault = aiFieldSelectionSchema.parse({
      title: true,
      correspondent: false,
      documentType: false,
      tags: false,
      processedTag: false,
      customFieldIds: [],
    });
    expect(parsedDefault.created).toBe(false);

    const resultId = seedDatedResult();
    const liveDoc = {
      id: 501,
      title: 'Invoice 501',
      content: '',
      correspondent: null,
      documentType: null,
      tags: [],
      created: '2024-01-10T00:00:00Z',
      modified: '2024-01-10T00:00:00Z',
      added: '2024-01-10T00:00:00Z',
      originalFileName: 'inv.pdf',
      archivedFileName: null,
      archiveSerialNumber: null,
      customFields: [],
    };
    const client = {
      ...createMockClient(),
      getDocumentMetadata: vi.fn().mockImplementation(async () => ({ ...liveDoc })),
      updateDocument: vi.fn().mockImplementation(async (_id, update) => {
        if (update.title !== undefined) liveDoc.title = update.title;
        if (update.created !== undefined) liveDoc.created = update.created;
      }),
    } as unknown as PaperlessClient;

    // Without created selected, Paperless created date stays untouched
    const planWithoutDate = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      {
        title: true,
        correspondent: false,
        documentType: false,
        tags: false,
        processedTag: false,
        customFieldIds: [],
      },
    );
    expect(planWithoutDate.selection.created).toBe(false);
    expect(planWithoutDate.preflight.fieldsChanged.created).toBe(0);

    const claimedWithoutDate = claimAiMutationPlan(db, planWithoutDate.token, 'ai_apply', 'job-1');
    const outcomeWithoutDate = await executeClaimedAiApplyPlan(
      db,
      client,
      claimedWithoutDate,
      'job-1',
    );
    expect(outcomeWithoutDate.applied).toBe(1);
    expect(client.updateDocument).toHaveBeenCalledWith(501, { title: 'Reviewed Invoice 501' });
    expect(liveDoc.created).toBe('2024-01-10T00:00:00Z');
  });

  it('applies selected created date, snapshots preApplyCreated, restores it on revert, and detects live conflicts', async () => {
    const resultId = seedDatedResult();
    const liveDoc = {
      id: 501,
      title: 'Invoice 501',
      content: '',
      correspondent: null,
      documentType: null,
      tags: [],
      created: '2024-01-10T00:00:00Z',
      modified: '2024-01-10T00:00:00Z',
      added: '2024-01-10T00:00:00Z',
      originalFileName: 'inv.pdf',
      archivedFileName: null,
      archiveSerialNumber: null,
      customFields: [],
    };
    const client = {
      ...createMockClient(),
      getDocumentMetadata: vi.fn().mockImplementation(async () => ({ ...liveDoc })),
      updateDocument: vi.fn().mockImplementation(async (_id, update) => {
        if (update.title !== undefined) liveDoc.title = update.title;
        if (update.created !== undefined) liveDoc.created = update.created;
      }),
    } as unknown as PaperlessClient;

    const selection = {
      title: false,
      correspondent: false,
      documentType: false,
      tags: false,
      created: true,
      processedTag: false,
      customFieldIds: [],
    };

    const applyPlan = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      selection,
    );
    expect(applyPlan.preflight.fieldsChanged.created).toBe(1);

    const claimedApply = claimAiMutationPlan(db, applyPlan.token, 'ai_apply', 'job-date-apply');
    const applyOutcome = await executeClaimedAiApplyPlan(
      db,
      client,
      claimedApply,
      'job-date-apply',
    );
    expect(applyOutcome.applied).toBe(1);
    expect(client.updateDocument).toHaveBeenLastCalledWith(501, { created: '2024-03-15' });
    expect(liveDoc.created).toBe('2024-03-15');

    const storedAfterApply = getAiResult(db, resultId)!;
    expect(storedAfterApply.preApplyCreated).toBe('2024-01-10');
    expect(storedAfterApply.appliedCreated).toBe('2024-03-15');
    expect(storedAfterApply.appliedFields).toEqual(['created']);
    expect(
      db
        .select({ createdDate: document.createdDate })
        .from(document)
        .where(eq(document.id, 'doc-dated'))
        .get(),
    ).toEqual({ createdDate: '2024-03-15' });

    // Conflict check 1: live Paperless date changed before revert preview -> preview rejects
    liveDoc.created = '2024-06-01';
    await expect(createAiRevertPlan(db, client, [resultId], selection)).rejects.toThrow(
      /conflicts with live Paperless state/,
    );

    // Conflict check 2: live Paperless date changes between revert preview and execution -> conflict
    liveDoc.created = '2024-03-15T00:00:00Z';
    const conflictedRevertPlan = await createAiRevertPlan(db, client, [resultId], selection);
    liveDoc.created = '2024-07-04';
    const claimedConflictRevert = claimAiMutationPlan(
      db,
      conflictedRevertPlan.token,
      'ai_revert',
      'job-date-revert-conflict',
    );
    const conflictOutcome = await executeClaimedAiRevertPlan(
      db,
      client,
      claimedConflictRevert,
      'job-date-revert-conflict',
    );
    expect(conflictOutcome.conflicts).toBe(1);
    expect(conflictOutcome.results[0]).toEqual({
      resultId,
      status: 'conflict',
      conflictFields: ['created'],
    });
    expect(liveDoc.created).toBe('2024-07-04');

    // Clean revert: Paperless still holds applied date -> restores preApplyCreated
    liveDoc.created = '2024-03-15';
    const revertPlan = await createAiRevertPlan(db, client, [resultId], selection);
    expect(revertPlan.preflight.fieldsChanged.created).toBe(1);
    const claimedRevert = claimAiMutationPlan(db, revertPlan.token, 'ai_revert', 'job-date-revert');
    const revertOutcome = await executeClaimedAiRevertPlan(
      db,
      client,
      claimedRevert,
      'job-date-revert',
    );
    expect(revertOutcome.applied).toBe(1);
    expect(client.updateDocument).toHaveBeenLastCalledWith(501, { created: '2024-01-10' });
    expect(liveDoc.created).toBe('2024-01-10');
    expect(getAiResult(db, resultId)!.appliedStatus).toBe('reverted');
    expect(
      db
        .select({ createdDate: document.createdDate })
        .from(document)
        .where(eq(document.id, 'doc-dated'))
        .get(),
    ).toEqual({ createdDate: '2024-01-10' });
  });

  it('negotiates Paperless API version before patching created_date in legacy revertAiResult on API < v9', async () => {
    const { PaperlessClient: RealPaperlessClient } = await import('../../paperless/client.js');
    const resultId = seedDatedResult({
      appliedStatus: 'partial',
      appliedFieldsJson: JSON.stringify(['created']),
      preApplyCreated: '2024-01-10',
      appliedCreated: '2024-03-15',
    });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 501,
            title: 'Invoice 501',
            content: '',
            tags: [],
            correspondent: null,
            document_type: null,
            created: '2024-03-15T00:00:00Z',
            modified: '2024-03-15T00:00:00Z',
            added: '2024-01-10T00:00:00Z',
            original_file_name: 'inv.pdf',
            archived_file_name: null,
            archive_serial_number: null,
            custom_fields: [],
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Api-Version': '5',
              'X-Version': '2.13.5',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    try {
      const freshClient = new RealPaperlessClient({
        url: 'http://localhost:8000',
        token: 'tok',
      });
      await revertAiResult(db, freshClient, resultId);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[0][0]).toContain('/api/documents/501/?fields=');
      const [patchUrl, patchInit] = fetchSpy.mock.calls[1];
      expect(patchUrl).toBe('http://localhost:8000/api/documents/501/');
      expect(patchInit?.method).toBe('PATCH');
      expect(JSON.parse(String(patchInit?.body))).toMatchObject({
        created_date: '2024-01-10',
      });
      expect(JSON.parse(String(patchInit?.body))).not.toHaveProperty('created');
      expect(getAiResult(db, resultId)!.appliedStatus).toBe('reverted');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('applies frozen plan overrides exactly, records corrected feedback, preserves stored suggestions, and reverts cleanly', async () => {
    const resultId = seedDatedResult({
      appliedStatus: 'pending_review',
      appliedFieldsJson: null,
      preApplyCreated: null,
      appliedCreated: null,
    });
    db.update(aiProcessingResult)
      .set({
        suggestedTitle: 'Suggested Title',
        suggestedCorrespondent: 'Amazon',
        suggestedDocumentType: 'Invoice',
        suggestedTagsJson: '["finance"]',
        suggestedCreated: '2024-03-15',
        suggestedCustomFieldsJson: JSON.stringify([
          { fieldId: 7, value: 'open-id', confidence: 0.9, evidence: 'Fixture' },
        ]),
      })
      .where(eq(aiProcessingResult.id, resultId))
      .run();

    const liveDoc = {
      id: 501,
      title: 'Invoice 501',
      content: '',
      tags: [1],
      correspondent: 1,
      documentType: 1,
      created: '2024-01-10',
      modified: '2024-01-10T00:00:00Z',
      added: '2024-01-10T00:00:00Z',
      originalFileName: null,
      archivedFileName: null,
      archiveSerialNumber: null,
      customFields: [
        { field: 7, value: 'open-id' },
        { field: 99, value: 'preserve me' },
      ],
    };

    const client = {
      ...createMockClient(),
      getDocumentMetadata: vi.fn().mockImplementation(async () => ({
        ...liveDoc,
        tags: [...liveDoc.tags],
        customFields: liveDoc.customFields.map((field) => ({ ...field })),
      })),
      updateDocument: vi.fn().mockImplementation(async (_id, update) => {
        if (update.title !== undefined) liveDoc.title = update.title;
        if (update.correspondent !== undefined) liveDoc.correspondent = update.correspondent;
        if (update.documentType !== undefined) liveDoc.documentType = update.documentType;
        if (update.tags !== undefined) liveDoc.tags = [...update.tags];
        if (update.created !== undefined) liveDoc.created = update.created;
        if (update.customFields !== undefined) liveDoc.customFields = update.customFields;
      }),
    } as unknown as PaperlessClient;

    const selection = {
      title: true,
      correspondent: true,
      documentType: true,
      tags: true,
      created: true,
      processedTag: false,
      customFieldIds: [7],
    };

    // Previewing without applying leaves Paperless and DB unchanged
    const unappliedPreview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      selection,
      {
        overrides: {
          [resultId]: {
            title: 'Unapplied Draft Title',
          },
        },
      },
    );
    expect(unappliedPreview.overrides?.[resultId]).toEqual({ title: 'Unapplied Draft Title' });
    expect(client.updateDocument).not.toHaveBeenCalled();
    expect(getAiResult(db, resultId)!.suggestedTitle).toBe('Suggested Title');
    expect(getAiResult(db, resultId)!.appliedStatus).toBe('pending_review');

    // Now preview and apply full overrides
    const preview = await createAiApplyPlan(
      db,
      client,
      { type: 'selected_result_ids', resultIds: [resultId] },
      selection,
      {
        overrides: {
          [resultId]: {
            title: 'Edited Final Title',
            correspondent: 'Barclays',
            documentType: 'Receipt',
            tags: ['shopping'],
            created: '2024-06-20',
            customFields: [{ fieldId: 7, value: 'Paid' }],
          },
        },
      },
    );

    const claimed = claimAiMutationPlan(db, preview.token, 'ai_apply', 'job-overrides-apply');
    const outcome = await executeClaimedAiApplyPlan(db, client, claimed, 'job-overrides-apply');
    expect(outcome.applied).toBe(1);
    expect(liveDoc).toMatchObject({
      title: 'Edited Final Title',
      correspondent: 2,
      documentType: 2,
      tags: [2],
      created: '2024-06-20',
      customFields: [
        { field: 7, value: 'paid-id' },
        { field: 99, value: 'preserve me' },
      ],
    });

    // Local document cache updated, original suggested* columns kept, feedback recorded
    const localDoc = db.select().from(document).where(eq(document.id, 'doc-dated')).get()!;
    expect(localDoc).toMatchObject({
      title: 'Edited Final Title',
      correspondent: 'Barclays',
      documentType: 'Receipt',
      tagsJson: JSON.stringify(['shopping']),
      createdDate: '2024-06-20',
    });

    const stored = getAiResult(db, resultId)!;
    expect(stored.suggestedTitle).toBe('Suggested Title');
    expect(stored.suggestedCorrespondent).toBe('Amazon');
    expect(stored.suggestedDocumentType).toBe('Invoice');
    expect(stored.suggestedTags).toEqual(['finance']);
    expect(stored.suggestedCreated).toBe('2024-03-15');
    expect(stored.appliedTitle).toBe('Edited Final Title');
    expect(stored.appliedCorrespondentId).toBe(2);
    expect(stored.appliedDocumentTypeId).toBe(2);
    expect(stored.appliedCreated).toBe('2024-06-20');

    const feedbackSummary = getFeedbackSummary(db);
    expect(feedbackSummary.corrections).toBe(1);
    expect(feedbackSummary.topCorrectionPatterns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'title',
          suggestedValue: 'Suggested Title',
          correctedValue: 'Edited Final Title',
          count: 1,
        }),
        expect.objectContaining({
          field: 'correspondent',
          suggestedValue: 'Amazon',
          correctedValue: 'Barclays',
          count: 1,
        }),
        expect.objectContaining({
          field: 'created',
          suggestedValue: '2024-03-15',
          correctedValue: '2024-06-20',
          count: 1,
        }),
      ]),
    );

    // Reverting restores pre-apply Paperless state cleanly
    const revertPlan = await createAiRevertPlan(db, client, [resultId], selection);
    const claimedRevert = claimAiMutationPlan(
      db,
      revertPlan.token,
      'ai_revert',
      'job-overrides-revert',
    );
    const revertOutcome = await executeClaimedAiRevertPlan(
      db,
      client,
      claimedRevert,
      'job-overrides-revert',
    );
    expect(revertOutcome.applied).toBe(1);
    expect(liveDoc).toMatchObject({
      title: 'Invoice 501',
      correspondent: 1,
      documentType: 1,
      tags: [1],
      created: '2024-01-10',
      customFields: [
        { field: 7, value: 'open-id' },
        { field: 99, value: 'preserve me' },
      ],
    });
  });
});
