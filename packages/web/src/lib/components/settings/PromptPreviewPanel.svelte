<script lang="ts">
  import type {
    AiPromptPreviewResult,
    AiPromptPreviewSuccess,
  } from '@paperless-dedupe/core/ai/prompt-preview';
  import { onMount } from 'svelte';
  import PlayIcon from 'phosphor-svelte/lib/PlayIcon';
  import WarningIcon from 'phosphor-svelte/lib/WarningIcon';
  import { Button, SearchInput, Select } from '$lib/components';

  interface LibraryDocumentItem {
    id: string;
    paperlessId: number;
    title: string;
    hasOcr: boolean;
  }

  export interface PromptPreviewDraft {
    promptTemplate: string;
    model: string;
    reasoningEffort: 'none' | 'low' | 'medium' | 'high';
    maxContentLength: number;
    includeCorrespondents: boolean;
    includeDocumentTypes: boolean;
    includeTags: boolean;
    tagAliasesEnabled: boolean;
    tagAliasMap: string;
    extractCreated: boolean;
    extractCustomFields: boolean;
    confidenceThresholdGlobal: number;
    confidenceThresholdTitle: number;
    confidenceThresholdCorrespondent: number;
    confidenceThresholdDocumentType: number;
    confidenceThresholdTags: number;
    confidenceThresholdCreated: number;
  }

  let { draft }: { draft: PromptPreviewDraft } = $props();

  let searchQuery = $state('');
  let documents = $state<LibraryDocumentItem[]>([]);
  let selectedDocumentId = $state('');
  let isLoadingDocs = $state(false);
  let docsLoadError = $state<string | null>(null);

  let isPreviewing = $state(false);
  let previewResult = $state<AiPromptPreviewSuccess | null>(null);
  let previewedDraft = $state('');
  const currentDraft = $derived(JSON.stringify({ documentId: selectedDocumentId, ...draft }));
  const previewIsOutdated = $derived(previewedDraft !== currentDraft);
  let previewError = $state<{ message: string; hint?: string; category?: string } | null>(null);

  const documentOptions = $derived(
    documents.map((doc) => ({
      value: doc.id,
      label: doc.hasOcr
        ? `#${doc.paperlessId} ${doc.title}`
        : `#${doc.paperlessId} ${doc.title} (no OCR text)`,
      disabled: !doc.hasOcr,
    })),
  );

  const selectedDoc = $derived(documents.find((doc) => doc.id === selectedDocumentId) ?? null);
  const canRunPreview = $derived(
    Boolean(selectedDoc?.hasOcr) &&
      draft.promptTemplate.trim().length > 0 &&
      draft.model.trim().length > 0 &&
      !isLoadingDocs,
  );

  async function loadDocuments() {
    isLoadingDocs = true;
    docsLoadError = null;
    try {
      const queryParts = ['library=true', 'limit=25'];
      const trimmed = searchQuery.trim();
      if (trimmed.length > 0) {
        queryParts.push(`text=${encodeURIComponent(trimmed)}`);
      }
      const res = await fetch(`/api/v1/documents?${queryParts.join('&')}`);
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error?.message ?? 'Failed to load documents');
      }
      const items = (json.data ?? []) as LibraryDocumentItem[];
      documents = items;
      if (!items.some((doc) => doc.id === selectedDocumentId && doc.hasOcr)) {
        const firstReady = items.find((doc) => doc.hasOcr);
        selectedDocumentId = firstReady?.id ?? '';
      }
    } catch (error) {
      documents = [];
      selectedDocumentId = '';
      docsLoadError = error instanceof Error ? error.message : 'Failed to load synced documents';
    } finally {
      isLoadingDocs = false;
    }
  }

  function handleSearchKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      event.preventDefault();
      void loadDocuments();
    }
  }

  async function runPreview() {
    if (!selectedDocumentId || isPreviewing) return;
    isPreviewing = true;
    previewError = null;
    previewResult = null;
    const requestedDraft = currentDraft;

    try {
      const payload = {
        documentId: selectedDocumentId,
        promptTemplate: draft.promptTemplate,
        model: draft.model.trim() || undefined,
        reasoningEffort: draft.reasoningEffort,
        maxContentLength: Number(draft.maxContentLength),
        includeCorrespondents: draft.includeCorrespondents,
        includeDocumentTypes: draft.includeDocumentTypes,
        includeTags: draft.includeTags,
        tagAliasesEnabled: draft.tagAliasesEnabled,
        tagAliasMap: draft.tagAliasMap,
        extractCreated: draft.extractCreated,
        extractCustomFields: draft.extractCustomFields,
        confidenceThresholdGlobal: draft.confidenceThresholdGlobal,
        confidenceThresholdTitle: draft.confidenceThresholdTitle,
        confidenceThresholdCorrespondent: draft.confidenceThresholdCorrespondent,
        confidenceThresholdDocumentType: draft.confidenceThresholdDocumentType,
        confidenceThresholdTags: draft.confidenceThresholdTags,
        confidenceThresholdCreated: draft.confidenceThresholdCreated,
      };

      const res = await fetch('/api/v1/ai/prompt-preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();

      if (!res.ok) {
        const issueMessage = json.error?.validationIssues?.[0]?.message;
        previewError = {
          message: issueMessage
            ? `${json.error?.message ?? 'Prompt preview failed'}: ${issueMessage}`
            : (json.error?.message ?? 'Prompt preview failed'),
        };
        return;
      }

      const data = json.data as AiPromptPreviewResult | undefined;
      if (!data) {
        previewError = { message: 'Prompt preview returned an empty response' };
        return;
      }

      if (data.ok) {
        previewedDraft = requestedDraft;
        previewResult = data;
      } else {
        previewError = {
          category: data.category,
          message: data.message,
          hint: data.hint,
        };
      }
    } catch {
      previewError = { message: 'Prompt preview request failed' };
    } finally {
      isPreviewing = false;
    }
  }

  function formatConfidence(score: number | undefined): string {
    if (score === undefined) return '-';
    return `${Math.round(score * 100)}%`;
  }

  function formatCost(costUsd: number | null): string {
    if (costUsd === null) return 'Unavailable';
    if (costUsd === 0) return '$0.0000';
    return `$${costUsd.toFixed(4)}`;
  }

  function formatFieldValue(value: unknown): string {
    if (value === null || value === undefined) return '(none)';
    if (Array.isArray(value)) return value.join(', ') || '(none)';
    return String(value);
  }

  onMount(() => {
    void loadDocuments();
  });
</script>

<section
  class="border-border bg-surface rounded-md border p-4"
  aria-label="Test unsaved prompt"
  data-testid="prompt-preview-panel"
>
  <div class="space-y-1">
    <h4 class="text-ink text-sm font-semibold">Test Unsaved Prompt</h4>
    <p class="text-muted flex items-start gap-1.5 text-xs" data-testid="prompt-preview-paid-notice">
      <WarningIcon class="text-warn mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>
        Each preview run makes a paid AI API call billed to your provider and counts against your AI
        monthly budget. Saved settings, AI results, and Paperless-NGX documents are not modified.
      </span>
    </p>
  </div>

  <div class="mt-3 space-y-3">
    <div class="flex flex-wrap items-center gap-2">
      <SearchInput
        id="prompt-preview-search"
        bind:value={searchQuery}
        placeholder="Search synced documents..."
        ariaLabel="Search synced documents for prompt preview"
        onkeydown={handleSearchKeydown}
        class="min-w-[200px] flex-1"
      />
      <Button
        variant="secondary"
        onclick={() => void loadDocuments()}
        disabled={isLoadingDocs || isPreviewing}
      >
        {isLoadingDocs ? 'Searching...' : 'Search'}
      </Button>
    </div>

    {#if docsLoadError}
      <p role="alert" class="text-ember text-xs">{docsLoadError}</p>
    {:else if !isLoadingDocs && documents.length === 0}
      <p class="text-muted text-xs">
        No synced documents matched your search. Sync documents before testing a prompt.
      </p>
    {:else}
      <div class="flex flex-col gap-3 sm:flex-row sm:items-end">
        <Select
          id="prompt-preview-document"
          label="Sample document"
          options={documentOptions}
          bind:value={selectedDocumentId}
          disabled={isLoadingDocs || isPreviewing || documentOptions.length === 0}
          class="flex-1"
        />
        <Button
          variant="secondary"
          icon={PlayIcon}
          onclick={() => void runPreview()}
          loading={isPreviewing}
          disabled={!canRunPreview}
        >
          {isPreviewing ? 'Running Preview...' : 'Test Prompt'}
        </Button>
      </div>
    {/if}
  </div>

  {#if previewError}
    <div
      role="alert"
      data-testid="prompt-preview-error"
      class="border-ember text-ember mt-4 border-l-2 py-1 pl-3 text-sm before:content-['●_']"
    >
      <span>{previewError.message}</span>
      {#if previewError.hint}
        <p class="text-muted mt-1 text-xs">{previewError.hint}</p>
      {/if}
    </div>
  {/if}

  {#if previewResult}
    <div
      role="status"
      aria-live="polite"
      data-testid="prompt-preview-result"
      class="border-soft mt-4 space-y-3 border-t pt-3"
    >
      {#if previewIsOutdated}
        <p class="text-warn text-xs">
          This preview is outdated. Test the prompt again to preview the current draft and document.
        </p>
      {/if}
      <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span class="text-ink font-medium">
          Preview for #{previewResult.document.paperlessId}
          {previewResult.document.title}
        </span>
        <span class="text-muted font-mono tabular-nums">
          {previewResult.model} ({previewResult.apiStyle}) ·
          {previewResult.usage.promptTokens} prompt + {previewResult.usage.completionTokens} completion
          tokens · {formatCost(previewResult.estimatedCostUsd)} · {previewResult.durationMs} ms
        </span>
      </div>

      <div class="overflow-x-auto">
        <table class="w-full text-left text-xs">
          <thead>
            <tr class="border-border border-b">
              <th class="label-micro py-1.5 pr-3">Field</th>
              <th class="label-micro py-1.5 pr-3">Current</th>
              <th class="label-micro py-1.5 pr-3">Suggested</th>
              <th class="label-micro py-1.5 text-right">Confidence</th>
            </tr>
          </thead>
          <tbody>
            <tr class="border-soft border-b">
              <td class="text-muted py-2 pr-3 font-medium">Title</td>
              <td class="text-muted py-2 pr-3">{previewResult.document.title}</td>
              <td class="text-ink py-2 pr-3 font-medium">
                {previewResult.suggestions.title ?? '(none)'}
              </td>
              <td class="text-ink py-2 text-right font-mono tabular-nums">
                {formatConfidence(previewResult.confidence.title)}
              </td>
            </tr>
            <tr class="border-soft border-b">
              <td class="text-muted py-2 pr-3 font-medium">Correspondent</td>
              <td class="text-muted py-2 pr-3">
                {previewResult.document.correspondent ?? '-'}
              </td>
              <td class="text-ink py-2 pr-3 font-medium">
                {previewResult.suggestions.correspondent ?? '(none)'}
              </td>
              <td class="text-ink py-2 text-right font-mono tabular-nums">
                {formatConfidence(previewResult.confidence.correspondent)}
              </td>
            </tr>
            <tr class="border-soft border-b">
              <td class="text-muted py-2 pr-3 font-medium">Document Type</td>
              <td class="text-muted py-2 pr-3">
                {previewResult.document.documentType ?? '-'}
              </td>
              <td class="text-ink py-2 pr-3 font-medium">
                {previewResult.suggestions.documentType ?? '(none)'}
              </td>
              <td class="text-ink py-2 text-right font-mono tabular-nums">
                {formatConfidence(previewResult.confidence.documentType)}
              </td>
            </tr>
            <tr class="border-soft border-b">
              <td class="text-muted py-2 pr-3 font-medium">Tags</td>
              <td class="text-muted py-2 pr-3">
                {previewResult.document.tags.length > 0
                  ? previewResult.document.tags.join(', ')
                  : '-'}
              </td>
              <td class="text-ink py-2 pr-3 font-medium">
                {previewResult.suggestions.tags.length > 0
                  ? previewResult.suggestions.tags.join(', ')
                  : '(none)'}
              </td>
              <td class="text-ink py-2 text-right font-mono tabular-nums">
                {formatConfidence(previewResult.confidence.tags)}
              </td>
            </tr>
            <tr class="border-soft border-b">
              <td class="text-muted py-2 pr-3 font-medium">Document Date</td>
              <td class="text-muted py-2 pr-3 font-mono tabular-nums">
                {previewResult.document.created ?? '-'}
              </td>
              <td class="text-ink py-2 pr-3 font-mono font-medium tabular-nums">
                {previewResult.suggestions.created ?? '(none)'}
              </td>
              <td class="text-ink py-2 text-right font-mono tabular-nums">
                {formatConfidence(previewResult.confidence.created)}
              </td>
            </tr>
            {#each previewResult.suggestions.customFields as field (field.fieldId)}
              <tr class="border-soft border-b last:border-0">
                <td class="text-muted py-2 pr-3 font-medium">
                  {field.fieldName ?? `Custom field #${field.fieldId}`}
                </td>
                <td class="text-muted py-2 pr-3">-</td>
                <td class="text-ink py-2 pr-3 font-medium">
                  {formatFieldValue(field.value)}
                </td>
                <td class="text-ink py-2 text-right font-mono tabular-nums">
                  {formatConfidence(field.confidence)}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>

      {#if !previewResult.gates.passes}
        <p class="text-warn text-xs">
          Confidence gate warnings: {previewResult.gates.reasons.join('; ')}
        </p>
      {/if}
    </div>
  {/if}
</section>
