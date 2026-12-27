import { afterEach, describe, expect, it } from 'vitest';
import {
  addTagToList,
  buildAiOverridesFromDraft,
  clearFieldDraft,
  createDefaultBatchFieldSelection,
  createDefaultFieldSelection,
  createRetryApplySelection,
  createRevertSelectionFromAppliedFields,
  describeAiOverrides,
  fieldDrafts,
  fieldSelections,
  initializeFieldSelection,
  removeTagFromList,
  resetStore,
  clearSelection,
  removeSelection,
  selectAllIds,
  selectedIds,
  setFieldDraft,
  toggleAiFieldSelection,
  type AiResultSummary,
} from './AiReviewStore.svelte';

describe('AI field selection', () => {
  afterEach(() => resetStore());
  const result = {
    suggestedTitle: 'New title',
    suggestedCorrespondent: 'Alice',
    suggestedDocumentType: null,
    suggestedTags: ['finance'],
    suggestedCreated: '2024-03-15',
    suggestedCustomFields: [
      { fieldId: 9, fieldName: 'Invoice number', value: 'INV-1', confidence: 0.9 },
      { fieldId: 3, fieldName: 'Amount', value: 10, confidence: 0.8 },
    ],
  } as never;

  it('creates explicit processed-tag and per-custom-field review state', () => {
    expect(
      createDefaultFieldSelection(result, {
        title: true,
        correspondent: true,
        documentType: true,
        tags: true,
        created: true,
        customFields: true,
        processedTag: true,
      }),
    ).toEqual({
      title: true,
      correspondent: true,
      documentType: false,
      tags: true,
      created: true,
      processedTag: false,
      customFieldIds: [3, 9],
    });
  });

  it('never preselects document date in bulk apply defaults and respects extractEnabled.created', () => {
    expect(createDefaultBatchFieldSelection()).toEqual({
      title: false,
      correspondent: false,
      documentType: false,
      tags: false,
      created: false,
      processedTag: false,
      customFieldIds: [],
    });

    const disabled = createDefaultFieldSelection(result, {
      title: true,
      correspondent: true,
      documentType: true,
      tags: true,
      created: false,
      customFields: true,
    });
    expect(disabled.created).toBe(false);

    const toggled = toggleAiFieldSelection(disabled, 'created');
    expect(toggled.created).toBe(true);
  });

  it('custom field parity: history retry includes suggested field IDs but never the date', () => {
    const buildRetrySelection: (
      result: Pick<AiResultSummary, 'suggestedCustomFields'>,
    ) => ReturnType<typeof createRetryApplySelection> = createRetryApplySelection;
    expect(buildRetrySelection(result)).toEqual({
      title: true,
      correspondent: true,
      documentType: true,
      tags: true,
      created: false,
      processedTag: false,
      customFieldIds: [3, 9],
    });
  });

  it('derives reviewed revert field selections from audited appliedFields', () => {
    expect(createRevertSelectionFromAppliedFields(null)).toBeNull();
    expect(createRevertSelectionFromAppliedFields([])).toBeNull();
    expect(createRevertSelectionFromAppliedFields(['unknownField'])).toBeNull();

    expect(createRevertSelectionFromAppliedFields(['created'])).toEqual({
      title: false,
      correspondent: false,
      documentType: false,
      tags: false,
      created: true,
      processedTag: false,
      customFieldIds: [],
    });

    expect(
      createRevertSelectionFromAppliedFields([
        'title',
        'created',
        'processedTag:12',
        'customField:9',
        'customField:3',
      ]),
    ).toEqual({
      title: true,
      correspondent: false,
      documentType: false,
      tags: false,
      created: true,
      processedTag: true,
      customFieldIds: [3, 9],
    });
  });

  it('toggles one custom field without changing any other reviewed field', () => {
    const original = createDefaultFieldSelection(result);
    const changed = toggleAiFieldSelection(original, 'customField:9');

    expect(changed.customFieldIds).toEqual([3]);
    expect(changed.title).toBe(true);
    expect(original.customFieldIds).toEqual([3, 9]);
  });

  it('initializes once and preserves the reviewer selection across drawer reloads', () => {
    initializeFieldSelection('result-1', result);
    fieldSelections.set('result-1', {
      ...fieldSelections.get('result-1')!,
      correspondent: false,
    });

    initializeFieldSelection('result-1', result);

    expect(fieldSelections.get('result-1')?.correspondent).toBe(false);
  });

  it('keeps explicit selections from other cursor pages', () => {
    selectedIds.add('page-one');
    selectedIds.add('page-two');

    expect([...selectedIds]).toEqual(['page-one', 'page-two']);
  });

  it('adds and removes only visible IDs without clearing another cursor page', () => {
    selectAllIds(['page-one']);
    selectAllIds(['page-two']);
    clearSelection(['page-two']);

    expect([...selectedIds]).toEqual(['page-one']);
  });

  it('prunes a rejected result without changing other selected IDs', () => {
    selectedIds.add('rejected');
    selectedIds.add('keep');

    removeSelection('rejected');

    expect([...selectedIds]).toEqual(['keep']);
  });

  it('builds apply-time overrides only for checked edited fields and discards cleared drafts', () => {
    const selection = createDefaultFieldSelection(result);

    // Unedited draft yields undefined
    expect(buildAiOverridesFromDraft(result, selection, {})).toBeUndefined();
    expect(
      buildAiOverridesFromDraft(result, selection, {
        title: 'New title',
        tags: ['finance'],
      }),
    ).toBeUndefined();

    // Edited fields respect selection checkboxes and pass invalid values through to preflight
    setFieldDraft('result-1', {
      title: 'Edited title',
      correspondent: 'Bob Industries',
      tags: ['finance', 'tax'],
      created: '2026-02-30',
      customFields: {
        3: 'not-a-number',
        9: 'INV-9',
      },
    });
    const withoutTitleSelection = { ...selection, title: false };
    const overrides = buildAiOverridesFromDraft(
      result,
      withoutTitleSelection,
      fieldDrafts.get('result-1'),
    );
    expect(overrides).toEqual({
      correspondent: 'Bob Industries',
      tags: ['finance', 'tax'],
      created: '2026-02-30',
      customFields: [
        { fieldId: 3, value: 'not-a-number' },
        { fieldId: 9, value: 'INV-9' },
      ],
    });

    expect(
      describeAiOverrides({ 'result-1': overrides! }, [
        {
          id: 'result-1',
          documentTitle: 'Doc 1',
          suggestedCustomFields: (result as AiResultSummary).suggestedCustomFields,
        },
      ]),
    ).toEqual([
      { key: 'result-1:correspondent', label: 'Correspondent', value: 'Bob Industries' },
      {
        key: 'result-1:tags',
        label: 'Tags',
        value: 'finance, tax',
        tokens: ['finance', 'tax'],
      },
      { key: 'result-1:documentDate', label: 'Document date', value: '2026-02-30' },
      { key: 'result-1:customField:3', label: 'Amount', value: 'not-a-number' },
      { key: 'result-1:customField:9', label: 'Invoice number', value: 'INV-9' },
    ]);

    clearFieldDraft('result-1');
    expect(fieldDrafts.get('result-1')).toBeUndefined();
  });

  it('preserves commas inside individual tag names across draft edits, overrides, and preflight preview', () => {
    const commaResult = {
      suggestedTitle: 'New title',
      suggestedCorrespondent: 'Alice',
      suggestedDocumentType: null,
      suggestedTags: ['Accounts, Europe', 'invoice'],
      suggestedCreated: '2024-03-15',
      suggestedCustomFields: [],
    } as never;
    const selection = createDefaultFieldSelection(commaResult);

    // Removing 'invoice' and adding 'receipt' keeps 'Accounts, Europe' intact as one token
    const afterRemove = removeTagFromList(['Accounts, Europe', 'invoice'], 1);
    const afterAdd = addTagToList(afterRemove, 'receipt');
    expect(afterAdd).toEqual(['Accounts, Europe', 'receipt']);

    // Adding a comma-containing tag or duplicate/blank tag preserves token boundaries cleanly
    expect(addTagToList(afterAdd, ' ACCOUNTS, europe ')).toEqual(['Accounts, Europe', 'receipt']);
    expect(addTagToList(afterAdd, '   ')).toEqual(['Accounts, Europe', 'receipt']);

    setFieldDraft('result-comma', { tags: afterAdd });
    const overrides = buildAiOverridesFromDraft(
      commaResult,
      selection,
      fieldDrafts.get('result-comma'),
    );
    expect(overrides).toEqual({
      tags: ['Accounts, Europe', 'receipt'],
    });

    const described = describeAiOverrides({ 'result-comma': overrides! }, [
      {
        id: 'result-comma',
        documentTitle: 'Doc Comma',
        suggestedCustomFields: [],
      },
    ]);
    expect(described).toEqual([
      {
        key: 'result-comma:tags',
        label: 'Tags',
        value: 'Accounts, Europe, receipt',
        tokens: ['Accounts, Europe', 'receipt'],
      },
    ]);

    // Clearing all tags still emits an empty array override and '(clear)' description
    const cleared = buildAiOverridesFromDraft(commaResult, selection, { tags: [] });
    expect(cleared).toEqual({ tags: [] });
    expect(
      describeAiOverrides({ 'result-comma': cleared! }, [
        { id: 'result-comma', documentTitle: 'Doc Comma', suggestedCustomFields: [] },
      ]),
    ).toEqual([{ key: 'result-comma:tags', label: 'Tags', value: '(clear)' }]);
  });

  it('assigns distinct field keys when both document title and a custom field named Title are edited', () => {
    const edited = describeAiOverrides(
      {
        'result-1': {
          title: 'Edited document title',
          customFields: [{ fieldId: 12, value: 'Dr.' }],
        },
      },
      [
        {
          id: 'result-1',
          documentTitle: 'Doc 1',
          suggestedCustomFields: [
            { fieldId: 12, fieldName: 'Title', value: 'Mr.', confidence: 0.9, evidence: 'Header' },
          ],
        },
      ],
    );

    expect(edited).toEqual([
      { key: 'result-1:title', label: 'Title', value: 'Edited document title' },
      { key: 'result-1:customField:12', label: 'Title', value: 'Dr.' },
    ]);
    expect(new Set(edited.map((entry) => entry.key)).size).toBe(2);
  });
});
