<script lang="ts">
  import ArrowRightIcon from 'phosphor-svelte/lib/ArrowRightIcon';
  import { type AiInboxResultDetail, type AiResultDetail } from '@paperless-dedupe/core';
  import { type AiHistoryResultDetail } from '@paperless-dedupe/core/ai/queries';

  interface Props {
    result: AiResultDetail | AiInboxResultDetail | AiHistoryResultDetail;
  }

  let { result }: Props = $props();

  const hasSnapshot = $derived(
    result.preApplyTitle !== null ||
      result.preApplyCorrespondentName !== null ||
      result.preApplyDocumentTypeName !== null ||
      result.preApplyTagNames !== null ||
      result.preApplyCreated !== null,
  );

  const appliedFields = $derived(result.appliedFields ?? []);

  function formatDate(dateStr: string | null): string {
    if (!dateStr) return '--';
    return new Date(dateStr).toLocaleString();
  }
</script>

<div class="space-y-3">
  <h3 class="text-ink text-sm font-semibold">Apply Audit</h3>

  <!-- Applied timestamp -->
  {#if result.appliedAt}
    <div class="flex items-center gap-2 text-sm">
      <span class="text-muted">Applied at:</span>
      <span class="text-ink font-mono text-xs">{formatDate(result.appliedAt)}</span>
    </div>
  {/if}

  <!-- Reverted timestamp -->
  {#if result.revertedAt}
    <div class="flex items-center gap-2 text-sm">
      <span class="text-muted">Reverted at:</span>
      <span class="text-ink font-mono text-xs">{formatDate(result.revertedAt)}</span>
    </div>
  {/if}

  <!-- Applied fields -->
  {#if appliedFields.length > 0}
    <div class="flex items-center gap-2 text-sm">
      <span class="text-muted">Fields applied:</span>
      <div class="flex flex-wrap gap-1">
        {#each appliedFields as field (field)}
          <span class="border-success text-ink border px-1.5 font-mono text-xs">
            {field}
          </span>
        {/each}
      </div>
    </div>
  {/if}

  <!-- Before / After diff -->
  {#if hasSnapshot}
    <div class="border-border divide-border bg-surface divide-y border">
      <!-- Correspondent -->
      {#if appliedFields.includes('correspondent')}
        <div class="flex items-center gap-3 p-3">
          <span class="label-micro w-28 shrink-0"> Correspondent </span>
          <span class="text-muted text-sm">{result.preApplyCorrespondentName ?? '(none)'}</span>
          <ArrowRightIcon class="text-muted h-3.5 w-3.5 shrink-0" />
          <span class="text-ink text-sm font-medium">
            {result.suggestedCorrespondent ?? '(none)'}
          </span>
        </div>
      {/if}

      <!-- Document Type -->
      {#if appliedFields.includes('documentType')}
        <div class="flex items-center gap-3 p-3">
          <span class="label-micro w-28 shrink-0"> Doc Type </span>
          <span class="text-muted text-sm">{result.preApplyDocumentTypeName ?? '(none)'}</span>
          <ArrowRightIcon class="text-muted h-3.5 w-3.5 shrink-0" />
          <span class="text-ink text-sm font-medium">
            {result.suggestedDocumentType ?? '(none)'}
          </span>
        </div>
      {/if}

      <!-- Tags -->
      {#if appliedFields.includes('tags')}
        <div class="flex items-center gap-3 p-3">
          <span class="label-micro w-28 shrink-0"> Tags </span>
          <div class="flex flex-wrap gap-1">
            {#each result.preApplyTagNames ?? [] as tag (tag)}
              <span class="border-border text-muted border px-1.5 font-mono text-xs line-through">
                {tag}
              </span>
            {:else}
              <span class="text-muted text-xs">(none)</span>
            {/each}
          </div>
          <ArrowRightIcon class="text-muted h-3.5 w-3.5 shrink-0" />
          <div class="flex flex-wrap gap-1">
            {#each result.suggestedTags as tag (tag)}
              <span class="border-success text-ink border px-1.5 font-mono text-xs">
                {tag}
              </span>
            {:else}
              <span class="text-muted text-xs">(none)</span>
            {/each}
          </div>
        </div>
      {/if}

      <!-- Document Date -->
      {#if appliedFields.includes('created')}
        <div class="flex items-center gap-3 p-3">
          <span class="label-micro w-28 shrink-0"> Document Date </span>
          <span class="text-muted font-mono text-sm tabular-nums">
            {result.preApplyCreated ?? '(none)'}
          </span>
          <ArrowRightIcon class="text-muted h-3.5 w-3.5 shrink-0" />
          <span class="text-ink font-mono text-sm font-medium tabular-nums">
            {result.appliedCreated ?? result.suggestedCreated ?? '(none)'}
          </span>
        </div>
      {/if}
    </div>
  {:else if result.appliedStatus === 'rejected'}
    <p class="text-muted text-sm">No changes were applied (result was rejected).</p>
  {:else}
    <p class="text-muted text-sm">No pre-apply snapshot available.</p>
  {/if}
</div>
