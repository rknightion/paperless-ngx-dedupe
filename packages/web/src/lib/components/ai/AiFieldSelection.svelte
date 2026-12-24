<script lang="ts">
  import type {
    AiFieldSelection,
    AiInboxResultDetail,
    AiResultDetail,
  } from '@paperless-dedupe/core';

  interface Props {
    result: AiResultDetail | AiInboxResultDetail;
    selection: AiFieldSelection;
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
  }

  let { result, selection, extractEnabled, disabled = false, onchange }: Props = $props();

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
</script>

<fieldset class="space-y-3" {disabled} aria-describedby="field-selection-help">
  <legend class="text-ink text-sm font-semibold">Choose fields to apply</legend>
  <p id="field-selection-help" class="text-muted text-sm">
    Only checked fields are included in the reviewed plan.
  </p>

  {#if extractEnabled.title && result.suggestedTitle}
    <label class="border-border bg-surface grid cursor-pointer gap-1 border p-3">
      <span class="flex items-center gap-2 text-sm font-medium">
        <input
          class="accent-accent h-3.5 w-3.5"
          type="checkbox"
          checked={selection.title}
          onchange={() => toggle('title')}
          aria-label="Apply title"
        />
        Title
      </span>
      <span class="text-muted text-sm">Current: {display(result.currentTitle)}</span>
      <span class="text-ink text-sm">Suggested: {display(result.suggestedTitle)}</span>
    </label>
  {/if}

  {#if extractEnabled.correspondent && result.suggestedCorrespondent}
    <label class="border-border bg-surface grid cursor-pointer gap-1 border p-3">
      <span class="flex items-center gap-2 text-sm font-medium">
        <input
          class="accent-accent h-3.5 w-3.5"
          type="checkbox"
          checked={selection.correspondent}
          onchange={() => toggle('correspondent')}
          aria-label="Apply correspondent"
        />
        Correspondent
      </span>
      <span class="text-muted text-sm">Current: {display(result.currentCorrespondent)}</span>
      <span class="text-ink text-sm">Suggested: {display(result.suggestedCorrespondent)}</span>
    </label>
  {/if}

  {#if extractEnabled.documentType && result.suggestedDocumentType}
    <label class="border-border bg-surface grid cursor-pointer gap-1 border p-3">
      <span class="flex items-center gap-2 text-sm font-medium">
        <input
          class="accent-accent h-3.5 w-3.5"
          type="checkbox"
          checked={selection.documentType}
          onchange={() => toggle('documentType')}
          aria-label="Apply document type"
        />
        Document type
      </span>
      <span class="text-muted text-sm">Current: {display(result.currentDocumentType)}</span>
      <span class="text-ink text-sm">Suggested: {display(result.suggestedDocumentType)}</span>
    </label>
  {/if}

  {#if extractEnabled.tags && result.suggestedTags.length > 0}
    <label class="border-border bg-surface grid cursor-pointer gap-1 border p-3">
      <span class="flex items-center gap-2 text-sm font-medium">
        <input
          class="accent-accent h-3.5 w-3.5"
          type="checkbox"
          checked={selection.tags}
          onchange={() => toggle('tags')}
          aria-label="Apply tags"
        />
        Tags
      </span>
      <span class="text-muted text-sm">Current: {display(result.currentTags)}</span>
      <span class="text-ink text-sm">Suggested: {display(result.suggestedTags)}</span>
    </label>
  {/if}

  {#if (extractEnabled.created ?? true) && result.suggestedCreated}
    <label class="border-border bg-surface grid cursor-pointer gap-1 border p-3">
      <span class="flex items-center gap-2 text-sm font-medium">
        <input
          class="accent-accent h-3.5 w-3.5"
          type="checkbox"
          checked={selection.created}
          onchange={() => toggle('created')}
          aria-label="Apply document date"
        />
        Document date
      </span>
      <span class="text-muted text-sm">Current: {display(result.currentCreated)}</span>
      <span class="text-ink text-sm">Suggested: {display(result.suggestedCreated)}</span>
    </label>
  {/if}

  {#if extractEnabled.customFields}
    {#each result.suggestedCustomFields as field (field.fieldId)}
      <label class="border-border bg-surface grid cursor-pointer gap-1 border p-3">
        <span class="flex items-center gap-2 text-sm font-medium">
          <input
            class="accent-accent h-3.5 w-3.5"
            type="checkbox"
            checked={selection.customFieldIds.includes(field.fieldId)}
            onchange={() => toggleCustomField(field.fieldId)}
            aria-label={`Apply custom field ${field.fieldName ?? field.fieldId}`}
          />
          {field.fieldName ?? `Custom field #${field.fieldId}`}
        </span>
        <span class="text-muted text-xs">
          Current:
          {display(result.currentCustomFields.find((item) => item.field === field.fieldId)?.value)}
        </span>
        <span class="text-ink text-sm">Suggested: {display(field.value)}</span>
      </label>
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
