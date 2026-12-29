<script lang="ts">
  import { onDestroy } from 'svelte';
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
    onbusychange?: (busy: boolean) => void;
    onrestored?: () => void;
    deletionRun?: UndoDeletionRun | null;
  }

  let { onclose, onbusychange, onrestored, deletionRun }: Props = $props();

  let trashCount = $state<number | null>(null);
  let isLoading = $state(true);
  let isEmptying = $state(false);
  let isRestoring = $state(false);
  let isRefreshingCount = $state(false);
  let showEmptyConfirm = $state(false);
  let emptyResult = $state<EmptyTrashResult | null>(null);
  let closeButtonRef = $state<HTMLButtonElement | null>(null);
  const isBusy = $derived(isEmptying || isRestoring || isRefreshingCount);
  const viewState = $derived(
    resolveRecycleBinViewState({
      isLoading,
      trashCount,
      emptyResult,
    }),
  );

  $effect(() => {
    onbusychange?.(isBusy);
  });

  onDestroy(() => {
    onbusychange?.(false);
  });

  async function refreshTrashCount(): Promise<boolean> {
    try {
      const res = await fetch('/api/v1/paperless/trash');
      if (res.ok) {
        const json = await res.json();
        trashCount = json.data?.count ?? 0;
        return true;
      }
      trashCount = null;
      return false;
    } catch {
      trashCount = null;
      return false;
    }
  }

  async function fetchTrashCount() {
    isLoading = true;
    emptyResult = null;
    await refreshTrashCount();
    isLoading = false;
  }

  async function openEmptyConfirm() {
    if (readOnly || isBusy) return;
    isRefreshingCount = true;
    emptyResult = null;
    const ok = await refreshTrashCount();
    isRefreshingCount = false;
    if (!ok) {
      emptyResult = { success: false, error: 'Unable to verify recycle bin count.' };
      return;
    }
    if (trashCount !== null && trashCount > 0) {
      showEmptyConfirm = true;
    }
  }

  async function emptyTrash() {
    if (readOnly || isBusy || trashCount === null) return;
    const expectedCount = trashCount;
    showEmptyConfirm = false;
    isEmptying = true;
    emptyResult = null;
    try {
      const res = await fetch('/api/v1/paperless/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'empty', expectedCount }),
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
        if (res.status === 409) {
          await refreshTrashCount();
        }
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
      <UndoDeletion
        run={deletionRun}
        disabled={isEmptying || isRefreshingCount}
        onbusychange={(busy) => (isRestoring = busy)}
        onrestored={() => {
          onrestored?.();
          return fetchTrashCount();
        }}
      />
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
      onclick={() => void openEmptyConfirm()}
      disabled={readOnly || isEmptying || isRestoring}
      title={readOnly ? 'Paperless is read-only' : undefined}
    >
      {isEmptying ? 'Emptying...' : 'Empty Recycle Bin'}
    </Button>
  {:else if viewState === 'empty'}
    <p role="status" class="text-muted mt-3 text-sm">The recycle bin is empty.</p>
  {:else}
    <p role="alert" class="text-muted mt-3 text-sm">Unable to check recycle bin status.</p>
  {/if}

  {#if emptyResult && !emptyResult.success}
    <div role="alert" class="border-ember bg-ember-light text-ember mt-2 border px-3 py-2 text-sm">
      {emptyResult.error}
    </div>
  {/if}

  {#if onclose}
    <div class="mt-4 flex justify-end">
      <Button
        bind:ref={closeButtonRef}
        variant="secondary"
        disabled={isBusy}
        onclick={() => {
          if (!isBusy) onclose();
        }}
      >
        Close
      </Button>
    </div>
  {/if}
</div>

<ConfirmDialog
  open={showEmptyConfirm}
  title="Empty Recycle Bin"
  message="This permanently deletes all {trashCount} documents in the Paperless-NGX recycle bin, including any that were not deleted by this app. After this, the delete can no longer be undone."
  confirmLabel="Empty Recycle Bin"
  variant="ember"
  requireTyped={trashCount !== null ? String(trashCount) : undefined}
  confirmDisabled={readOnly || isBusy}
  onconfirm={emptyTrash}
  oncancel={() => (showEmptyConfirm = false)}
/>
