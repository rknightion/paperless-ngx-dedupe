<script lang="ts">
  import { page } from '$app/state';
  import { Button, ConfirmDialog } from '$lib/components';
  import {
    extractTrashErrorMessage,
    resolveRecycleBinViewState,
    type EmptyTrashResult,
  } from './recycle-bin-state';
  import UndoDeletion, { type UndoDeletionRun } from './UndoDeletion.svelte';

  const readOnly = $derived(page.data.readOnly === true);

  interface Props {
    onclose?: () => void;
    deletionRun?: UndoDeletionRun | null;
  }

  let { onclose, deletionRun }: Props = $props();

  let trashCount = $state<number | null>(null);
  let isLoading = $state(true);
  let isEmptying = $state(false);
  let showEmptyConfirm = $state(false);
  let emptyResult = $state<EmptyTrashResult | null>(null);
  let closeButtonRef = $state<HTMLButtonElement | null>(null);
  const viewState = $derived(
    resolveRecycleBinViewState({
      isLoading,
      trashCount,
      emptyResult,
    }),
  );

  async function fetchTrashCount() {
    isLoading = true;
    emptyResult = null;
    try {
      const res = await fetch('/api/v1/paperless/trash');
      if (res.ok) {
        const json = await res.json();
        trashCount = json.data?.count ?? 0;
      } else {
        trashCount = null;
      }
    } catch {
      trashCount = null;
    }
    isLoading = false;
  }

  async function emptyTrash() {
    if (readOnly) return;
    showEmptyConfirm = false;
    isEmptying = true;
    emptyResult = null;
    try {
      const res = await fetch('/api/v1/paperless/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'empty' }),
      });
      if (res.ok) {
        emptyResult = { success: true };
        trashCount = 0;
      } else {
        const body = await res.json().catch(() => null);
        emptyResult = {
          success: false,
          error: extractTrashErrorMessage(body, 'Failed to empty recycle bin'),
        };
      }
    } catch {
      emptyResult = { success: false, error: 'Request failed' };
    }
    isEmptying = false;
  }

  $effect(() => {
    fetchTrashCount();
  });

  $effect(() => {
    if (
      emptyResult?.success &&
      (!document.activeElement || document.activeElement === document.body)
    ) {
      closeButtonRef?.focus();
    }
  });
</script>

<div class="border-soft mt-4 border px-4 py-4">
  <h3 class="text-ink text-lg font-semibold">Paperless-NGX Recycle Bin</h3>
  <p class="text-muted mt-1 text-sm">
    Deleted documents are in the Paperless-NGX recycle bin. You can restore them from Paperless-NGX
    until the bin is emptied.
  </p>

  {#if deletionRun && !emptyResult?.success}
    <div class="mt-3">
      <UndoDeletion run={deletionRun} onrestored={() => void fetchTrashCount()} />
    </div>
  {/if}

  {#if viewState === 'loading'}
    <p role="status" class="text-muted mt-3 text-sm">Loading recycle bin status...</p>
  {:else if viewState === 'emptied'}
    <div
      role="status"
      class="border-success bg-success-light text-success mt-3 border px-3 py-2 text-sm"
    >
      Recycle bin emptied successfully.
    </div>
  {:else if viewState === 'populated'}
    <p class="text-ink mt-3 text-sm">
      <span class="font-mono font-semibold tabular-nums">{trashCount}</span>
      document{trashCount === 1 ? '' : 's'} currently in the recycle bin.
    </p>
    <p class="text-muted mt-1 text-sm">
      Emptying the bin is permanent and removes every document in it, not only the ones deleted
      here.
    </p>

    <Button
      variant="destructive"
      class="mt-3"
      onclick={() => (showEmptyConfirm = true)}
      disabled={readOnly || isEmptying}
      title={readOnly ? 'Paperless is read-only' : undefined}
    >
      {isEmptying ? 'Emptying...' : 'Empty Recycle Bin'}
    </Button>

    {#if emptyResult && !emptyResult.success}
      <div
        role="alert"
        class="border-ember bg-ember-light text-ember mt-2 border px-3 py-2 text-sm"
      >
        {emptyResult.error}
      </div>
    {/if}
  {:else if viewState === 'empty'}
    <p role="status" class="text-muted mt-3 text-sm">The recycle bin is empty.</p>
  {:else}
    <p role="alert" class="text-muted mt-3 text-sm">Unable to check recycle bin status.</p>
  {/if}

  {#if onclose}
    <div class="mt-4 flex justify-end">
      <Button bind:ref={closeButtonRef} variant="secondary" onclick={onclose}>Close</Button>
    </div>
  {/if}
</div>

<ConfirmDialog
  open={showEmptyConfirm}
  title="Empty Recycle Bin"
  message="This permanently deletes all {trashCount} documents in the Paperless-NGX recycle bin, including any that were not deleted by this app. After this, the delete can no longer be undone."
  confirmLabel="Empty Recycle Bin"
  variant="ember"
  confirmDisabled={readOnly}
  onconfirm={emptyTrash}
  oncancel={() => (showEmptyConfirm = false)}
/>
