import { untrack } from 'svelte';
import { SvelteSet, SvelteMap } from 'svelte/reactivity';
import type {
  AiFieldOverrides,
  AiFieldSelection,
  AiInboxResultDetail,
  AiResultDetail,
  AiResultSummary,
} from '@paperless-dedupe/core';

// Re-export core types for convenience
export type { AiResultSummary, AiResultDetail };

export interface Toast {
  id: string;
  type: 'success' | 'error' | 'warning' | 'info';
  message: string;
  detail?: string;
}

// ── Selection State ──
export const selectedIds = new SvelteSet<string>();
type BatchCustomField = Pick<
  AiResultSummary['suggestedCustomFields'][number],
  'fieldId' | 'fieldName'
>;
const batchFieldsByResult = new SvelteMap<string, BatchCustomField[]>();

/** Refresh choices for the visible page without dropping selected results on other pages. */
export function syncSelectedBatchCustomFields(results: readonly AiResultSummary[]): void {
  const ids = new SvelteSet(selectedIds);
  untrack(() => {
    for (const id of batchFieldsByResult.keys()) {
      if (!ids.has(id)) batchFieldsByResult.delete(id);
    }
    for (const { id, suggestedCustomFields } of results) {
      if (ids.has(id)) {
        batchFieldsByResult.set(
          id,
          suggestedCustomFields.map(({ fieldId, fieldName }) => ({ fieldId, fieldName })),
        );
      }
    }
  });
}

/** Names for the selected results, including those on other cursor pages. */
export function getSelectedBatchCustomFields(): Array<[number, string]> {
  const names = new SvelteMap<number, string>();
  for (const id of selectedIds) {
    for (const { fieldId, fieldName } of batchFieldsByResult.get(id) ?? []) {
      if (fieldName || !names.has(fieldId)) {
        names.set(fieldId, fieldName || `Custom field #${fieldId}`);
      }
    }
  }
  return [...names].sort(([aId, aName], [bId, bName]) => aName.localeCompare(bName) || aId - bId);
}

// ── Active Detail State ──
export const activeReviewState = $state<{
  resultId: string | null;
  detail: (AiResultDetail | AiInboxResultDetail) | null;
  loadState: 'idle' | 'loading' | 'loaded' | 'error';
}>({
  resultId: null,
  detail: null,
  loadState: 'idle',
});

export function getActiveResultId(): string | null {
  return activeReviewState.resultId;
}

// ── Toasts ──
let _toasts = $state<Toast[]>([]);
export function getToasts(): Toast[] {
  return _toasts;
}

// ── Field Selections for Partial Apply ──
export const fieldSelections = new SvelteMap<string, AiFieldSelection>();

// ── Apply-Time Inline Draft Overrides (never persisted until preflight + apply) ──
export interface AiFieldDraft {
  title?: string;
  correspondent?: string;
  documentType?: string;
  tags?: string[];
  created?: string;
  customFields?: Record<number, string | boolean>;
}

export interface DescribedAiOverride {
  key: string;
  label: string;
  value: string;
  tokens?: string[];
}

export function normalizeTagDraft(tags: readonly string[]): string[] {
  const seen = new SvelteSet<string>();
  const normalized: string[] = [];
  for (const entry of tags) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

export function areTagListsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

export function addTagToList(tags: readonly string[], rawTag: string): string[] {
  const trimmed = rawTag.trim();
  if (!trimmed) return [...tags];
  const lower = trimmed.toLowerCase();
  if (tags.some((existing) => existing.trim().toLowerCase() === lower)) {
    return [...tags];
  }
  return [...tags, trimmed];
}

export function removeTagFromList(tags: readonly string[], index: number): string[] {
  return tags.filter((_, i) => i !== index);
}

export const fieldDrafts = new SvelteMap<string, AiFieldDraft>();

export function setFieldDraft(resultId: string, draft: AiFieldDraft): void {
  const hasCustom = draft.customFields !== undefined && Object.keys(draft.customFields).length > 0;
  if (
    draft.title === undefined &&
    draft.correspondent === undefined &&
    draft.documentType === undefined &&
    draft.tags === undefined &&
    draft.created === undefined &&
    !hasCustom
  ) {
    fieldDrafts.delete(resultId);
    return;
  }
  fieldDrafts.set(resultId, draft);
}

export function clearFieldDraft(resultId: string): void {
  fieldDrafts.delete(resultId);
}

export function buildAiOverridesFromDraft(
  result: Pick<
    AiResultSummary,
    | 'suggestedTitle'
    | 'suggestedCorrespondent'
    | 'suggestedDocumentType'
    | 'suggestedTags'
    | 'suggestedCreated'
    | 'suggestedCustomFields'
  >,
  selection: AiFieldSelection,
  draft: AiFieldDraft | undefined,
): AiFieldOverrides | undefined {
  if (!draft) return undefined;
  const overrides: AiFieldOverrides = {};

  if (selection.title && draft.title !== undefined) {
    if (draft.title.trim() !== (result.suggestedTitle ?? '').trim()) {
      overrides.title = draft.title;
    }
  }
  if (selection.correspondent && draft.correspondent !== undefined) {
    if (draft.correspondent.trim() !== (result.suggestedCorrespondent ?? '').trim()) {
      overrides.correspondent = draft.correspondent;
    }
  }
  if (selection.documentType && draft.documentType !== undefined) {
    if (draft.documentType.trim() !== (result.suggestedDocumentType ?? '').trim()) {
      overrides.documentType = draft.documentType;
    }
  }
  if (selection.tags && draft.tags !== undefined) {
    const normalizedTags = normalizeTagDraft(draft.tags);
    const baselineTags = normalizeTagDraft(result.suggestedTags);
    if (!areTagListsEqual(normalizedTags, baselineTags)) {
      overrides.tags = normalizedTags;
    }
  }
  if (selection.created && draft.created !== undefined) {
    if (draft.created.trim() !== (result.suggestedCreated ?? '').trim()) {
      overrides.created = draft.created.trim();
    }
  }
  if (draft.customFields) {
    const customOverrides: NonNullable<AiFieldOverrides['customFields']> = [];
    for (const fieldId of selection.customFieldIds) {
      if (!Object.hasOwn(draft.customFields, fieldId)) continue;
      const rawValue = draft.customFields[fieldId];
      const original = result.suggestedCustomFields.find((field) => field.fieldId === fieldId);
      if (typeof original?.value === 'boolean') {
        const nextValue = Boolean(rawValue);
        if (nextValue !== original.value) {
          customOverrides.push({ fieldId, value: nextValue });
        }
      } else if (typeof original?.value === 'number') {
        const trimmed = String(rawValue).trim();
        const nextValue =
          trimmed !== '' && Number.isFinite(Number(trimmed)) ? Number(trimmed) : String(rawValue);
        if (nextValue !== original.value) {
          customOverrides.push({ fieldId, value: nextValue });
        }
      } else {
        const nextValue = String(rawValue);
        if (nextValue.trim() !== String(original?.value ?? '').trim()) {
          customOverrides.push({ fieldId, value: nextValue });
        }
      }
    }
    if (customOverrides.length > 0) {
      overrides.customFields = customOverrides;
    }
  }

  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

export function describeAiOverrides(
  overridesByResultId: Record<string, AiFieldOverrides> | undefined,
  results: ReadonlyArray<Pick<AiResultSummary, 'id' | 'documentTitle' | 'suggestedCustomFields'>>,
): DescribedAiOverride[] {
  if (!overridesByResultId) return [];
  const entries = Object.entries(overridesByResultId);
  if (entries.length === 0) return [];
  const multi = entries.length > 1;
  const byId = new SvelteMap(results.map((item) => [item.id, item]));
  const items: DescribedAiOverride[] = [];

  for (const [resultId, override] of entries) {
    const result = byId.get(resultId);
    const prefix = multi && result ? `${result.documentTitle} · ` : '';
    if (override.title !== undefined) {
      items.push({
        key: `${resultId}:title`,
        label: `${prefix}Title`,
        value: override.title,
      });
    }
    if (override.correspondent !== undefined) {
      items.push({
        key: `${resultId}:correspondent`,
        label: `${prefix}Correspondent`,
        value: override.correspondent ?? '(clear)',
      });
    }
    if (override.documentType !== undefined) {
      items.push({
        key: `${resultId}:documentType`,
        label: `${prefix}Document type`,
        value: override.documentType ?? '(clear)',
      });
    }
    if (override.tags !== undefined) {
      items.push({
        key: `${resultId}:tags`,
        label: `${prefix}Tags`,
        value: override.tags.length > 0 ? override.tags.join(', ') : '(clear)',
        ...(override.tags.length > 0 ? { tokens: [...override.tags] } : {}),
      });
    }
    if (override.created !== undefined) {
      items.push({
        key: `${resultId}:documentDate`,
        label: `${prefix}Document date`,
        value: override.created,
      });
    }
    if (override.customFields !== undefined) {
      for (const cf of override.customFields) {
        const fieldName = result?.suggestedCustomFields.find(
          (candidate) => candidate.fieldId === cf.fieldId,
        )?.fieldName;
        items.push({
          key: `${resultId}:customField:${cf.fieldId}`,
          label: `${prefix}${fieldName ?? `Custom field #${cf.fieldId}`}`,
          value: Array.isArray(cf.value) ? cf.value.join(', ') : String(cf.value ?? ''),
        });
      }
    }
  }

  return items;
}

interface ExtractEnabled {
  title: boolean;
  correspondent: boolean;
  documentType: boolean;
  tags: boolean;
  created?: boolean;
  customFields: boolean;
  processedTag?: boolean;
}

/**
 * Bulk apply never preselects any field, including document date suggestions.
 */
export function createDefaultBatchFieldSelection(): AiFieldSelection {
  return {
    title: false,
    correspondent: false,
    documentType: false,
    tags: false,
    created: false,
    processedTag: false,
    customFieldIds: [],
  };
}

/** Retry standard metadata and suggested custom fields, but never the document date. */
export function createRetryApplySelection(
  result: Pick<AiResultSummary, 'suggestedCustomFields'>,
): AiFieldSelection {
  return {
    ...createDefaultBatchFieldSelection(),
    title: true,
    correspondent: true,
    documentType: true,
    tags: true,
    customFieldIds: [
      ...new SvelteSet(result.suggestedCustomFields.map((field) => field.fieldId)),
    ].sort((a, b) => a - b),
  };
}

/**
 * Build a reviewed revert selection from the audited `appliedFields` recorded on an AI result.
 * Returns null when no revertible field was recorded.
 */
export function createRevertSelectionFromAppliedFields(
  appliedFields: readonly string[] | null | undefined,
): AiFieldSelection | null {
  if (!appliedFields || appliedFields.length === 0) return null;
  const customFieldIds = appliedFields
    .filter((field) => field.startsWith('customField:'))
    .map((field) => Number(field.slice('customField:'.length)))
    .filter((id) => Number.isInteger(id) && id > 0)
    .filter((id, index, list) => list.indexOf(id) === index)
    .sort((a, b) => a - b);

  const selection: AiFieldSelection = {
    title: appliedFields.includes('title'),
    correspondent: appliedFields.includes('correspondent'),
    documentType: appliedFields.includes('documentType'),
    tags: appliedFields.includes('tags'),
    created: appliedFields.includes('created'),
    processedTag: appliedFields.some(
      (field) => field === 'processedTag' || field.startsWith('processedTag:'),
    ),
    customFieldIds,
  };

  if (
    !selection.title &&
    !selection.correspondent &&
    !selection.documentType &&
    !selection.tags &&
    !selection.created &&
    !selection.processedTag &&
    selection.customFieldIds.length === 0
  ) {
    return null;
  }

  return selection;
}

export function createDefaultFieldSelection(
  result: AiResultSummary,
  extractEnabled: ExtractEnabled = {
    title: true,
    correspondent: true,
    documentType: true,
    tags: true,
    created: true,
    customFields: true,
    processedTag: false,
  },
): AiFieldSelection {
  return {
    title: Boolean(result.suggestedTitle && extractEnabled.title),
    correspondent: Boolean(result.suggestedCorrespondent && extractEnabled.correspondent),
    documentType: Boolean(result.suggestedDocumentType && extractEnabled.documentType),
    tags: result.suggestedTags.length > 0 && extractEnabled.tags,
    created: Boolean(result.suggestedCreated && (extractEnabled.created ?? true)),
    // Adding an operational marker must always be a conscious review choice.
    processedTag: false,
    customFieldIds: extractEnabled.customFields
      ? result.suggestedCustomFields.map((field) => field.fieldId).sort((a, b) => a - b)
      : [],
  };
}

export function toggleAiFieldSelection(
  selection: AiFieldSelection,
  field: string,
): AiFieldSelection {
  if (field.startsWith('customField:')) {
    const id = Number(field.slice('customField:'.length));
    const hasId = selection.customFieldIds.includes(id);
    return {
      ...selection,
      customFieldIds: (hasId
        ? selection.customFieldIds.filter((fieldId) => fieldId !== id)
        : [...selection.customFieldIds, id]
      ).sort((a, b) => a - b),
    };
  }
  if (
    field === 'title' ||
    field === 'correspondent' ||
    field === 'documentType' ||
    field === 'tags' ||
    field === 'created' ||
    field === 'processedTag'
  ) {
    return { ...selection, [field]: !selection[field] };
  }
  return selection;
}

// ── Selection Functions ──
export function toggleSelection(id: string): void {
  if (selectedIds.has(id)) {
    selectedIds.delete(id);
  } else {
    selectedIds.add(id);
  }
}

export function selectAllIds(ids: string[]): void {
  for (const id of ids) selectedIds.add(id);
}

export function clearSelection(ids: Iterable<string>): void {
  for (const id of ids) selectedIds.delete(id);
}

export function removeSelection(id: string): void {
  selectedIds.delete(id);
}

// ── Detail Functions ──
export function selectResult(id: string): void {
  activeReviewState.resultId = id;
  activeReviewState.detail = null;
  activeReviewState.loadState = 'loading';
}

export function closeDetail(): void {
  activeReviewState.resultId = null;
  activeReviewState.detail = null;
  activeReviewState.loadState = 'idle';
}

// ── Toast Functions ──
let toastCounter = 0;

export function addToast(
  type: Toast['type'],
  message: string,
  detail?: string,
  durationMs?: number,
): void {
  const id = `toast-${++toastCounter}`;
  _toasts = [..._toasts, { id, type, message, detail }];

  const duration = durationMs ?? (type === 'error' ? 10000 : 5000);
  setTimeout(() => dismissToast(id), duration);
}

export function dismissToast(id: string): void {
  _toasts = _toasts.filter((t) => t.id !== id);
}

// ── Keyboard Nav Functions ──
export function selectNextResult(results: AiResultSummary[]): void {
  if (results.length === 0) return;
  const currentIndex = results.findIndex((r) => r.id === activeReviewState.resultId);
  const nextIndex = currentIndex < results.length - 1 ? currentIndex + 1 : 0;
  selectResult(results[nextIndex].id);
}

export function selectPrevResult(results: AiResultSummary[]): void {
  if (results.length === 0) return;
  const currentIndex = results.findIndex((r) => r.id === activeReviewState.resultId);
  const prevIndex = currentIndex > 0 ? currentIndex - 1 : results.length - 1;
  selectResult(results[prevIndex].id);
}

// ── Field Selection Functions ──
export function initializeFieldSelection(
  resultId: string,
  result: AiResultSummary,
  extractEnabled?: ExtractEnabled,
): AiFieldSelection {
  const existing = fieldSelections.get(resultId);
  if (existing) return existing;
  const selection = createDefaultFieldSelection(result, extractEnabled);
  fieldSelections.set(resultId, selection);
  return selection;
}

export function toggleField(resultId: string, field: string): void {
  const selection = fieldSelections.get(resultId);
  if (!selection) return;
  fieldSelections.set(resultId, toggleAiFieldSelection(selection, field));
}

export function setFieldSelection(resultId: string, selection: AiFieldSelection): void {
  fieldSelections.set(resultId, selection);
}

// ── Cleanup ──
export function resetStore(): void {
  selectedIds.clear();
  batchFieldsByResult.clear();
  activeReviewState.resultId = null;
  activeReviewState.detail = null;
  activeReviewState.loadState = 'idle';
  _toasts = [];
  fieldSelections.clear();
  fieldDrafts.clear();
}
