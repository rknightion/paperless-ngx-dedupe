<script lang="ts">
  import { page } from '$app/state';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDownIcon';
  import CaretUpIcon from 'phosphor-svelte/lib/CaretUpIcon';
  import CircleNotchIcon from 'phosphor-svelte/lib/CircleNotchIcon';
  import WarningIcon from 'phosphor-svelte/lib/WarningIcon';
  import type { ApplyPreflightResult } from '@paperless-dedupe/core';
  import type { DescribedAiOverride } from './AiReviewStore.svelte';

  const readOnly = $derived(page.data.readOnly === true);

  interface Props {
    open: boolean;
    preflight: ApplyPreflightResult | null;
    editedFields?: DescribedAiOverride[];
    loading: boolean;
    onconfirm: () => void;
    oncancel: () => void;
  }

  let { open, preflight, editedFields = [], loading, onconfirm, oncancel }: Props = $props();

  let dialog: HTMLDialogElement | undefined = $state();
  let showNewEntities = $state(false);

  $effect(() => {
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      showNewEntities = false;
    } else if (!open && dialog.open) {
      dialog.close();
    }
  });

  const skippedEntities = $derived(preflight?.skippedEntities);
  const hasSkippedEntities = $derived(
    Boolean(
      skippedEntities &&
      (skippedEntities.correspondents.length ||
        skippedEntities.documentTypes.length ||
        skippedEntities.tags.length),
    ),
  );
  const listedEntities = $derived(
    hasSkippedEntities ? skippedEntities : preflight?.newEntitiesCreated,
  );
  const totalListedEntities = $derived(
    listedEntities
      ? listedEntities.correspondents.length +
          listedEntities.documentTypes.length +
          listedEntities.tags.length
      : 0,
  );

  const hasWarnings = $derived(
    preflight != null &&
      (totalListedEntities > 0 ||
        preflight.lowConfidenceCount > 0 ||
        preflight.destructiveClearCount > 0 ||
        preflight.tagsRemoved > 0 ||
        preflight.noOpCount > 0),
  );

  const confidenceTotal = $derived(
    preflight
      ? preflight.confidenceDistribution.high +
          preflight.confidenceDistribution.medium +
          preflight.confidenceDistribution.low
      : 0,
  );

  function pct(value: number): string {
    if (confidenceTotal === 0) return '0';
    return ((value / confidenceTotal) * 100).toFixed(0);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      oncancel();
    }
  }
</script>

<dialog
  bind:this={dialog}
  onkeydown={handleKeydown}
  onclick={(e) => {
    if (e.target === dialog) oncancel();
  }}
  class="border-border-hover bg-surface-raised backdrop:bg-ink/50 m-auto w-full max-w-lg rounded-md border p-0 shadow-lg backdrop:transition-opacity backdrop:duration-200"
  aria-labelledby="preflight-title"
>
  <div class="flex max-h-[80vh] flex-col">
    {#if loading}
      <!-- Loading state -->
      <div class="border-border border-b px-6 py-4">
        <h2 id="preflight-title" class="text-ink text-lg font-semibold">
          Computing preflight summary
        </h2>
      </div>
      <div class="flex flex-col items-center justify-center px-6 py-12" role="status">
        <CircleNotchIcon class="text-accent mb-3 h-4 w-4 animate-spin" aria-hidden="true" />
        <p class="text-muted text-sm">Reviewing affected documents and fields...</p>
      </div>
    {:else if preflight}
      <!-- Header -->
      <div class="border-border border-b px-6 py-4">
        <h2 id="preflight-title" class="text-ink text-lg font-semibold">
          Apply to {preflight.totalDocuments} document{preflight.totalDocuments === 1 ? '' : 's'}
        </h2>
        <p class="text-muted mt-1 text-sm">Review the changes before applying.</p>
      </div>

      <!-- Content -->
      <div class="flex-1 space-y-5 overflow-auto px-6 py-5">
        <!-- Field changes -->
        <div>
          <h3 class="text-ink mb-2 text-sm font-medium">Fields changed</h3>
          <div class="space-y-1.5">
            <div class="flex items-center justify-between text-sm">
              <span class="text-muted">Title</span>
              <span class="text-ink font-mono tabular-nums">{preflight.fieldsChanged.title}</span>
            </div>
            <div class="flex items-center justify-between text-sm">
              <span class="text-muted">Correspondent</span>
              <span class="text-ink font-mono tabular-nums">
                {preflight.fieldsChanged.correspondent}
              </span>
            </div>
            <div class="flex items-center justify-between text-sm">
              <span class="text-muted">Document type</span>
              <span class="text-ink font-mono tabular-nums">
                {preflight.fieldsChanged.documentType}
              </span>
            </div>
            <div class="flex items-center justify-between text-sm">
              <span class="text-muted">Tags</span>
              <span class="text-ink font-mono tabular-nums">{preflight.fieldsChanged.tags}</span>
            </div>
            <div class="flex items-center justify-between text-sm">
              <span class="text-muted">Document date</span>
              <span class="text-ink font-mono tabular-nums">
                {preflight.fieldsChanged.created}
              </span>
            </div>
            <div class="flex items-center justify-between text-sm">
              <span class="text-muted">Custom fields</span>
              <span class="text-ink font-mono tabular-nums">
                {preflight.fieldsChanged.customFields}
              </span>
            </div>
          </div>
        </div>

        {#if editedFields.length > 0}
          <div>
            <h3 class="text-ink mb-2 text-sm font-medium">Edited values</h3>
            <dl class="border-border bg-surface divide-border divide-y border">
              {#each editedFields as item (item.key)}
                <div class="flex items-baseline justify-between gap-4 px-3 py-2 text-sm">
                  <dt class="text-muted shrink-0">{item.label}</dt>
                  <dd class="text-ink text-right font-medium break-words">
                    {#if item.tokens && item.tokens.length > 0}
                      <span class="inline-flex flex-wrap justify-end gap-1">
                        {#each item.tokens as token, index (`${item.key}:${index}:${token}`)}
                          <span
                            class="border-border text-ink bg-canvas border px-1.5 font-mono text-xs font-normal"
                          >
                            {token}
                          </span>
                        {/each}
                      </span>
                    {:else}
                      {item.value}
                    {/if}
                  </dd>
                </div>
              {/each}
            </dl>
          </div>
        {/if}

        <!-- Confidence distribution -->
        <div>
          <h3 class="text-ink mb-2 text-sm font-medium">Confidence distribution</h3>
          {#if confidenceTotal > 0}
            <div class="mb-2 flex h-1.5 overflow-hidden">
              {#if preflight.confidenceDistribution.high > 0}
                <div
                  class="bg-success"
                  style="width: {pct(preflight.confidenceDistribution.high)}%"
                ></div>
              {/if}
              {#if preflight.confidenceDistribution.medium > 0}
                <div
                  class="bg-warn"
                  style="width: {pct(preflight.confidenceDistribution.medium)}%"
                ></div>
              {/if}
              {#if preflight.confidenceDistribution.low > 0}
                <div
                  class="bg-ember"
                  style="width: {pct(preflight.confidenceDistribution.low)}%"
                ></div>
              {/if}
            </div>
            <div class="flex items-center gap-4 font-mono text-xs">
              <span class="flex items-center gap-1.5">
                <span class="status-word text-success"><span aria-hidden="true">■</span></span>
                <span class="text-muted">High {preflight.confidenceDistribution.high}</span>
              </span>
              <span class="flex items-center gap-1.5">
                <span class="status-word text-warn"><span aria-hidden="true">◆</span></span>
                <span class="text-muted">Medium {preflight.confidenceDistribution.medium}</span>
              </span>
              <span class="flex items-center gap-1.5">
                <span class="status-word text-ember"><span aria-hidden="true">●</span></span>
                <span class="text-muted">Low {preflight.confidenceDistribution.low}</span>
              </span>
            </div>
          {:else}
            <p class="text-muted text-sm">No confidence data available.</p>
          {/if}
        </div>

        <!-- Warnings -->
        {#if hasWarnings}
          <div class="border-warn bg-warn-light space-y-2 border p-3">
            <div class="flex items-center gap-2">
              <WarningIcon class="text-warn h-4 w-4 shrink-0" />
              <h3 class="text-ink text-sm font-medium">Warnings</h3>
            </div>
            <ul class="text-ink-light space-y-1.5 text-sm">
              {#if listedEntities && totalListedEntities > 0}
                <li class="flex items-start justify-between">
                  <span>
                    {totalListedEntities} new entit{totalListedEntities === 1 ? 'y' : 'ies'} will be
                    {hasSkippedEntities ? 'skipped' : 'created'}
                  </span>
                  <button
                    type="button"
                    onclick={() => (showNewEntities = !showNewEntities)}
                    aria-expanded={showNewEntities}
                    aria-controls="preflight-new-entities"
                    class="text-accent flex shrink-0 items-center gap-1 text-xs font-medium"
                  >
                    {showNewEntities ? 'Hide' : 'Show'}
                    {#if showNewEntities}
                      <CaretUpIcon class="h-3 w-3" aria-hidden="true" />
                    {:else}
                      <CaretDownIcon class="h-3 w-3" aria-hidden="true" />
                    {/if}
                  </button>
                </li>
                <li
                  id="preflight-new-entities"
                  class="border-border-hover ml-2 border-l pl-3 {showNewEntities ? '' : 'hidden'}"
                >
                  {#if listedEntities.correspondents.length > 0}
                    <div class="mb-1">
                      <span class="text-ink text-xs font-medium">Correspondents:</span>
                      <span class="text-muted text-xs">
                        {listedEntities.correspondents.join(', ')}
                      </span>
                    </div>
                  {/if}
                  {#if listedEntities.documentTypes.length > 0}
                    <div class="mb-1">
                      <span class="text-ink text-xs font-medium">Document types:</span>
                      <span class="text-muted text-xs">
                        {listedEntities.documentTypes.join(', ')}
                      </span>
                    </div>
                  {/if}
                  {#if listedEntities.tags.length > 0}
                    <div class="flex flex-wrap items-center gap-1">
                      <span class="text-ink text-xs font-medium">Tags:</span>
                      {#each listedEntities.tags as tag, index (`new-tag:${index}:${tag}`)}
                        <span
                          class="border-border text-ink bg-canvas border px-1.5 font-mono text-xs"
                        >
                          {tag}
                        </span>
                      {/each}
                    </div>
                  {/if}
                </li>
              {/if}
              {#if preflight.lowConfidenceCount > 0}
                <li>
                  {preflight.lowConfidenceCount} low confidence result{preflight.lowConfidenceCount ===
                  1
                    ? ''
                    : 's'}
                </li>
              {/if}
              {#if preflight.destructiveClearCount > 0}
                <li>
                  {preflight.destructiveClearCount} field{preflight.destructiveClearCount === 1
                    ? ''
                    : 's'} will be cleared
                </li>
              {/if}
              {#if preflight.tagsRemoved > 0}
                <li>
                  Removes {preflight.tagsRemoved} existing tag{preflight.tagsRemoved === 1
                    ? ''
                    : 's'}
                  from {preflight.documentsLosingTags} document{preflight.documentsLosingTags === 1
                    ? ''
                    : 's'}
                </li>
              {/if}
              {#if preflight.noOpCount > 0}
                <li>
                  {preflight.noOpCount} result{preflight.noOpCount === 1 ? '' : 's'}
                  {preflight.noOpCount === 1 ? 'is a' : 'are'} no-op{preflight.noOpCount === 1
                    ? ''
                    : 's'}
                </li>
              {/if}
            </ul>
          </div>
        {/if}
      </div>

      <!-- Footer -->
      <div class="border-border flex items-center justify-end gap-3 border-t px-6 py-4">
        <button
          type="button"
          onclick={oncancel}
          class="border-border text-ink hover:bg-canvas-deep h-7 rounded-sm border px-3 text-sm font-medium"
        >
          Cancel
        </button>
        <button
          type="button"
          onclick={onconfirm}
          disabled={readOnly}
          title={readOnly ? 'Paperless is read-only' : undefined}
          class="text-on-accent h-7 rounded-sm px-3 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 {hasWarnings
            ? 'bg-ember hover:opacity-90'
            : 'bg-accent hover:bg-accent-hover'}"
        >
          Apply {preflight.totalDocuments} document{preflight.totalDocuments === 1 ? '' : 's'}
        </button>
      </div>
    {/if}
  </div>
</dialog>
