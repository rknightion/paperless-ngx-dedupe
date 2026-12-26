<script lang="ts">
  import type {
    AiFieldSelection,
    AiInboxResultDetail,
    AiResultDetail,
  } from '@paperless-dedupe/core';
  import {
    addTagToList,
    areTagListsEqual,
    normalizeTagDraft,
    removeTagFromList,
    type AiFieldDraft,
  } from './AiReviewStore.svelte';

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
    key: 'title' | 'correspondent' | 'documentType' | 'created',
    value: string,
  ): void {
    ondraftchange?.({ ...draft, [key]: value });
  }

  function resetDraftField(
    key: 'title' | 'correspondent' | 'documentType' | 'tags' | 'created',
  ): void {
    const next: AiFieldDraft = { ...draft };
    delete next[key];
    ondraftchange?.(next);
  }

  let pendingTagInput = $state('');

  $effect(() => {
    void result.id;
    pendingTagInput = '';
  });

  const currentTagDraft = $derived(draft.tags ?? result.suggestedTags);

  function updateDraftTags(nextTags: string[]): void {
    if (areTagListsEqual(normalizeTagDraft(nextTags), normalizeTagDraft(result.suggestedTags))) {
      resetDraftField('tags');
      return;
    }
    ondraftchange?.({ ...draft, tags: nextTags });
  }

  function commitPendingTag(): void {
    const trimmed = pendingTagInput.trim();
    pendingTagInput = '';
    if (!trimmed) return;
    updateDraftTags(addTagToList(currentTagDraft, trimmed));
  }

  function removeTagAt(index: number): void {
    updateDraftTags(removeTagFromList(currentTagDraft, index));
  }

  function resetTagsField(): void {
    pendingTagInput = '';
    resetDraftField('tags');
  }

  function handleTagInputKeydown(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitPendingTag();
    } else if (e.key === 'Backspace' && pendingTagInput === '' && currentTagDraft.length > 0) {
      e.preventDefault();
      removeTagAt(currentTagDraft.length - 1);
    }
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
    draft.tags !== undefined &&
      !areTagListsEqual(normalizeTagDraft(draft.tags), normalizeTagDraft(result.suggestedTags)),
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
            onclick={resetTagsField}
            aria-label="Reset tags"
            class="text-accent hover:text-accent-hover text-xs font-medium"
          >
            Reset
          </button>
        {/if}
      </div>
      <div class="text-muted flex flex-wrap items-center gap-1 text-sm">
        <span>Current:</span>
        {#if result.currentTags.length > 0}
          {#each result.currentTags as tag, index (`current:${index}:${tag}`)}
            <span class="border-border text-ink bg-canvas border px-1.5 font-mono text-xs">
              {tag}
            </span>
          {/each}
        {:else}
          <span>(none)</span>
        {/if}
      </div>
      <div class="text-muted flex flex-wrap items-center gap-1 text-xs">
        <span>Suggested:</span>
        {#each result.suggestedTags as tag, index (`suggested:${index}:${tag}`)}
          <span class="border-border text-ink bg-canvas border px-1.5 font-mono text-xs">
            {tag}
          </span>
        {/each}
      </div>
      {#if !disabled}
        <div class="space-y-2">
          {#if currentTagDraft.length > 0}
            <div class="flex flex-wrap gap-1.5" role="list" aria-label="Edited tags">
              {#each currentTagDraft as tag, index (`${index}:${tag}`)}
                <span
                  role="listitem"
                  class="border-border bg-canvas text-ink inline-flex items-center gap-1 border px-1.5 py-0.5 font-mono text-xs"
                >
                  <span>{tag}</span>
                  <button
                    type="button"
                    onclick={() => removeTagAt(index)}
                    aria-label={`Remove tag ${tag}`}
                    class="text-muted hover:text-ink px-0.5 font-sans leading-none"
                  >
                    ×
                  </button>
                </span>
              {/each}
            </div>
          {:else}
            <p class="text-muted text-xs">(no tags)</p>
          {/if}
          <div class="flex items-center gap-2">
            <input
              type="text"
              bind:value={pendingTagInput}
              onkeydown={handleTagInputKeydown}
              onblur={commitPendingTag}
              aria-label="Add tag"
              placeholder="Add tag (commas allowed)"
              class={inputClass}
            />
            <button
              type="button"
              onclick={commitPendingTag}
              class="border-border text-ink hover:bg-canvas-deep h-8 shrink-0 rounded-md border px-2.5 text-xs font-medium"
            >
              Add
            </button>
          </div>
          <span class="text-muted block text-xs">
            Press Enter or Add to include a tag. Commas stay part of the tag name.
          </span>
        </div>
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
