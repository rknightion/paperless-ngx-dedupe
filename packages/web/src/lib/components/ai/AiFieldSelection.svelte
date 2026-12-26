<script lang="ts">
  import type {
    AiFieldSelection,
    AiInboxResultDetail,
    AiResultDetail,
  } from '@paperless-dedupe/core';
  import type { AiFieldDraft } from './AiReviewStore.svelte';

  interface Props {
    result: AiResultDetail | AiInboxResultDetail;
    selection: AiFieldSelection;
    draft?: AiFieldDraft;
    extractEnabled: {
      title: boolean;
      correspondent: boolean;
      documentType: boolean;
      tags: boolean;
      created?: boolean;
      customFields: boolean;
      processedTag?: boolean;
    };
    disabled?: boolean;
    onchange: (selection: AiFieldSelection) => void;
    ondraftchange?: (draft: AiFieldDraft) => void;
  }

  let {
    result,
    selection,
    draft = {},
    extractEnabled,
    disabled = false,
    onchange,
    ondraftchange,
  }: Props = $props();

  const inputClass =
    'border-border-hover bg-surface-raised text-ink placeholder:text-muted h-8 w-full rounded-md border px-2 text-sm';

  const display = (value: unknown): string => {
    const text = Array.isArray(value) ? value.map(String).join(', ') : String(value ?? '(none)');
    return text.length > 240 ? `${text.slice(0, 237)}...` : text;
  };

  function toggle(field: keyof Omit<AiFieldSelection, 'customFieldIds'>): void {
    onchange({ ...selection, [field]: !selection[field] });
  }

  function toggleCustomField(fieldId: number): void {
    const ids = selection.customFieldIds.includes(fieldId)
      ? selection.customFieldIds.filter((id) => id !== fieldId)
      : [...selection.customFieldIds, fieldId].sort((a, b) => a - b);
    onchange({ ...selection, customFieldIds: ids });
  }

  function updateDraftField(
    key: 'title' | 'correspondent' | 'documentType' | 'tagsText' | 'created',
    value: string,
  ): void {
    ondraftchange?.({ ...draft, [key]: value });
  }

  function resetDraftField(
    key: 'title' | 'correspondent' | 'documentType' | 'tagsText' | 'created',
  ): void {
    const next: AiFieldDraft = { ...draft };
    delete next[key];
    ondraftchange?.(next);
  }

  function updateCustomFieldDraft(fieldId: number, value: string | boolean): void {
    ondraftchange?.({
      ...draft,
      customFields: {
        ...draft.customFields,
        [fieldId]: value,
      },
    });
  }

  function resetCustomFieldDraft(fieldId: number): void {
    if (!draft.customFields) return;
    const nextCustomFields = { ...draft.customFields };
    delete nextCustomFields[fieldId];
    const next: AiFieldDraft = { ...draft };
    if (Object.keys(nextCustomFields).length > 0) {
      next.customFields = nextCustomFields;
    } else {
      delete next.customFields;
    }
    ondraftchange?.(next);
  }

  const isTitleEdited = $derived(
    draft.title !== undefined && draft.title.trim() !== (result.suggestedTitle ?? '').trim(),
  );
  const isCorrespondentEdited = $derived(
    draft.correspondent !== undefined &&
      draft.correspondent.trim() !== (result.suggestedCorrespondent ?? '').trim(),
  );
  const isDocumentTypeEdited = $derived(
    draft.documentType !== undefined &&
      draft.documentType.trim() !== (result.suggestedDocumentType ?? '').trim(),
  );
  const isTagsEdited = $derived(
    draft.tagsText !== undefined &&
      draft.tagsText.trim() !== result.suggestedTags.join(', ').trim(),
  );
  const isCreatedEdited = $derived(
    draft.created !== undefined && draft.created.trim() !== (result.suggestedCreated ?? '').trim(),
  );

  function isCustomFieldEdited(fieldId: number, originalValue: unknown): boolean {
    if (!draft.customFields || !Object.hasOwn(draft.customFields, fieldId)) return false;
    const current = draft.customFields[fieldId];
    if (typeof originalValue === 'boolean') return Boolean(current) !== originalValue;
    return String(current).trim() !== String(originalValue ?? '').trim();
  }
</script>

<fieldset class="space-y-3" {disabled} aria-describedby="field-selection-help">
  <legend class="text-ink text-sm font-semibold">Choose fields to apply</legend>
  <p id="field-selection-help" class="text-muted text-sm">
    Only checked fields are included in the reviewed plan.
  </p>

  {#if extractEnabled.title && result.suggestedTitle}
    <div class="border-border bg-surface grid gap-1.5 border p-3">
      <div class="flex items-center justify-between gap-2">
        <label class="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <input
            class="accent-accent h-3.5 w-3.5"
            type="checkbox"
            checked={selection.title}
            onchange={() => toggle('title')}
            aria-label="Apply title"
          />
          Title
        </label>
        {#if !disabled && isTitleEdited}
          <button
            type="button"
            onclick={() => resetDraftField('title')}
            aria-label="Reset title"
            class="text-accent hover:text-accent-hover text-xs font-medium"
          >
            Reset
          </button>
        {/if}
      </div>
      <span class="text-muted text-sm">Current: {display(result.currentTitle)}</span>
      <span class="text-muted text-xs">Suggested: {display(result.suggestedTitle)}</span>
      {#if !disabled}
        <input
          type="text"
          value={draft.title ?? result.suggestedTitle}
          oninput={(e) => updateDraftField('title', e.currentTarget.value)}
          aria-label="Edit title"
          class={inputClass}
        />
      {/if}
    </div>
  {/if}

  {#if extractEnabled.correspondent && result.suggestedCorrespondent}
    <div class="border-border bg-surface grid gap-1.5 border p-3">
      <div class="flex items-center justify-between gap-2">
        <label class="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <input
            class="accent-accent h-3.5 w-3.5"
            type="checkbox"
            checked={selection.correspondent}
            onchange={() => toggle('correspondent')}
            aria-label="Apply correspondent"
          />
          Correspondent
        </label>
        {#if !disabled && isCorrespondentEdited}
          <button
            type="button"
            onclick={() => resetDraftField('correspondent')}
            aria-label="Reset correspondent"
            class="text-accent hover:text-accent-hover text-xs font-medium"
          >
            Reset
          </button>
        {/if}
      </div>
      <span class="text-muted text-sm">Current: {display(result.currentCorrespondent)}</span>
      <span class="text-muted text-xs">Suggested: {display(result.suggestedCorrespondent)}</span>
      {#if !disabled}
        <input
          type="text"
          value={draft.correspondent ?? result.suggestedCorrespondent}
          oninput={(e) => updateDraftField('correspondent', e.currentTarget.value)}
          aria-label="Edit correspondent"
          class={inputClass}
        />
      {/if}
    </div>
  {/if}

  {#if extractEnabled.documentType && result.suggestedDocumentType}
    <div class="border-border bg-surface grid gap-1.5 border p-3">
      <div class="flex items-center justify-between gap-2">
        <label class="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <input
            class="accent-accent h-3.5 w-3.5"
            type="checkbox"
            checked={selection.documentType}
            onchange={() => toggle('documentType')}
            aria-label="Apply document type"
          />
          Document type
        </label>
        {#if !disabled && isDocumentTypeEdited}
          <button
            type="button"
            onclick={() => resetDraftField('documentType')}
            aria-label="Reset document type"
            class="text-accent hover:text-accent-hover text-xs font-medium"
          >
            Reset
          </button>
        {/if}
      </div>
      <span class="text-muted text-sm">Current: {display(result.currentDocumentType)}</span>
      <span class="text-muted text-xs">Suggested: {display(result.suggestedDocumentType)}</span>
      {#if !disabled}
        <input
          type="text"
          value={draft.documentType ?? result.suggestedDocumentType}
          oninput={(e) => updateDraftField('documentType', e.currentTarget.value)}
          aria-label="Edit document type"
          class={inputClass}
        />
      {/if}
    </div>
  {/if}

  {#if extractEnabled.tags && result.suggestedTags.length > 0}
    <div class="border-border bg-surface grid gap-1.5 border p-3">
      <div class="flex items-center justify-between gap-2">
        <label class="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <input
            class="accent-accent h-3.5 w-3.5"
            type="checkbox"
            checked={selection.tags}
            onchange={() => toggle('tags')}
            aria-label="Apply tags"
          />
          Tags
        </label>
        {#if !disabled && isTagsEdited}
          <button
            type="button"
            onclick={() => resetDraftField('tagsText')}
            aria-label="Reset tags"
            class="text-accent hover:text-accent-hover text-xs font-medium"
          >
            Reset
          </button>
        {/if}
      </div>
      <span class="text-muted text-sm">Current: {display(result.currentTags)}</span>
      <span class="text-muted text-xs">Suggested: {display(result.suggestedTags)}</span>
      {#if !disabled}
        <input
          type="text"
          value={draft.tagsText ?? result.suggestedTags.join(', ')}
          oninput={(e) => updateDraftField('tagsText', e.currentTarget.value)}
          aria-label="Edit tags"
          placeholder="tag1, tag2"
          class={inputClass}
        />
        <span class="text-muted text-xs">Separate tags with commas.</span>
      {/if}
    </div>
  {/if}

  {#if (extractEnabled.created ?? true) && result.suggestedCreated}
    <div class="border-border bg-surface grid gap-1.5 border p-3">
      <div class="flex items-center justify-between gap-2">
        <label class="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <input
            class="accent-accent h-3.5 w-3.5"
            type="checkbox"
            checked={selection.created}
            onchange={() => toggle('created')}
            aria-label="Apply document date"
          />
          Document date
        </label>
        {#if !disabled && isCreatedEdited}
          <button
            type="button"
            onclick={() => resetDraftField('created')}
            aria-label="Reset document date"
            class="text-accent hover:text-accent-hover text-xs font-medium"
          >
            Reset
          </button>
        {/if}
      </div>
      <span class="text-muted text-sm">Current: {display(result.currentCreated)}</span>
      <span class="text-muted text-xs">Suggested: {display(result.suggestedCreated)}</span>
      {#if !disabled}
        <input
          type="text"
          value={draft.created ?? result.suggestedCreated}
          oninput={(e) => updateDraftField('created', e.currentTarget.value)}
          aria-label="Edit document date"
          placeholder="YYYY-MM-DD"
          class="{inputClass} font-mono tabular-nums"
        />
      {/if}
    </div>
  {/if}

  {#if extractEnabled.customFields}
    {#each result.suggestedCustomFields as field (field.fieldId)}
      <div class="border-border bg-surface grid gap-1.5 border p-3">
        <div class="flex items-center justify-between gap-2">
          <label class="flex cursor-pointer items-center gap-2 text-sm font-medium">
            <input
              class="accent-accent h-3.5 w-3.5"
              type="checkbox"
              checked={selection.customFieldIds.includes(field.fieldId)}
              onchange={() => toggleCustomField(field.fieldId)}
              aria-label={`Apply custom field ${field.fieldName ?? field.fieldId}`}
            />
            {field.fieldName ?? `Custom field #${field.fieldId}`}
          </label>
          {#if !disabled && isCustomFieldEdited(field.fieldId, field.value)}
            <button
              type="button"
              onclick={() => resetCustomFieldDraft(field.fieldId)}
              aria-label={`Reset custom field ${field.fieldName ?? field.fieldId}`}
              class="text-accent hover:text-accent-hover text-xs font-medium"
            >
              Reset
            </button>
          {/if}
        </div>
        <span class="text-muted text-xs">
          Current:
          {display(result.currentCustomFields.find((item) => item.field === field.fieldId)?.value)}
        </span>
        <span class="text-muted text-xs">Suggested: {display(field.value)}</span>
        {#if !disabled && !Array.isArray(field.value)}
          {#if typeof field.value === 'boolean'}
            <select
              value={String(draft.customFields?.[field.fieldId] ?? field.value)}
              onchange={(e) =>
                updateCustomFieldDraft(field.fieldId, e.currentTarget.value === 'true')}
              aria-label={`Edit custom field ${field.fieldName ?? field.fieldId}`}
              class={inputClass}
            >
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          {:else}
            <input
              type="text"
              value={String(draft.customFields?.[field.fieldId] ?? field.value ?? '')}
              oninput={(e) => updateCustomFieldDraft(field.fieldId, e.currentTarget.value)}
              aria-label={`Edit custom field ${field.fieldName ?? field.fieldId}`}
              class={inputClass}
            />
          {/if}
        {/if}
      </div>
    {/each}
  {/if}

  {#if extractEnabled.processedTag}
    <label
      class="border-border bg-surface flex cursor-pointer items-start gap-2 border p-3 text-sm"
    >
      <input
        class="accent-accent mt-0.5 h-3.5 w-3.5"
        type="checkbox"
        checked={selection.processedTag}
        onchange={() => toggle('processedTag')}
        aria-label="Add processed tag"
      />
      <span>
        <span class="text-ink block font-medium">Add AI processed tag</span>
        <span class="text-muted text-xs">
          Optional operational marker; never added automatically.
        </span>
      </span>
    </label>
  {/if}
</fieldset>
