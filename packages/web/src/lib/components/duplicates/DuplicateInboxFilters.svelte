<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import {
    buildConfidenceFilterUpdates,
    formatConfidencePercentInput,
    type ConfidenceParamKey,
  } from '$lib/duplicates/confidence-filter';
  import ArrowDownIcon from 'phosphor-svelte/lib/ArrowDownIcon';
  import ArrowUpIcon from 'phosphor-svelte/lib/ArrowUpIcon';

  interface Props {
    paginationMode: 'inbox' | 'legacy';
    queue?: string;
    busy?: boolean;
    onfilterchange?: () => void;
  }

  let { paginationMode, queue = 'pending', busy = false, onfilterchange }: Props = $props();
  let correspondent = $derived(page.url.searchParams.get('correspondent') ?? '');
  let sortOrder = $derived(page.url.searchParams.get('sortOrder') ?? 'desc');

  function navigate(updates: Record<string, string>, mode: 'inbox' | 'legacy') {
    if (busy) return;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const params = new URLSearchParams(page.url.searchParams.toString());
    for (const [key, value] of Object.entries(updates)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }

    if (mode === 'inbox') {
      params.set('queue', params.get('queue') ?? queue);
      for (const key of ['status', 'includeDeleted', 'sortBy', 'sortOrder']) params.delete(key);
    } else {
      params.delete('queue');
      params.delete('correspondent');
      params.set('status', params.get('status') ?? 'all');
    }
    params.delete('cursor');
    params.delete('offset');
    onfilterchange?.();
    const query = params.toString();
    void goto(query ? `${page.url.pathname}?${query}` : page.url.pathname);
  }

  function confidenceValue(key: ConfidenceParamKey): string {
    return formatConfidencePercentInput(page.url.searchParams.get(key));
  }

  function handleConfidenceChange(keyName: ConfidenceParamKey, event: Event) {
    const input = event.target as HTMLInputElement;
    const { updates, displayValue } = buildConfidenceFilterUpdates(
      keyName,
      input.value,
      page.url.searchParams,
    );
    input.value = displayValue;
    navigate(updates, paginationMode);
  }

  function modeSwitchHref(mode: 'inbox' | 'legacy'): string {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const params = new URLSearchParams(page.url.searchParams.toString());
    params.delete('cursor');
    params.delete('offset');
    if (mode === 'legacy') {
      params.delete('queue');
      params.delete('correspondent');
      params.set('status', 'pending');
    } else {
      params.delete('status');
      params.delete('includeDeleted');
      params.delete('sortBy');
      params.delete('sortOrder');
      params.set('queue', 'pending');
    }
    return `?${params.toString()}`;
  }
</script>

<section class="panel space-y-3" aria-label="Duplicate inbox filters">
  {#if paginationMode === 'inbox'}
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="text-ink text-lg font-semibold">Review inbox</h2>
        <p class="text-muted text-sm">
          Queue and correspondent filters apply to the review dataset.
        </p>
      </div>
      {@render ModeSwitch('legacy', 'Use legacy list')}
    </div>
    <fieldset disabled={busy} class="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <div>
        <label for="review-queue" class="text-ink block text-sm font-medium">Review queue</label>
        <select
          id="review-queue"
          value={queue}
          oninput={(event) =>
            navigate({ queue: (event.target as HTMLSelectElement).value }, 'inbox')}
          class="border-border-hover bg-surface-raised text-ink mt-1 h-7 w-full rounded-sm border px-2 text-sm"
        >
          <option value="pending">Pending</option>
          <option value="high-confidence">High confidence</option>
          <option value="ambiguous">Ambiguous</option>
          <option value="ignored">Ignored</option>
          <option value="deleted">Deleted</option>
        </select>
      </div>
      <form
        onsubmit={(event) => {
          event.preventDefault();
          navigate({ correspondent: correspondent.trim() }, 'inbox');
        }}
      >
        <label for="correspondent-filter" class="text-ink block text-sm font-medium">
          Correspondent
        </label>
        <input
          id="correspondent-filter"
          bind:value={correspondent}
          placeholder="Any correspondent"
          class="border-border-hover bg-surface-raised text-ink mt-1 h-7 w-full rounded-sm border px-2 text-sm"
        />
      </form>
      {@render ConfidenceInput('min-confidence', 'Min confidence', 'minConfidence')}
      {@render ConfidenceInput('max-confidence', 'Max confidence', 'maxConfidence')}
    </fieldset>
  {:else}
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="text-ink text-lg font-semibold">Legacy list</h2>
        <p class="text-muted text-sm">
          Status and sort controls apply to the complete legacy list.
        </p>
      </div>
      {@render ModeSwitch('inbox', 'Use review inbox')}
    </div>
    <fieldset disabled={busy} class="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
      <div>
        <label for="status-filter" class="text-ink block text-sm font-medium">Status</label>
        <select
          id="status-filter"
          value={page.url.searchParams.get('status') ?? 'all'}
          onchange={(event) => {
            const value = (event.target as HTMLSelectElement).value;
            navigate({ status: value }, 'legacy');
          }}
          class="border-border-hover bg-surface-raised text-ink mt-1 h-7 w-full rounded-sm border px-2 text-sm"
        >
          <option value="all">All</option>
          <option value="pending">Pending</option>
          <option value="false_positive">False Positive</option>
          <option value="ignored">Ignored</option>
        </select>
      </div>
      {@render ConfidenceInput('min-confidence', 'Min confidence', 'minConfidence')}
      {@render ConfidenceInput('max-confidence', 'Max confidence', 'maxConfidence')}
      <div>
        <label for="sort-by" class="text-ink block text-sm font-medium">Sort by</label>
        <div class="mt-1 flex gap-1">
          <select
            id="sort-by"
            value={page.url.searchParams.get('sortBy') ?? 'confidence'}
            onchange={(event) =>
              navigate({ sortBy: (event.target as HTMLSelectElement).value }, 'legacy')}
            class="border-border-hover bg-surface-raised text-ink h-7 min-w-0 flex-1 rounded-sm border px-2 text-sm"
          >
            <option value="confidence">Confidence</option>
            <option value="created_at">Created</option>
            <option value="member_count">Members</option>
            <option value="status">Status</option>
            <option value="updated_at">Updated</option>
          </select>
          <button
            type="button"
            onclick={() => navigate({ sortOrder: sortOrder === 'desc' ? 'asc' : 'desc' }, 'legacy')}
            aria-label="Sort order: {sortOrder === 'desc' ? 'descending' : 'ascending'}"
            class="border-border text-ink-light hover:bg-canvas-deep inline-flex h-7 items-center rounded-sm border px-2"
          >
            {#if sortOrder === 'desc'}
              <ArrowDownIcon class="h-4 w-4" aria-hidden="true" />
            {:else}
              <ArrowUpIcon class="h-4 w-4" aria-hidden="true" />
            {/if}
          </button>
        </div>
      </div>
      <label class="text-ink flex h-7 items-center gap-2 self-end text-sm">
        <input
          type="checkbox"
          checked={page.url.searchParams.get('includeDeleted') === 'true'}
          onchange={(event) =>
            navigate(
              { includeDeleted: (event.target as HTMLInputElement).checked ? 'true' : '' },
              'legacy',
            )}
        />
        Show deleted
      </label>
    </fieldset>
  {/if}
</section>

{#snippet ModeSwitch(mode: 'inbox' | 'legacy', label: string)}
  {#if busy}
    <button
      type="button"
      disabled
      class="border-border text-disabled inline-flex h-7 cursor-not-allowed items-center rounded-sm border px-2.5 text-sm font-medium"
    >
      {label}
    </button>
  {:else}
    <a
      href={modeSwitchHref(mode)}
      onclick={() => onfilterchange?.()}
      class="border-border-hover text-ink-light hover:bg-canvas-deep inline-flex h-7 items-center rounded-sm border px-2.5 text-sm font-medium"
    >
      {label}
    </a>
  {/if}
{/snippet}

{#snippet ConfidenceInput(id: string, label: string, keyName: ConfidenceParamKey)}
  <div>
    <label for={id} class="text-ink block text-sm font-medium">{label}</label>
    <input
      {id}
      type="number"
      min="0"
      max="100"
      placeholder={keyName === 'minConfidence' ? '0' : '100'}
      value={confidenceValue(keyName)}
      onchange={(event) => handleConfidenceChange(keyName, event)}
      class="border-border-hover bg-surface-raised text-ink mt-1 h-7 w-full rounded-sm border px-2 text-sm"
    />
  </div>
{/snippet}
