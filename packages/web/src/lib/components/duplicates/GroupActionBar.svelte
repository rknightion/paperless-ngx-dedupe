<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import {
    deletionDisconnectedOutcome,
    resolveDeletionOutcome,
    type FeedbackTone,
    type UndoDeletionRun,
  } from '$lib/job-workflows';
  let deletionRun = $state<UndoDeletionRun | null>(null);
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { Button, Checkbox, ConfirmDialog, RecycleBinPrompt, Spinner } from '$lib/components';
  import ModalDialog from '$lib/components/ui/ModalDialog.svelte';
  import { connectJobSSE } from '$lib/sse';
  import ArrowCounterClockwiseIcon from 'phosphor-svelte/lib/ArrowCounterClockwiseIcon';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircleIcon';
  import TrashIcon from 'phosphor-svelte/lib/TrashIcon';
  import XCircleIcon from 'phosphor-svelte/lib/XCircleIcon';
  import { type FrozenDuplicateGroup } from '@paperless-dedupe/core';
  import MetadataMergePreview from './MetadataMergePreview.svelte';

  const readOnly = $derived(page.data.readOnly === true);

  interface Props {
    groupId: string;
    status: string;
    memberCount: number;
    onaction?: () => void;
    returnParams?: string;
    returnUrl?: string;
  }

  let {
    groupId,
    status,
    memberCount,
    onaction,
    returnParams = '',
    returnUrl = '',
  }: Props = $props();

  let returnHref = $derived(
    returnUrl || (returnParams ? `/duplicates?${returnParams}` : '/duplicates'),
  );

  let isUpdating = $state(false);
  let feedback = $state<{ tone: Exclude<FeedbackTone, 'success'>; message: string } | null>(null);
  const deleteCountId = $props.id();
  const deleteCount = $derived(Math.max(0, memberCount - 1));

  let showDeleteConfirm = $state(false);
  let mergeMetadata = $state(false);
  let mergePreview = $state<FrozenDuplicateGroup['merge'] | null>(null);
  let mergePlanToken = $state<string | null>(null);
  let mergeLoading = $state(false);
  let mergeError = $state<string | null>(null);
  let mergeGeneration = 0;
  let deleteProgress = $state<{ progress: number; message: string } | null>(null);
  let showRecycleBinPrompt = $state(false);
  let deleteButtonRef = $state<HTMLButtonElement | null>(null);
  let deleteStream: ReturnType<typeof connectJobSSE> | null = null;

  onDestroy(() => deleteStream?.close());

  async function closeRecycleBinPrompt() {
    showRecycleBinPrompt = false;
    await tick();
    await goto(returnHref);
  }

  async function previewMerge(enabled: boolean) {
    mergeMetadata = enabled;
    mergePreview = null;
    mergePlanToken = null;
    mergeError = null;
    const generation = ++mergeGeneration;
    mergeLoading = enabled;
    if (!enabled) return;
    const selectedGroup = groupId;
    try {
      const response = await fetch('/api/v1/batch/delete-non-primary/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ groupIds: [selectedGroup], mergeMetadata: true }),
      });
      const body = await response.json();
      if (generation !== mergeGeneration || !showDeleteConfirm || selectedGroup !== groupId) return;
      if (!response.ok) throw new Error(body.error?.message ?? 'Unable to preview metadata');
      mergePreview = body.data.groups[0].merge;
      mergePlanToken = body.data.planToken;
    } catch (error) {
      if (generation === mergeGeneration)
        mergeError = error instanceof Error ? error.message : 'Unable to preview metadata';
    } finally {
      if (generation === mergeGeneration) mergeLoading = false;
    }
  }

  async function setStatus(newStatus: string) {
    isUpdating = true;
    feedback = null;
    try {
      const res = await fetch(`/api/v1/duplicates/${groupId}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus }),
      });
      if (!res.ok) throw new Error('Failed to update status');
      onaction?.();
    } catch (e) {
      feedback = { tone: 'error', message: e instanceof Error ? e.message : 'Unknown error' };
    } finally {
      isUpdating = false;
    }
  }

  async function deleteNonPrimary() {
    if (readOnly) return;
    if (mergeMetadata && (mergeLoading || !mergePlanToken || mergeError)) return;
    showDeleteConfirm = false;
    isUpdating = true;
    feedback = null;
    try {
      const res = await fetch('/api/v1/batch/delete-non-primary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          mergeMetadata
            ? { planToken: mergePlanToken, confirm: true }
            : { groupIds: [groupId], confirm: true },
        ),
      });
      if (!res.ok) throw new Error('Failed to start delete operation');

      const json = await res.json();
      const jobId = json.data?.jobId;
      if (jobId) {
        deleteProgress = { progress: 0, message: 'Starting...' };
        deleteStream?.close();
        deleteStream = connectJobSSE(jobId, {
          onProgress: (data) => {
            deleteProgress = { progress: data.progress, message: data.message ?? '' };
          },
          onConnectionStateChange: (state) => {
            if (state === 'reconnecting' && deleteProgress) {
              deleteProgress = {
                ...deleteProgress,
                message: 'Connection interrupted, reconnecting...',
              };
            }
          },
          onComplete: (event) => {
            deleteStream = null;
            deleteProgress = null;
            isUpdating = false;
            const outcome = resolveDeletionOutcome(event);
            deletionRun = outcome.deletionRun;
            showRecycleBinPrompt = outcome.openRecycleBinPrompt;
            if (outcome.outcome !== 'completed') {
              feedback = {
                tone: outcome.tone === 'error' ? 'error' : 'warning',
                message: outcome.message,
              };
            }
          },
          onDisconnect: () => {
            deleteStream = null;
            deleteProgress = null;
            isUpdating = false;
            const outcome = deletionDisconnectedOutcome();
            deletionRun = outcome.deletionRun;
            showRecycleBinPrompt = outcome.openRecycleBinPrompt;
            feedback = { tone: 'warning', message: outcome.message };
          },
        });
      } else {
        isUpdating = false;
        onaction?.();
      }
    } catch (e) {
      feedback = { tone: 'error', message: e instanceof Error ? e.message : 'Unknown error' };
      isUpdating = false;
    }
  }
</script>

<div
  class="border-border flex flex-wrap items-center gap-2 border px-4 py-3 max-md:gap-1.5 max-md:p-2 {status ===
  'pending'
    ? 'bg-surface'
    : 'bg-canvas'}"
>
  {#if status === 'pending'}
    <Button
      variant="ghost"
      class="max-md:h-8 max-md:flex-1 max-md:px-1.5 max-md:[&>svg]:hidden"
      icon={XCircleIcon}
      onclick={() => setStatus('false_positive')}
      disabled={isUpdating}
    >
      Not a Duplicate
    </Button>

    <Button
      variant="secondary"
      class="max-md:h-8 max-md:flex-1 max-md:px-1.5 max-md:[&>svg]:hidden"
      icon={CheckCircleIcon}
      onclick={() => setStatus('ignored')}
      disabled={isUpdating}
    >
      Keep All
    </Button>

    <Button
      bind:ref={deleteButtonRef}
      variant="destructive"
      ariaLabel="Delete Duplicates"
      describedBy={deleteCountId}
      class="max-md:h-8 max-md:flex-1 max-md:px-1.5"
      icon={TrashIcon}
      onclick={() => {
        void previewMerge(false);
        showDeleteConfirm = true;
      }}
      disabled={readOnly || isUpdating || memberCount < 2}
      title={readOnly ? 'Paperless is read-only' : undefined}
    >
      Delete Duplicates
      <span aria-hidden="true" class="font-mono tabular-nums">({deleteCount})</span>
    </Button>
    <span id={deleteCountId} class="sr-only">
      Deletes {deleteCount} non-primary {deleteCount === 1 ? 'document' : 'documents'}.
    </span>
  {:else if status === 'deleted'}
    <p class="text-muted text-sm">
      This group has been resolved — documents were deleted from Paperless-NGX.
    </p>
  {:else}
    <Button
      variant="secondary"
      icon={ArrowCounterClockwiseIcon}
      onclick={() => setStatus('pending')}
      disabled={isUpdating}
    >
      Reopen
    </Button>
  {/if}

  {#if deleteProgress}
    <div role="status" class="text-muted flex items-center gap-2 text-sm">
      <Spinner size="sm" label={null} class="text-accent" />
      <span class="font-mono text-xs tabular-nums">
        {deleteProgress.message || `${Math.round(deleteProgress.progress * 100)}%`}
      </span>
    </div>
  {/if}

  {#if feedback}
    <span
      role={feedback.tone === 'error' ? 'alert' : 'status'}
      class="text-sm {feedback.tone === 'error' ? 'text-ember' : 'text-warn'}"
    >
      {feedback.message}
    </span>
  {/if}
</div>

<ConfirmDialog
  open={showDeleteConfirm}
  title="Delete Non-Primary Documents"
  message="This will delete all non-primary documents in this group from Paperless-NGX. Documents are moved to the Paperless-NGX recycle bin and can be restored from there."
  confirmLabel="Delete Documents"
  variant="ember"
  confirmDisabled={readOnly || (mergeMetadata && (mergeLoading || !mergePlanToken || !!mergeError))}
  onconfirm={deleteNonPrimary}
  oncancel={() => {
    showDeleteConfirm = false;
  }}
>
  <div class="mt-4">
    <Checkbox
      checked={mergeMetadata}
      disabled={mergeLoading}
      label="Copy missing tags and metadata to the kept document"
      onchange={(checked) => previewMerge(checked)}
    />
    {#if mergeLoading}
      <p role="status" class="text-muted mt-2 text-sm">Preparing metadata preview…</p>
    {:else if mergeError}
      <p role="alert" class="text-ember mt-2 text-sm">{mergeError}</p>
    {:else if mergePreview}
      <MetadataMergePreview merge={mergePreview} />
    {/if}
  </div>
</ConfirmDialog>

{#if showRecycleBinPrompt}
  <ModalDialog
    open
    title="Delete Complete"
    fallbackFocus={deleteButtonRef}
    onclose={() => void closeRecycleBinPrompt()}
  >
    <RecycleBinPrompt {deletionRun} onclose={() => void closeRecycleBinPrompt()} />
  </ModalDialog>
{/if}
