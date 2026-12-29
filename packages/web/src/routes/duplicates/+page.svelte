<script lang="ts">
  import {
    deletionDisconnectedOutcome,
    resolveDeletionOutcome,
    type FeedbackTone,
    type UndoDeletionRun,
  } from '$lib/job-workflows';
  let deletionRun = $state<UndoDeletionRun | null>(null);
  import { untrack } from 'svelte';
  import { beforeNavigate, refreshAll } from '$app/navigation';
  import { page } from '$app/state';
  import { connectJobSSE } from '$lib/sse';
  import { Button, ConfirmDialog, GroupPreviewModal, RecycleBinPrompt } from '$lib/components';
  import ModalDialog from '$lib/components/ui/ModalDialog.svelte';
  import BulkDeletePreview from '$lib/components/duplicates/BulkDeletePreview.svelte';
  import {
    pruneSelectedGroupIds,
    resolveBatchStatusFeedback,
  } from '$lib/components/duplicates/duplicate-inbox-state';
  import DuplicateInboxFilters from '$lib/components/duplicates/DuplicateInboxFilters.svelte';
  import DuplicateInboxList from '$lib/components/duplicates/DuplicateInboxList.svelte';
  import UndoDeletion from '$lib/components/duplicates/UndoDeletion.svelte';
  import { trackCsvExported, trackDuplicatesBulkAction, trackPurgeDeleted } from '$lib/faro-events';
  import DownloadSimpleIcon from 'phosphor-svelte/lib/DownloadSimpleIcon';
  import GraphIcon from 'phosphor-svelte/lib/GraphIcon';
  import MagicWandIcon from 'phosphor-svelte/lib/MagicWandIcon';
  import TrashIcon from 'phosphor-svelte/lib/TrashIcon';

  let { data } = $props();
  const readOnly = $derived(data.readOnly === true);
  let selectedIds = $state<Set<string>>(new Set());
  let isSubmitting = $state(false);
  let actionFeedback = $state<{ type: FeedbackTone; message: string } | null>(null);
  let showDeletePreview = $state(false);
  let purgeConfirmedCount = $state<number | null>(null);
  const purgeDisplayCount = $derived(purgeConfirmedCount ?? data.deletedGroupCount);
  let showRecycleBinPrompt = $state(false);
  let recycleBinBusy = $state(false);
  let pageHeading = $state<HTMLHeadingElement | null>(null);
  let bulkActionsHeight = $state(0);
  let deleteProgress = $state<{ progress: number; message: string } | null>(null);
  let deleteStream: ReturnType<typeof connectJobSSE> | null = null;
  let previewGroup = $state<{
    id: string;
    primaryDocumentTitle: string | null;
    confidenceScore: number;
    detailHref: string;
  } | null>(null);

  beforeNavigate(({ to, shallow, cancel }) => {
    if (!deleteProgress || shallow) return;
    const destination = to?.route.id;
    if (
      destination !== '/duplicates/[id]' &&
      destination !== '/duplicates/graph' &&
      destination !== '/duplicates/wizard'
    ) {
      return;
    }
    if (
      !window.confirm(
        'Deletion will continue if you leave, but you will not see its progress or completion here. Leave this page?',
      )
    ) {
      cancel();
    }
  });

  $effect(() => {
    return () => {
      deleteStream?.close();
    };
  });

  let lastUrlSearch = page.url.search;

  $effect(() => {
    const currentSearch = page.url.search;
    const currentGroups = data.groups;
    if (currentSearch !== lastUrlSearch) {
      lastUrlSearch = currentSearch;
      selectedIds = new Set();
      showDeletePreview = false;
      return;
    }
    const currentSelected = untrack(() => selectedIds);
    const nextSelected = pruneSelectedGroupIds(currentSelected, currentGroups);
    if (nextSelected.size !== currentSelected.size) {
      selectedIds = nextSelected;
      if (nextSelected.size === 0) {
        showDeletePreview = false;
      }
    }
  });

  async function batchStatus(status: 'false_positive' | 'ignored') {
    if (isSubmitting || selectedIds.size === 0) return;
    const requestedIds = [...selectedIds];
    isSubmitting = true;
    actionFeedback = null;
    trackDuplicatesBulkAction(status, requestedIds.length);
    try {
      const response = await fetch('/api/v1/batch/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ groupIds: requestedIds, status }),
      });
      const body = await response.json();
      if (!response.ok) {
        actionFeedback = { type: 'error', message: body.error?.message ?? 'Action failed' };
        return;
      }
      const updated = typeof body.data?.updated === 'number' ? body.data.updated : 0;
      actionFeedback = resolveBatchStatusFeedback(updated, requestedIds.length);
      selectedIds = new Set();
      await refreshAll();
    } catch {
      actionFeedback = { type: 'error', message: 'Request failed' };
    } finally {
      isSubmitting = false;
    }
  }

  function deletionSubmitted(jobId?: string) {
    showDeletePreview = false;
    trackDuplicatesBulkAction('delete', selectedIds.size);
    if (!jobId) {
      isSubmitting = false;
      actionFeedback = { type: 'success', message: 'Reviewed deletion submitted.' };
      return;
    }
    isSubmitting = true;
    actionFeedback = null;
    deleteProgress = { progress: 0, message: 'Starting reviewed deletion…' };
    deleteStream?.close();
    deleteStream = connectJobSSE(jobId, {
      onProgress: (event) => {
        deleteProgress = { progress: event.progress, message: event.message ?? '' };
      },
      onConnectionStateChange: (state) => {
        if (state === 'reconnecting' && deleteProgress) {
          deleteProgress = {
            ...deleteProgress,
            message: 'Connection interrupted, reconnecting...',
          };
        }
      },
      onComplete: async (event) => {
        deleteStream = null;
        deleteProgress = null;
        isSubmitting = false;
        const outcome = resolveDeletionOutcome(event);
        deletionRun = outcome.deletionRun;
        showRecycleBinPrompt = outcome.openRecycleBinPrompt;
        if (outcome.ok) {
          selectedIds = new Set();
        }
        if (outcome.tone !== 'success' || !outcome.openRecycleBinPrompt) {
          actionFeedback = { type: outcome.tone, message: outcome.message };
        }
        await refreshAll();
      },
      onDisconnect: () => {
        deleteStream = null;
        deleteProgress = null;
        isSubmitting = false;
        const outcome = deletionDisconnectedOutcome();
        deletionRun = outcome.deletionRun;
        showRecycleBinPrompt = false;
        actionFeedback = { type: outcome.tone, message: outcome.message };
      },
    });
  }

  async function purgeDeleted() {
    const expectedCount = purgeConfirmedCount;
    if (expectedCount === null) return;
    purgeConfirmedCount = null;
    isSubmitting = true;
    actionFeedback = null;
    try {
      const response = await fetch('/api/v1/batch/purge-deleted', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedCount }),
      });
      const body = await response.json();
      if (!response.ok) {
        const issue = body.error?.validationIssues?.[0];
        const staleCount = response.status === 409 && issue?.path?.[0] === 'expectedCount';
        actionFeedback = {
          type: 'error',
          message: (staleCount ? issue.message : body.error?.message) ?? 'Purge failed',
        };
        if (staleCount) await refreshAll();
        return;
      }
      trackPurgeDeleted(body.data.purged);
      actionFeedback = {
        type: 'success',
        message: `Purged ${body.data.purged} deleted group(s) from the database.`,
      };
      await refreshAll();
    } catch {
      actionFeedback = { type: 'error', message: 'Request failed' };
    } finally {
      isSubmitting = false;
    }
  }
</script>

<svelte:head>
  <title>Duplicates - Paperless NGX Dedupe</title>
</svelte:head>

<div
  class={[
    'duplicates-page space-y-4',
    { 'has-bulk-actions': selectedIds.size > 0 || deleteProgress },
  ]}
  style:--bulk-actions-height={`${bulkActionsHeight}px`}
>
  <header class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
    <div class="flex items-baseline gap-3">
      <h1 bind:this={pageHeading} tabindex="-1" class="text-ink text-2xl font-bold tracking-tight">
        Duplicate Groups
      </h1>
      <span class="text-muted font-mono text-sm tabular-nums">{data.total}</span>
    </div>
    <div class="grid grid-cols-1 gap-2 min-[430px]:grid-cols-2 sm:flex sm:flex-wrap lg:flex-nowrap">
      <Button
        variant="ghost"
        href="/api/v1/export/duplicates.csv?{page.url.searchParams.toString()}"
        icon={DownloadSimpleIcon}
        fullWidth
        onclick={() => trackCsvExported()}
      >
        Export CSV
      </Button>
      <Button variant="secondary" href="/duplicates/graph" icon={GraphIcon} fullWidth>
        Similarity Graph
      </Button>
      {#if data.deletedGroupCount > 0}
        <Button
          variant="ghost"
          icon={TrashIcon}
          fullWidth
          disabled={isSubmitting}
          class="text-ember"
          onclick={() => (purgeConfirmedCount = data.deletedGroupCount)}
        >
          Purge All {data.deletedGroupCount} Deleted
        </Button>
      {/if}
      <!-- One primary action per view region: the wizard is the committing one. -->
      <Button href="/duplicates/wizard" icon={MagicWandIcon} fullWidth>
        Bulk Operations Wizard
      </Button>
    </div>
  </header>

  <p class="text-muted text-sm">
    Review likely matches before acting. Paperless-NGX deletions go to its recycle bin and are not
    permanently removed by this workflow.
  </p>

  {#if actionFeedback}
    <div
      role={actionFeedback.type === 'error' ? 'alert' : 'status'}
      class="flex flex-wrap items-center justify-between gap-3 border px-3 py-2 text-sm {actionFeedback.type ===
      'success'
        ? 'border-success bg-success-light text-success'
        : actionFeedback.type === 'warning'
          ? 'border-warn bg-warn-light text-warn'
          : 'border-ember bg-ember-light text-ember'}"
    >
      <span>{actionFeedback.message}</span>
      {#if !showRecycleBinPrompt && deletionRun}
        <UndoDeletion run={deletionRun} />
      {/if}
    </div>
  {/if}

  {#if data.paginationMode === 'inbox'}
    {const counts = $derived(data.queueCounts)}
    {const stats = $derived([
      ['Pending groups', counts.pending],
      ['High confidence groups', counts.highConfidence],
      ['Ambiguous groups', counts.ambiguous],
      ['Deleted groups', counts.deleted],
    ])}
    <dl
      class="border-border bg-border grid grid-cols-2 gap-px overflow-hidden rounded-xl border lg:grid-cols-4"
    >
      {#each stats as [label, count] (label)}
        <div class="bg-surface px-3 py-3 md:px-5">
          <dt class="label-micro">{label}</dt>
          <dd class="text-ink text-2xl font-semibold tabular-nums">{count.toLocaleString()}</dd>
        </div>
      {/each}
    </dl>
  {/if}

  <DuplicateInboxFilters
    paginationMode={data.paginationMode}
    queue={data.query?.queue ?? 'pending'}
    busy={isSubmitting}
    onfilterchange={() => {
      selectedIds = new Set();
      showDeletePreview = false;
    }}
  />

  <DuplicateInboxList
    groups={data.groups}
    deletionRuns={data.deletionRuns}
    total={data.total}
    limit={data.limit}
    offset={data.offset}
    paginationMode={data.paginationMode}
    nextCursor={data.nextCursor}
    {selectedIds}
    busy={isSubmitting}
    onselectionchange={(ids) => (selectedIds = ids)}
    onpreview={(group, detailHref) => (previewGroup = { ...group, detailHref })}
  />

  {#if selectedIds.size > 0 || deleteProgress}
    <!-- Pinned to the bottom edge of the content region, on the inverse surface. -->
    <div
      class="bg-inverse text-on-inverse sticky bottom-0 z-20 flex flex-wrap items-center gap-3 px-4 py-2.5 [--focus-ring:var(--color-on-inverse)]"
      bind:offsetHeight={bulkActionsHeight}
    >
      {#if selectedIds.size > 0}
        <section class="flex flex-wrap items-center gap-3" aria-label="Bulk actions">
          <span class="font-mono text-sm tabular-nums">{selectedIds.size} selected</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={isSubmitting}
            onclick={() => batchStatus('false_positive')}
          >
            Not Duplicates
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={isSubmitting}
            onclick={() => batchStatus('ignored')}
          >
            Keep All
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={readOnly || isSubmitting}
            title={readOnly ? 'Paperless is read-only' : undefined}
            onclick={() => (showDeletePreview = true)}
          >
            Delete Non-Primary
          </Button>
          <button
            type="button"
            disabled={isSubmitting}
            onclick={() => (selectedIds = new Set())}
            class="text-on-inverse hover:text-on-inverse/80 text-sm underline disabled:cursor-not-allowed disabled:opacity-50"
          >
            Clear selection
          </button>
        </section>
      {/if}
      {#if deleteProgress}
        <span class="font-mono text-xs tabular-nums" role="status">
          {deleteProgress.message || `${Math.round(deleteProgress.progress * 100)}%`}
        </span>
      {/if}
    </div>
  {/if}
</div>

<BulkDeletePreview
  open={showDeletePreview}
  groupIds={[...selectedIds]}
  oncancel={() => (showDeletePreview = false)}
  onsubmitted={deletionSubmitted}
  fallbackFocus={pageHeading}
/>

<ConfirmDialog
  open={purgeConfirmedCount !== null}
  title="Purge All {purgeDisplayCount} Deleted {purgeDisplayCount === 1 ? 'Group' : 'Groups'}"
  message="This permanently removes all {purgeDisplayCount} deleted group {purgeDisplayCount === 1
    ? 'record'
    : 'records'} across all filters from this app."
  detail="Paperless-NGX documents are not affected."
  confirmLabel="Purge All"
  variant="ember"
  onconfirm={purgeDeleted}
  oncancel={() => (purgeConfirmedCount = null)}
  fallbackFocus={pageHeading}
/>

{#if showRecycleBinPrompt}
  <ModalDialog
    open
    title="Delete complete"
    fallbackFocus={pageHeading}
    closeDisabled={recycleBinBusy}
    onclose={() => {
      if (!recycleBinBusy) showRecycleBinPrompt = false;
    }}
  >
    <RecycleBinPrompt
      {deletionRun}
      onbusychange={(busy) => (recycleBinBusy = busy)}
      onclose={() => {
        if (!recycleBinBusy) showRecycleBinPrompt = false;
      }}
    />
  </ModalDialog>
{/if}

{#if previewGroup}
  <GroupPreviewModal
    open
    groupId={previewGroup.id}
    groupTitle={previewGroup.primaryDocumentTitle ?? 'Untitled'}
    detailHref={previewGroup.detailHref}
    confidenceScore={previewGroup.confidenceScore}
    paperlessUrl={data.paperlessUrl}
    onclose={() => (previewGroup = null)}
  />
{/if}

<style>
  .duplicates-page.has-bulk-actions :global(tbody :focus) {
    /* Clear the bulk bar, the main padding and the focus outline. */
    scroll-margin-bottom: calc(var(--bulk-actions-height) + 1rem);
  }

  @media (min-width: 48rem) {
    .duplicates-page.has-bulk-actions :global(tbody :focus) {
      scroll-margin-bottom: calc(var(--bulk-actions-height) + 1.75rem);
    }
  }
</style>
