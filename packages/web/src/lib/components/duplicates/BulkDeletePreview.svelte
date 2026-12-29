<script lang="ts">
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import { Button, Checkbox, ConfirmDialog } from '$lib/components';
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
  import { isFocusableElement, trapFocusInContainer } from '$lib/components/ui/modal-focus';
  import DeletionPlanList from './DeletionPlanList.svelte';

  const readOnly = $derived(page.data.readOnly === true);

  interface Props {
    open: boolean;
    groupIds: string[];
    oncancel: () => void;
    onsubmitted: (jobId?: string) => void;
    fallbackFocus?: HTMLElement | null;
  }

  let { open, groupIds, oncancel, onsubmitted, fallbackFocus = null }: Props = $props();
  let dialog = $state<HTMLDialogElement>();
  let cancelButton = $state<HTMLButtonElement>();
  let preview = $state<DuplicateDeletionPreview | null>(null);
  let loading = $state(false);
  let executing = $state(false);
  let reviewed = $state(false);
  let expired = $state(false);
  let showConfirm = $state(false);
  let mergeMetadata = $state(false);
  let error = $state<string | null>(null);
  let warning = $state<string | null>(null);
  let snapshotIds = $state<string[]>([]);
  let wasOpen = $state(false);
  let requestGeneration = 0;
  let requestController: AbortController | null = null;
  let restoreFocus: HTMLElement | null = null;

  function restoreFocusTarget() {
    const target = restoreFocus;
    restoreFocus = null;
    if (isFocusableElement(target)) {
      target.focus();
      if (document.activeElement === target) return;
    }
    const fallback = untrack(() => fallbackFocus);
    if (isFocusableElement(fallback)) fallback.focus();
  }

  function selectionKey(ids: string[]): string {
    return [...ids].sort().join('\u0000');
  }

  function invalidatePlan(message: string) {
    preview = null;
    reviewed = false;
    expired = false;
    showConfirm = false;
    error = message;
  }

  async function loadPreview(ids = snapshotIds) {
    requestController?.abort();
    const controller = new AbortController();
    requestController = controller;
    const generation = ++requestGeneration;
    const expectedSelection = selectionKey(ids);
    loading = true;
    preview = null;
    reviewed = false;
    expired = false;
    showConfirm = false;
    error = null;
    warning = null;
    try {
      const result = await createDeletionPreview(ids, {
        mergeMetadata,
        signal: controller.signal,
      });
      if (
        generation !== requestGeneration ||
        expectedSelection !== selectionKey(snapshotIds) ||
        !open
      ) {
        return;
      }
      preview = result;
      expired = isDeletionPreviewExpired(result.expiresAt);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'AbortError') {
        return;
      }
      if (generation === requestGeneration && expectedSelection === selectionKey(snapshotIds)) {
        invalidatePlan(
          caught instanceof Error
            ? caught.message
            : 'Unable to create the reviewed deletion preview. Try again.',
        );
      }
    } finally {
      if (generation === requestGeneration) loading = false;
    }
  }

  $effect(() => {
    if (open && !wasOpen) {
      wasOpen = true;
      mergeMetadata = false;
      snapshotIds = [...groupIds];
      restoreFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (dialog && !dialog.open) {
        dialog.showModal();
        queueMicrotask(() => cancelButton?.focus());
      }
      void loadPreview(snapshotIds);
    } else if (!open && wasOpen) {
      wasOpen = false;
      requestController?.abort();
      requestGeneration++;
      showConfirm = false;
      executing = false;
      expired = false;
      if (dialog?.open) dialog.close();
      restoreFocusTarget();
    }
  });

  $effect(() => {
    if (!open || !preview) {
      expired = false;
      return;
    }
    const remaining = getDeletionPreviewRemainingMs(preview.expiresAt);
    if (remaining === null) return;
    if (remaining <= 0) {
      expired = true;
      reviewed = false;
      showConfirm = false;
      return;
    }
    expired = false;
    if (remaining > MAX_EXPIRY_TIMER_MS) return;
    const timer = setTimeout(() => {
      expired = true;
      reviewed = false;
      showConfirm = false;
    }, remaining);
    return () => clearTimeout(timer);
  });

  function cancel() {
    if (executing) return;
    oncancel();
  }

  $effect(() => {
    if (open && executing && dialog && !dialog.contains(document.activeElement)) {
      dialog.focus();
    }
  });

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (dialog) trapFocusInContainer(event, dialog);
  }

  function handleNativeClose() {
    if (!wasOpen) return;
    if (executing && open && dialog && !dialog.open) {
      dialog.showModal();
      return;
    }
    wasOpen = false;
    requestController?.abort();
    requestGeneration++;
    showConfirm = false;
    expired = false;
    restoreFocusTarget();
    oncancel();
  }

  async function execute() {
    if (readOnly || executing || !preview || expired) return;
    if (isDeletionPreviewExpired(preview.expiresAt)) {
      expired = true;
      reviewed = false;
      showConfirm = false;
      return;
    }
    executing = true;
    showConfirm = false;
    error = null;
    warning = null;
    try {
      const response = await fetch('/api/v1/batch/delete-non-primary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planToken: preview.planToken, confirm: true }),
      });
      const body = await response.json();
      if (!response.ok) {
        if (isRetryableJobConflict(response.status, body?.error)) {
          warning = formatRetryableJobConflictMessage(body?.error?.message);
          return;
        }
        invalidatePlan(formatPlanConflictMessage(response.status, body?.error?.message));
        return;
      }
      onsubmitted(body.data?.jobId);
    } catch {
      invalidatePlan('Unable to start the reviewed deletion. Review the selection again.');
    } finally {
      executing = false;
    }
  }
</script>

<dialog
  bind:this={dialog}
  tabindex="-1"
  aria-labelledby="bulk-preview-title"
  onkeydown={handleKeydown}
  oncancel={(event) => {
    event.preventDefault();
    cancel();
  }}
  onclose={handleNativeClose}
  onclick={(event) => {
    if (event.target === dialog) {
      event.stopPropagation();
    }
  }}
  class="border-border-hover bg-surface-raised rounded-overlay backdrop:bg-inverse/55 m-auto max-h-[90vh] w-[min(42rem,calc(100%-2rem))] overflow-y-auto border p-0 shadow-lg"
>
  <div class="p-5 sm:p-6">
    <h2 id="bulk-preview-title" class="text-ink text-lg font-semibold">
      Review documents to delete
    </h2>
    <p class="text-muted mt-2 text-sm">
      This list comes from the server-side reviewed plan. Documents are moved to the Paperless-NGX
      recycle bin, where they can be restored.
    </p>

    <Checkbox
      class="mt-4"
      checked={mergeMetadata}
      disabled={loading || executing}
      label="Copy missing tags and metadata to the kept document"
      onchange={(checked) => {
        mergeMetadata = checked;
        void loadPreview(snapshotIds);
      }}
    />

    {#if warning && !expired}
      <p role="alert" class="border-warn bg-warn-light text-warn mt-5 border px-3 py-2 text-sm">
        {warning}
      </p>
    {/if}

    {#if loading && !preview}
      <p class="text-muted mt-5 text-sm">Preparing exact deletion preview…</p>
    {:else if error}
      <div
        role="alert"
        class="border-ember bg-ember-light text-ember mt-5 border px-3 py-2 text-sm"
      >
        {error}
      </div>
      {#if !preview}
        <Button
          variant="outline"
          class="mt-3"
          onclick={() => loadPreview(snapshotIds)}
          disabled={loading || executing}
        >
          Review selection again
        </Button>
      {/if}
    {:else if preview}
      <div class="mt-5 space-y-3">
        <DeletionPlanList
          {preview}
          {expired}
          disabled={loading || executing}
          onrefresh={() => loadPreview(snapshotIds)}
        />
        {#if !expired}
          <Checkbox
            bind:checked={reviewed}
            disabled={loading || executing}
            label="I reviewed this exact deletion list"
          />
        {/if}
      </div>
    {/if}

    {#if executing}
      <p role="status" class="text-muted mt-3 text-sm">Starting deletion…</p>
    {/if}

    <div class="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
      <!-- Stays a native button: the dialog focuses this element by reference on open
           (cancelButton.focus()), and Button exposes no element ref. -->
      <button
        bind:this={cancelButton}
        type="button"
        onclick={cancel}
        disabled={executing}
        class="border-border-hover text-ink-light hover:bg-canvas-deep h-7 rounded-sm border px-2.5 px-4 text-sm font-medium"
      >
        Cancel
      </button>
      {#if preview}
        <Button
          variant="destructive"
          disabled={readOnly || !reviewed || expired || loading || executing}
          title={readOnly ? 'Paperless is read-only' : undefined}
          onclick={() => (showConfirm = true)}
        >
          Delete {preview.documentCount} document{preview.documentCount === 1 ? '' : 's'}
        </Button>
      {/if}
    </div>
  </div>
</dialog>

<ConfirmDialog
  open={showConfirm}
  title="Confirm deletion of reviewed documents"
  message="Move only the documents in the reviewed list to the Paperless-NGX recycle bin?"
  confirmLabel="Move documents to recycle bin"
  variant="ember"
  confirmDisabled={readOnly}
  onconfirm={execute}
  oncancel={() => (showConfirm = false)}
  fallbackFocus={dialog}
/>
