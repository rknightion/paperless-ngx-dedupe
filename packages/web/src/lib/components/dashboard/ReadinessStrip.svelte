<script lang="ts">
  import { type AutomationSettings, type Readiness } from '@paperless-dedupe/core';

  interface Props {
    readiness: Readiness;
    automation?: AutomationSettings;
  }

  let { readiness, automation }: Props = $props();

  const paperlessChecking = $derived(readiness.paperless.status === 'checking');
  const paperlessConnected = $derived(readiness.paperless.status === 'connected');
  const localReady = $derived(readiness.lastSyncAt !== null);
  const analysisReady = $derived(localReady && !readiness.analysisStale);

  function formatDate(value: string | null): string {
    return value ? new Date(value).toLocaleString() : 'Never';
  }
</script>

<section class="border-border bg-surface overflow-hidden rounded-lg border" aria-label="Readiness">
  <div class="border-border flex flex-wrap items-baseline justify-between gap-2 border-b px-4 py-3">
    <div>
      <h2 class="text-ink text-lg font-semibold">Readiness</h2>
      <p class="text-muted mt-1 text-sm">The checks that matter before you work through results.</p>
    </div>
    {#if paperlessChecking}
      <span
        class="status-word bg-canvas-deep text-muted rounded-sm px-2 py-1"
        data-testid="paperless-readiness-badge"
      >
        … Checking Paperless
      </span>
    {:else if paperlessConnected}
      <span
        class="status-word bg-success-light text-success rounded-sm px-2 py-1"
        data-testid="paperless-readiness-badge"
      >
        ■ Paperless connected{readiness.paperless.apiVersion
          ? ` · API ${readiness.paperless.apiVersion}`
          : ''}
      </span>
    {:else}
      <span
        class="status-word bg-warn-light text-warn rounded-sm px-2 py-1"
        data-testid="paperless-readiness-badge"
      >
        ◆ Paperless unavailable{readiness.paperless.category
          ? ` · ${readiness.paperless.category}`
          : ''}
      </span>
    {/if}
  </div>

  <ul class="bg-border grid gap-px sm:grid-cols-3">
    <li class="bg-surface min-w-0 px-4 py-3">
      <span
        class="status-word inline-block rounded-sm px-2 py-0.5 {paperlessChecking
          ? 'bg-canvas-deep text-muted'
          : paperlessConnected
            ? 'bg-success-light text-success'
            : 'bg-warn-light text-warn'}"
      >
        {paperlessChecking ? '… CHECKING' : paperlessConnected ? '■ OK' : '◆ WARN'}
      </span>
      <p class="text-ink mt-1 text-base font-medium">Paperless</p>
      {#if paperlessChecking}
        <p class="text-muted mt-0.5 text-sm">Checking Paperless-NGX connection…</p>
      {:else if paperlessConnected}
        <p class="text-muted mt-0.5 text-sm">Connected and ready to sync</p>
      {:else}
        <p class="text-muted mt-0.5 text-sm">
          {readiness.paperless.message ?? 'Connection check is unavailable'}
          <a href="/settings" class="text-accent hover:text-accent-hover ml-1 underline">
            Check Settings
          </a>
        </p>
      {/if}
    </li>
    <li class="bg-surface min-w-0 px-4 py-3">
      <span
        class="status-word inline-block rounded-sm px-2 py-0.5 {localReady
          ? 'bg-success-light text-success'
          : 'bg-warn-light text-warn'}"
      >
        {localReady ? '■ OK' : '◆ WARN'}
      </span>
      <p class="text-ink mt-1 text-base font-medium">Library sync</p>
      <p class="text-muted mt-0.5 text-sm">Last sync: {formatDate(readiness.lastSyncAt)}</p>
    </li>
    <li class="bg-surface min-w-0 px-4 py-3">
      <span
        class="status-word inline-block rounded-sm px-2 py-0.5 {analysisReady
          ? 'bg-success-light text-success'
          : 'bg-warn-light text-warn'}"
      >
        {analysisReady ? '■ OK' : '◆ WARN'}
      </span>
      <p class="text-ink mt-1 text-base font-medium">Duplicate analysis</p>
      <p class="text-muted mt-0.5 text-sm">
        {analysisReady
          ? `Current from ${formatDate(readiness.lastAnalysisAt)}`
          : 'Needs attention before reviewing results'}
      </p>
    </li>
  </ul>
</section>

{#if automation}
  <section
    class="border-border bg-surface overflow-hidden rounded-lg border"
    aria-label="Automation next runs"
  >
    <h2 class="text-ink border-border border-b px-4 py-3 text-lg font-semibold">
      Automation next runs
    </h2>
    <ul class="bg-border grid gap-px sm:grid-cols-3">
      {#each Object.values(automation.schedules) as schedule (schedule.task)}
        <li class="bg-surface px-4 py-3">
          <p class="text-ink text-base font-medium">
            {schedule.task === 'ai_processing'
              ? 'AI suggestions'
              : schedule.task === 'analysis'
                ? 'Analysis'
                : 'Sync'}
          </p>
          <p class="text-muted mt-1 font-mono text-xs tabular-nums">
            {schedule.enabled && schedule.nextRunAt
              ? new Date(schedule.nextRunAt).toLocaleString()
              : 'Not scheduled'}
          </p>
        </li>
      {/each}
    </ul>
  </section>
{/if}
