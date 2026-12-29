<script lang="ts">
  import { activity } from '$lib/activity/ActivityStore.svelte';
  import { type ActivityJob } from '$lib/activity/types';
  import { Button, ConfirmDialog } from '$lib/components';
  import { runJobControlRequest, type JobControlAction } from '$lib/job-workflows';
  import PauseIcon from 'phosphor-svelte/lib/PauseIcon';
  import PlayIcon from 'phosphor-svelte/lib/PlayIcon';
  import XIcon from 'phosphor-svelte/lib/XIcon';
  import { SvelteMap } from 'svelte/reactivity';
  import JobMeter from './JobMeter.svelte';
  import { jobProgressPercent, jobStatusWord } from './job-status';

  let { jobs }: { jobs: ActivityJob[] } = $props();

  const jobListId = $props.id();
  let collapsed = $state(false);
  let pendingControl: { id: string; action: JobControlAction } | null = $state(null);
  let cancelTarget: ActivityJob | null = $state(null);
  const controlErrors = new SvelteMap<string, string>();

  function jobName(type: string): string {
    return type.replaceAll('_', ' ');
  }

  function isActiveStatus(status: ActivityJob['status']): boolean {
    return status === 'pending' || status === 'running' || status === 'paused';
  }

  async function executeControl(job: ActivityJob, action: 'pause' | 'resume' | 'cancel') {
    pendingControl = { id: job.id, action };
    controlErrors.delete(job.id);
    try {
      const result = await runJobControlRequest(job.id, action);
      if (!result.ok) {
        controlErrors.set(job.id, result.message);
      }
      await activity.refresh(job.id);
    } finally {
      pendingControl = null;
    }
  }

  async function confirmCancelJob() {
    const target = cancelTarget;
    cancelTarget = null;
    if (!target) return;
    await executeControl(target, 'cancel');
  }
</script>

{#if jobs.length > 0}
  <section
    class="border-border-hover bg-surface-raised rounded-overlay fixed right-3 bottom-3 z-50 border shadow-lg md:right-6 md:bottom-6 {collapsed
      ? 'w-auto'
      : 'w-[min(24rem,calc(100vw-1.5rem))]'}"
    aria-label="Activity"
  >
    <div
      class={[
        'border-border flex items-center justify-between gap-2 px-4 py-3',
        { 'border-b': !collapsed },
      ]}
    >
      <h2 class="text-ink text-lg font-semibold">Activity</h2>
      {#if !collapsed}
        <span class="text-muted font-mono text-xs">{jobs.length} active or recent</span>
      {/if}
      <Button
        variant="outline"
        size="sm"
        ariaLabel={collapsed ? 'Expand Activity' : 'Collapse Activity'}
        ariaExpanded={!collapsed}
        ariaControls={jobListId}
        onclick={() => (collapsed = !collapsed)}
      >
        {collapsed ? 'Expand' : 'Collapse'}
      </Button>
    </div>
    <ul
      id={jobListId}
      hidden={collapsed}
      class="divide-border max-h-[min(24rem,calc(100dvh-6rem))] divide-y overflow-y-auto"
    >
      {#each jobs as job (job.id)}
        {const word = $derived(jobStatusWord(job))}
        {const percent = $derived(jobProgressPercent(job.progress))}
        {const busy = $derived(pendingControl?.id === job.id)}
        {const controlError = $derived(controlErrors.get(job.id))}
        <li class="px-4 py-3" data-testid={`activity-job-${job.id}`} data-job-state={job.status}>
          <div class="flex items-baseline justify-between gap-3">
            <div class="flex min-w-0 flex-wrap items-baseline gap-x-3">
              <span class="status-word {word.tone} uppercase">{word.shape} {word.label}</span>
              <span class="text-ink text-base font-medium capitalize">{jobName(job.type)}</span>
            </div>
            <div class="flex shrink-0 items-baseline gap-3">
              <span
                class="font-mono text-sm tabular-nums {percent > 0 ? 'text-ink' : 'text-muted'}"
              >
                {percent}%
              </span>
              <button
                class="text-muted hover:text-ink text-xs underline"
                type="button"
                onclick={() => {
                  controlErrors.delete(job.id);
                  activity.dismiss(job.id);
                }}
                aria-label={`Dismiss ${jobName(job.type)} activity`}
              >
                Dismiss
              </button>
            </div>
          </div>
          <div class="mt-2">
            <JobMeter progress={job.progress} status={job.status} />
          </div>
          {#if isActiveStatus(job.status)}
            <div class="mt-2 flex flex-wrap items-center gap-1.5">
              {#if job.status === 'running'}
                <Button
                  variant="outline"
                  size="sm"
                  icon={PauseIcon}
                  loading={busy && pendingControl?.action === 'pause'}
                  disabled={busy}
                  onclick={() => executeControl(job, 'pause')}
                  ariaLabel={`Pause ${jobName(job.type)} job`}
                >
                  Pause
                </Button>
              {/if}
              {#if job.status === 'paused'}
                <Button
                  variant="outline"
                  size="sm"
                  icon={PlayIcon}
                  loading={busy && pendingControl?.action === 'resume'}
                  disabled={busy}
                  onclick={() => executeControl(job, 'resume')}
                  ariaLabel={`Resume ${jobName(job.type)} job`}
                >
                  Resume
                </Button>
              {/if}
              <Button
                variant="destructive"
                size="sm"
                icon={XIcon}
                loading={busy && pendingControl?.action === 'cancel'}
                disabled={busy}
                onclick={() => (cancelTarget = job)}
                ariaLabel={`Cancel ${jobName(job.type)} job`}
              >
                Cancel
              </Button>
            </div>
          {/if}
          {#if controlError}
            <p role="alert" class="text-ember mt-2 text-xs">{controlError}</p>
          {/if}
          {#if job.message}
            <p class="text-muted mt-2 truncate text-sm">{job.message}</p>
          {/if}
          {#if job.connection === 'degraded'}
            <p class="text-warn mt-2 text-sm">Live updates are delayed; status checks continue.</p>
          {/if}
          {#if job.diagnostics.length > 0}
            <div
              class="border-border mt-2 border-t pt-2 text-sm"
              role="status"
              aria-label="Activity diagnostics"
            >
              <p class="status-word text-warn uppercase">◆ Activity diagnostics</p>
              <ul class="text-ink-light mt-1 list-disc pl-4">
                {#each job.diagnostics as diagnostic (diagnostic.occurredAt + diagnostic.code)}
                  <li>{diagnostic.message}</li>
                {/each}
              </ul>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  </section>
{/if}

<ConfirmDialog
  open={cancelTarget !== null}
  title="Cancel {cancelTarget ? jobName(cancelTarget.type) : 'this'} job?"
  message="The active job will be marked as cancelled and stopped at its next checkpoint."
  detail="Work already completed before cancellation is not undone."
  confirmLabel="Cancel job"
  variant="ember"
  onconfirm={confirmCancelJob}
  oncancel={() => (cancelTarget = null)}
/>
