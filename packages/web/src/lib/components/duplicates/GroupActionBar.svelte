<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import {
    deletionDisconnectedOutcome,
    resolveDeletionOutcome,
    type DeletionOutcome,
    type FeedbackTone,
    type UndoDeletionRun,
  } from '$lib/job-workflows';
  let deletionRun = $state<UndoDeletionRun | null>(null);
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { Button, Checkbox, ConfirmDialog, RecycleBinPrompt, Spinner } from '$lib/components';
  import ModalDialog from '$lib/components/ui/ModalDialog.svelte';
  import {
    createDeletionPreview,
    formatPlanConflictMessage,
    formatRetryableJobConflictMessage,
    getDeletionPreviewRemainingMs,
    isDeletionPreviewExpired,
    isRetryableJobConflict,
    MAX_EXPIRY_TIMER_MS,
    type DuplicateDeletionPreview,
  } from '$lib/duplicate-deletion-preview';
  import { connectJobSSE } from '$lib/sse';
  import ArrowCounterClockwiseIcon from 'phosphor-svelte/lib/ArrowCounterClockwiseIcon';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircleIcon';
  import TrashIcon from 'phosphor-svelte/lib/TrashIcon';
  import XCircleIcon from 'phosphor-svelte/lib/XCircleIcon';
  import DeletionPlanList from './DeletionPlanList.svelte';
  import UndoDeletion from './UndoDeletion.svelte';

  const readOnly = $derived(page.data.readOnly === true);

  interface Props {
    groupId: string;
    status: string;
    memberCount: number;
    disabled?: boolean;
    onaction?: () => void | Promise<void>;
    onbusychange?: (busy: boolean) => void;
    returnParams?: string;
    returnUrl?: string;
  }

  let {
    groupId,
    status,
    memberCount,
    disabled = false,
    onaction,
    onbusychange,
    returnParams = '',
    returnUrl = '',
  }: Props = $props();

  const returnHref = $derived(
    returnUrl || (returnParams ? `/duplicates?${returnParams}` : '/duplicates'),
  );

  let isUpdating = $state(false);
  let feedback = $state<{ tone: Exclude<FeedbackTone, 'success'>; message: string } | null>(null);
  const deleteCountId = $props.id();
  const deleteCount = $derived(Math.max(0, memberCount - 1));

  let showDeleteConfirm = $state(false);
  let mergeMetadata = $state(false);
  let preview = $state<DuplicateDeletionPreview | null>(null);
  let previewLoading = $state(false);
  let previewExpired = $state(false);
  let previewError = $state<string | null>(null);
  let deleteWarning = $state<string | null>(null);
  let previewGeneration = 0;
  let previewController: AbortController | null = null;
  let deleteProgress = $state<{ progress: number; message: string } | null>(null);
  let showRecycleBinPrompt = $state(false);
  let recycleBinBusy = $state(false);
  let deletionUndone = $state(false);
  let deleteButtonRef = $state<HTMLButtonElement | null>(null);
  let actionBar = $state<HTMLDivElement>();
  let deleteStream: ReturnType<typeof connectJobSSE> | null = null;
  let activeGroupId = untrack(() => groupId);

  const controlsDisabled = $derived(isUpdating || disabled);

  $effect.pre(() => {
    if (groupId !== activeGroupId) {
      activeGroupId = groupId;
      deleteStream?.close();
      deleteStream = null;
      isUpdating = false;
      feedback = null;
      closeDeleteConfirm();
      deleteProgress = null;
      showRecycleBinPrompt = false;
      recycleBinBusy = false;
      deletionUndone = false;
      deletionRun = null;
    }
  });

  $effect(() => {
    if (!showDeleteConfirm || !preview) {
      previewExpired = false;
      return;
    }
    const remaining = getDeletionPreviewRemainingMs(preview.expiresAt);
    if (remaining === null) return;
    if (remaining <= 0) {
      previewExpired = true;
      return;
    }
    previewExpired = false;
    if (remaining > MAX_EXPIRY_TIMER_MS) return;
    const timer = setTimeout(() => {
      previewExpired = true;
    }, remaining);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    onbusychange?.(isUpdating);
  });

  onDestroy(() => {
    deleteStream?.close();
    deleteStream = null;
    previewController?.abort();
    previewController = null;
    onbusychange?.(false);
  });

  async function closeRecycleBinPrompt() {
    if (recycleBinBusy) return;
    showRecycleBinPrompt = false;
    if (deletionUndone) {
      deletionRun = null;
      feedback = null;
      return;
    }
    await tick();
    await goto(returnHref);
  }

  function closeDeleteConfirm() {
    showDeleteConfirm = false;
    previewController?.abort();
    previewController = null;
    previewGeneration++;
    previewLoading = false;
    preview = null;
    previewExpired = false;
    previewError = null;
    deleteWarning = null;
    mergeMetadata = false;
  }

  function openDeleteConfirm() {
    if (readOnly || controlsDisabled || memberCount < 2) return;
    showDeleteConfirm = true;
    void loadDeletePreview(false);
  }

  async function loadDeletePreview(enabled: boolean) {
    previewController?.abort();
    const controller = new AbortController();
    previewController = controller;
    mergeMetadata = enabled;
    preview = null;
    previewExpired = false;
    previewError = null;
    deleteWarning = null;
    const generation = ++previewGeneration;
    previewLoading = true;
    const selectedGroup = groupId;
    try {
      const result = await createDeletionPreview([selectedGroup], {
        mergeMetadata: enabled,
        signal: controller.signal,
      });
      if (generation !== previewGeneration || !showDeleteConfirm || selectedGroup !== groupId) {
        return;
      }
      preview = result;
      previewExpired = isDeletionPreviewExpired(result.expiresAt);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      if (generation === previewGeneration && showDeleteConfirm && selectedGroup === groupId) {
        previewError =
          error instanceof Error
            ? error.message
            : 'Unable to create the reviewed deletion preview. Try again.';
      }
    } finally {
      if (generation === previewGeneration) previewLoading = false;
    }
  }

  async function setStatus(newStatus: string) {
    if (controlsDisabled) return;
    const targetGroupId = groupId;
    isUpdating = true;
    feedback = null;
    try {
      const res = await fetch(`/api/v1/duplicates/${targetGroupId}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: newStatus }),
      });
      if (!res.ok) throw new Error('Failed to update status');
      if (groupId !== targetGroupId) return;
      await onaction?.();
    } catch (e) {
      if (groupId === targetGroupId) {
        feedback = { tone: 'error', message: e instanceof Error ? e.message : 'Unknown error' };
      }
    } finally {
      if (groupId === targetGroupId) {
        isUpdating = false;
      }
    }
  }

  async function finishDeletion(targetGroupId: string, outcome: DeletionOutcome) {
    if (groupId !== targetGroupId) return;
    deleteStream = null;
    deleteProgress = null;
    deletionRun = outcome.deletionRun;
    showRecycleBinPrompt = outcome.openRecycleBinPrompt;
    if (outcome.tone !== 'success' || !outcome.openRecycleBinPrompt) {
      feedback = {
        tone: outcome.tone === 'error' ? 'error' : 'warning',
        message: outcome.message,
      };
    }
    try {
      if (!outcome.openRecycleBinPrompt) await onaction?.();
    } catch {
      if (groupId === targetGroupId) {
        feedback = {
          tone: 'error',
          message: `${outcome.message} Unable to refresh this group. Reload the page to review it.`,
        };
      }
    } finally {
      if (groupId === targetGroupId) isUpdating = false;
    }
  }

  async function deleteNonPrimary() {
    if (
      readOnly ||
      controlsDisabled ||
      previewLoading ||
      !preview ||
      previewExpired ||
      previewError
    ) {
      return;
    }
    if (isDeletionPreviewExpired(preview.expiresAt)) {
      previewExpired = true;
      return;
    }
    const targetGroupId = groupId;
    const planToken = preview.planToken;
    deleteWarning = null;
    deletionUndone = false;
    isUpdating = true;
    feedback = null;
    try {
      const res = await fetch('/api/v1/batch/delete-non-primary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planToken, confirm: true }),
      });
      const json = await res.json().catch(() => null);
      if (groupId !== targetGroupId) return;
      if (!res.ok) {
        if (isRetryableJobConflict(res.status, json?.error)) {
          deleteWarning = formatRetryableJobConflictMessage(json?.error?.message);
          isUpdating = false;
          return;
        }
        throw new Error(formatPlanConflictMessage(res.status, json?.error?.message));
      }
      closeDeleteConfirm();

      const jobId = json?.data?.jobId;
      if (jobId) {
        deleteProgress = { progress: 0, message: 'Starting...' };
        deleteStream?.close();
        deleteStream = connectJobSSE(jobId, {
          onProgress: (data) => {
            if (groupId !== targetGroupId) return;
            deleteProgress = { progress: data.progress, message: data.message ?? '' };
          },
          onConnectionStateChange: (state) => {
            if (groupId !== targetGroupId) return;
            if (state === 'reconnecting' && deleteProgress) {
              deleteProgress = {
                ...deleteProgress,
                message: 'Connection interrupted, reconnecting...',
              };
            }
          },
          onComplete: (event) => void finishDeletion(targetGroupId, resolveDeletionOutcome(event)),
          onDisconnect: () => void finishDeletion(targetGroupId, deletionDisconnectedOutcome()),
        });
      } else {
        isUpdating = false;
        await onaction?.();
      }
    } catch (e) {
      if (groupId === targetGroupId) {
        if (showDeleteConfirm) closeDeleteConfirm();
        feedback = { tone: 'error', message: e instanceof Error ? e.message : 'Unknown error' };
        isUpdating = false;
      }
    }
  }
</script>

<div
  bind:this={actionBar}
  tabindex="-1"
  role="group"
  aria-label="Duplicate group actions"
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
      disabled={controlsDisabled}
    >
      Not a Duplicate
    </Button>

    <Button
      variant="secondary"
      class="max-md:h-8 max-md:flex-1 max-md:px-1.5 max-md:[&>svg]:hidden"
      icon={CheckCircleIcon}
      onclick={() => setStatus('ignored')}
      disabled={controlsDisabled}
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
      onclick={openDeleteConfirm}
      disabled={readOnly || controlsDisabled || memberCount < 2}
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
      disabled={controlsDisabled}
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
    {#if !showRecycleBinPrompt && deletionRun}
      <UndoDeletion run={deletionRun} />
    {/if}
  {/if}
</div>

<ConfirmDialog
  open={showDeleteConfirm}
  title="Delete Non-Primary Documents"
  message="Review the kept primary document and the documents that will be moved to the Paperless-NGX recycle bin. Deleted documents can be restored from the recycle bin."
  confirmLabel="Delete Documents"
  variant="ember"
  confirmDisabled={readOnly ||
    controlsDisabled ||
    previewLoading ||
    !preview ||
    previewExpired ||
    !!previewError}
  closeDisabled={isUpdating}
  onconfirm={deleteNonPrimary}
  oncancel={closeDeleteConfirm}
  fallbackFocus={actionBar}
>
  <div class="mt-4 space-y-3">
    <Checkbox
      checked={mergeMetadata}
      disabled={previewLoading || isUpdating}
      label="Copy missing tags and metadata to the kept document"
      onchange={(checked) => void loadDeletePreview(checked)}
    />
    {#if isUpdating}
      <p role="status" class="text-muted text-sm">Starting deletion…</p>
    {:else if deleteWarning && !previewExpired}
      <p role="alert" class="border-warn bg-warn-light text-warn border px-3 py-2 text-sm">
        {deleteWarning}
      </p>
    {/if}
    {#if previewLoading}
      <p role="status" class="text-muted text-sm">Preparing deletion preview…</p>
    {:else if previewError}
      <p role="alert" class="text-ember text-sm">{previewError}</p>
      <Button
        variant="outline"
        size="sm"
        onclick={() => void loadDeletePreview(mergeMetadata)}
        disabled={previewLoading || isUpdating}
      >
        Refresh preview
      </Button>
    {:else if preview}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need to scroll the plan.) -->
      <div
        role="region"
        aria-label="Deletion plan"
        tabindex="0"
        class="max-h-[45vh] overflow-y-auto pr-1"
      >
        <DeletionPlanList
          {preview}
          expired={previewExpired}
          disabled={previewLoading || isUpdating}
          onrefresh={() => void loadDeletePreview(mergeMetadata)}
        />
      </div>
    {/if}
  </div>
</ConfirmDialog>

{#if showRecycleBinPrompt}
  <ModalDialog
    open
    title="Delete Complete"
    fallbackFocus={deleteButtonRef}
    closeDisabled={recycleBinBusy}
    onclose={() => void closeRecycleBinPrompt()}
  >
    <RecycleBinPrompt
      {deletionRun}
      onbusychange={(busy) => (recycleBinBusy = busy)}
      onrestored={() => (deletionUndone = true)}
      onclose={() => void closeRecycleBinPrompt()}
    />
  </ModalDialog>
{/if}
