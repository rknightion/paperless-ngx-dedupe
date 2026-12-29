<script module lang="ts">
  export { deletionRunFromCompletion, type UndoDeletionRun } from '$lib/job-workflows';
</script>

<script lang="ts">
  import { onDestroy } from 'svelte';
  import { page } from '$app/state';
  import { invalidateAll } from '$app/navigation';
  import { Button, ConfirmDialog } from '$lib/components';
  import {
    resolveRestoreOutcome,
    restoreDisconnectedOutcome,
    type FeedbackTone,
    type UndoDeletionRun,
  } from '$lib/job-workflows';
  import { connectJobSSE } from '$lib/sse';

  let {
    run,
    disabled = false,
    onrestored,
    onbusychange,
  }: {
    run: UndoDeletionRun;
    disabled?: boolean;
    onrestored?: () => void | Promise<void>;
    onbusychange?: (busy: boolean) => void;
  } = $props();
  const readOnly = $derived(page.data.readOnly === true);
  let confirming = $state(false);
  let busy = $state(false);
  let feedback = $state<{ tone: FeedbackTone; message: string } | null>(null);
  let stream: ReturnType<typeof connectJobSSE> | undefined;

  $effect(() => {
    onbusychange?.(busy);
  });

  onDestroy(() => {
    stream?.close();
    onbusychange?.(false);
  });

  async function restore() {
    if (readOnly || busy || disabled) return;
    confirming = false;
    busy = true;
    feedback = null;
    try {
      const response = await fetch(
        `/api/v1/batch/deletions/${encodeURIComponent(run.planId)}/restore`,
        { method: 'POST' },
      );
      if (!response.ok) {
        feedback = {
          tone: 'error',
          message:
            response.status === 409
              ? 'A document operation is already running. Try again after it finishes.'
              : 'Unable to start restore. Try again.',
        };
        busy = false;
        return;
      }
      const body = await response.json();
      stream?.close();
      stream = connectJobSSE(body.data.jobId, {
        onComplete: async (event) => {
          stream = undefined;
          const outcome = resolveRestoreOutcome(event);
          feedback = { tone: outcome.tone, message: outcome.message };
          try {
            if (outcome.ok) {
              await invalidateAll();
              await onrestored?.();
            }
          } finally {
            busy = false;
          }
        },
        onDisconnect: () => {
          stream = undefined;
          busy = false;
          const outcome = restoreDisconnectedOutcome();
          feedback = { tone: outcome.tone, message: outcome.message };
        },
      });
    } catch {
      busy = false;
      feedback = { tone: 'error', message: 'Unable to start restore. Try again.' };
    }
  }
</script>

<div class="space-y-2">
  <Button
    variant="secondary"
    size="sm"
    disabled={readOnly || busy || disabled}
    title={readOnly ? 'Paperless is read-only' : undefined}
    onclick={() => {
      if (!readOnly && !busy && !disabled) confirming = true;
    }}
  >
    {busy ? 'Restoring...' : 'Undo'}
  </Button>
  {#if feedback}<p
      role={feedback.tone === 'error' ? 'alert' : 'status'}
      class={feedback.tone === 'success'
        ? 'text-success text-sm'
        : feedback.tone === 'warning'
          ? 'text-warn text-sm'
          : 'text-ember text-sm'}
    >
      {feedback.message}
    </p>{/if}
</div>
<ConfirmDialog
  open={confirming}
  title="Restore deletion run"
  message="Restore up to {run.documentsDeleted} document{run.documentsDeleted === 1
    ? ''
    : 's'} from this entire deletion run ({run.groupCount} {run.groupCount === 1
    ? 'group'
    : 'groups'})? Archived groups stay deleted. Documents no longer in the recycle bin cannot be restored."
  confirmLabel="Restore documents"
  variant="accent"
  confirmDisabled={readOnly || busy || disabled}
  onconfirm={() => void restore()}
  oncancel={() => (confirming = false)}
/>
