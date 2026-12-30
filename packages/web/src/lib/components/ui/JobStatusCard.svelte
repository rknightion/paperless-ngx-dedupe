<script lang="ts">
  import StatusBadge from './StatusBadge.svelte';
  import ProgressBar from './ProgressBar.svelte';
  import RichTooltip from './RichTooltip.svelte';

  interface Props {
    type: string;
    status: string;
    progress?: number;
    phaseProgress?: number | null;
    progressMessage?: string | null;
    startedAt?: string | null;
    completedAt?: string | null;
    errorMessage?: string | null;
    resultJson?: string | null;
  }

  let {
    type,
    status,
    progress,
    phaseProgress,
    progressMessage,
    startedAt,
    completedAt,
    errorMessage,
    resultJson,
  }: Props = $props();

  let duration = $derived.by(() => {
    if (!startedAt) return null;
    const start = new Date(startedAt).getTime();
    const end = completedAt ? new Date(completedAt).getTime() : Date.now();
    const seconds = Math.round((end - start) / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    const remaining = seconds % 60;
    return `${minutes}m ${remaining}s`;
  });

  let resultSummary = $derived.by(() => {
    if (!resultJson) return null;
    if (
      status !== 'completed' &&
      !(type === 'batch_operation' && (status === 'failed' || status === 'cancelled'))
    ) {
      return null;
    }
    try {
      const result = JSON.parse(resultJson);

      if (type === 'sync') {
        const parts: string[] = [];
        if (result.inserted > 0) parts.push(`${result.inserted} added`);
        if (result.updated > 0) parts.push(`${result.updated} updated`);
        if (result.failed > 0) parts.push(`${result.failed} failed`);
        return parts.length > 0 ? parts.join(', ') : 'No changes';
      }

      if (type === 'analysis') {
        return null; // Handled by analysisParts for richer rendering
      }

      if (type === 'batch_operation') {
        const deletedDocuments = Math.max(
          0,
          Number(result.deletedDocuments ?? 0) - Number(result.alreadyMissingDocuments ?? 0),
        );
        const parts: string[] = [];
        if (deletedDocuments > 0) parts.push(`${deletedDocuments} documents deleted`);
        if (result.deletedGroups > 0) parts.push(`${result.deletedGroups} groups resolved`);
        if (result.conflicts?.length > 0) parts.push(`${result.conflicts.length} conflicts`);
        if (result.errors?.length > 0) parts.push(`${result.errors.length} errors`);
        return parts.length > 0 ? parts.join(', ') : 'No changes';
      }

      if (type === 'ai_processing') {
        const parts: string[] = [];
        if (result.processed > 0) parts.push(`${result.processed} processed`);
        if (result.succeeded > 0) parts.push(`${result.succeeded} succeeded`);
        if (result.failed > 0) parts.push(`${result.failed} failed`);
        if (result.autoApplied > 0) parts.push(`${result.autoApplied} auto-applied`);
        return parts.length > 0 ? parts.join(', ') : 'No documents to process';
      }

      if (type === 'ai_apply') {
        const parts: string[] = [];
        if (result.total > 0) parts.push(`${result.applied} of ${result.total} applied`);
        if (result.failed > 0) parts.push(`${result.failed} failed`);
        return parts.length > 0 ? parts.join(', ') : 'No results to apply';
      }

      if (type === 'custom_field_discovery') {
        const candidates = Number(result.candidates ?? 0);
        const documents = Number(result.documentsScanned ?? 0);
        return `${candidates} candidate${candidates === 1 ? '' : 's'} from ${documents.toLocaleString()} documents`;
      }

      return null;
    } catch {
      return null;
    }
  });

  let analysisParts = $derived.by(() => {
    if (status !== 'completed' || !resultJson || type !== 'analysis') return null;
    try {
      const result = JSON.parse(resultJson);
      const analyzed = (result.documentsAnalyzed ?? 0) as number;
      const skipped = (result.documentsSkipped ?? 0) as number;
      const pairsSuppressed = (result.pairsSuppressed ?? 0) as number;
      const total = (result.totalDocuments ?? 0) as number;
      const isFullRebuild = (result.isFullRebuild ?? false) as boolean;
      const reasons = result.skipReasons as
        | { noContent: number; tooShort: number; shinglesFailed: number; excludedByTag?: number }
        | undefined;

      let prefix = '';
      if (isFullRebuild) {
        prefix = `${total.toLocaleString()} docs analyzed (full rebuild)`;
      } else if (analyzed > 0 || skipped > 0) {
        prefix = `${analyzed.toLocaleString()} new docs analyzed`;
      }

      const totalSuffix =
        !isFullRebuild && total > 0 ? ` (of ${total.toLocaleString()} total)` : '';

      const groupParts: string[] = [];
      if (result.groupsCreated > 0) groupParts.push(`${result.groupsCreated} groups created`);
      if (result.groupsUpdated > 0) groupParts.push(`${result.groupsUpdated} groups updated`);
      if (result.groupsRemoved > 0) groupParts.push(`${result.groupsRemoved} groups removed`);

      if (!prefix && groupParts.length === 0 && skipped === 0) {
        return {
          pairsSuppressed,
          text: 'No duplicates found',
          skipped: 0,
          totalSuffix: '',
          groupsSuffix: '',
          skipReasons: null,
        };
      }

      return {
        pairsSuppressed,
        text: prefix,
        skipped,
        totalSuffix,
        groupsSuffix: groupParts.length > 0 ? groupParts.join(', ') : '',
        skipReasons: reasons ?? null,
        minWords: Number.isInteger(result.minWords) && result.minWords > 0 ? result.minWords : null,
      };
    } catch {
      return null;
    }
  });

  const typeLabels: Record<string, string> = {
    sync: 'Sync',
    analysis: 'Analysis',
    batch_operation: 'Batch Delete',
    ai_processing: 'AI Processing',
    ai_apply: 'AI Apply',
    ai_revert: 'AI Revert',
    custom_field_discovery: 'Custom Field Discovery',
  };
</script>

<!-- A row, not a card: hairline rule, no fill, no radius. The per-type result
     summaries are the Detail text; duration is right-aligned mono. -->
<div class="border-border flex items-center gap-4 border-b px-1 py-3">
  <div class="min-w-0 flex-1">
    <div class="flex items-center gap-2">
      <span class="text-ink text-base font-medium">{typeLabels[type] ?? type}</span>
      <StatusBadge {status} />
    </div>
    {#if (status === 'running' || status === 'paused') && progress !== undefined}
      <div class="mt-2">
        <ProgressBar
          size="cell"
          {progress}
          phaseProgress={phaseProgress ?? undefined}
          message={progressMessage ?? ''}
          ariaLabel={`${typeLabels[type] ?? type} progress`}
          paused={status === 'paused'}
        />
      </div>
    {/if}
    {#if status === 'failed' && errorMessage}
      <p class="text-ember mt-1 truncate text-sm" title={errorMessage}>{errorMessage}</p>
    {/if}
    {#if analysisParts}
      <p class="text-ink-light mt-1 text-sm">
        {analysisParts.text}{#if analysisParts.skipped > 0}{#if analysisParts.text},
          {/if}{#if analysisParts.skipReasons}<RichTooltip position="bottom">
              {#snippet children({ describedBy, onTriggerClick, onTriggerKeyDown })}
                <button
                  type="button"
                  class="inline cursor-help border-b border-dotted border-current bg-transparent p-0 text-inherit"
                  aria-describedby={describedBy}
                  onclick={onTriggerClick}
                  onkeydown={onTriggerKeyDown}
                >
                  {analysisParts.skipped.toLocaleString()} skipped
                </button>
              {/snippet}{#snippet content()}<p class="font-semibold">Skip reasons</p>
                {#if analysisParts.skipReasons?.excludedByTag && analysisParts.skipReasons.excludedByTag > 0}<p
                    class="mt-1"
                  >
                    Excluded by tag: {analysisParts.skipReasons.excludedByTag.toLocaleString()}
                  </p>{/if}
                {#if analysisParts.skipReasons?.noContent && analysisParts.skipReasons.noContent > 0}<p
                    class="mt-1"
                  >
                    No text content: {analysisParts.skipReasons.noContent.toLocaleString()}
                  </p>{/if}
                {#if analysisParts.skipReasons?.tooShort && analysisParts.skipReasons.tooShort > 0}<p
                    class="mt-1"
                  >
                    Too few words{#if analysisParts.minWords}
                      (&lt;{analysisParts.minWords}){/if}: {analysisParts.skipReasons.tooShort.toLocaleString()}
                  </p>{/if}
                {#if analysisParts.skipReasons?.shinglesFailed && analysisParts.skipReasons.shinglesFailed > 0}<p
                    class="mt-1"
                  >
                    Processing failed: {analysisParts.skipReasons.shinglesFailed.toLocaleString()}
                  </p>{/if}{/snippet}
            </RichTooltip>{:else}{analysisParts.skipped.toLocaleString()} skipped{/if}{/if}{analysisParts.totalSuffix}{#if analysisParts.groupsSuffix},
          {analysisParts.groupsSuffix}{/if}
      </p>
      {#if analysisParts.pairsSuppressed > 0}
        <p class="text-ink-light mt-1 text-sm">
          {analysisParts.pairsSuppressed.toLocaleString()} pairs skipped: previously marked not duplicates
        </p>
      {/if}
    {:else if resultSummary}
      <p class="text-ink-light mt-1 text-sm">{resultSummary}</p>
    {/if}
  </div>
  {#if duration}
    <span class="text-muted shrink-0 text-right font-mono text-xs tabular-nums">{duration}</span>
  {/if}
</div>
