<script lang="ts">
  import { untrack } from 'svelte';
  import MagnifyingGlassIcon from 'phosphor-svelte/lib/MagnifyingGlassIcon';
  import ShuffleIcon from 'phosphor-svelte/lib/ShuffleIcon';

  interface Props {
    search: string | undefined;
    sort: string | undefined;
    correspondent: string | undefined;
    documentType: string | undefined;
    tag: string | undefined;
    seed: number | undefined;
    correspondents: string[];
    documentTypes: string[];
    onapply: (filters: Record<string, string | undefined>) => void;
  }

  let {
    search,
    sort,
    correspondent,
    documentType,
    tag,
    seed,
    correspondents,
    documentTypes,
    onapply,
  }: Props = $props();

  const initial = untrack(() => ({
    search: search ?? '',
    sort: sort ?? '',
    correspondent: correspondent ?? '',
    documentType: documentType ?? '',
    tag: tag ?? '',
    seed: seed ?? 0,
  }));

  let localSearch = $state(initial.search);
  let localSort = $state(initial.sort);
  let localCorrespondent = $state(initial.correspondent);
  let localDocumentType = $state(initial.documentType);
  let localTag = $state(initial.tag);
  let localSeed = $state(initial.seed);

  const uid = $props.id();
  const searchId = `${uid}-search`;
  const sortId = `${uid}-sort`;
  const correspondentId = `${uid}-correspondent`;
  const documentTypeId = `${uid}-document-type`;
  const tagId = `${uid}-tag`;

  function generateSeed(): number {
    return Math.floor(Math.random() * 2147483646) + 1;
  }

  function emitFilters() {
    const effectiveSeed = localSort === 'random' ? localSeed || generateSeed() : undefined;
    if (localSort === 'random' && !localSeed) {
      localSeed = effectiveSeed!;
    }
    onapply({
      search: localSearch || undefined,
      sort: localSort || undefined,
      correspondent: localCorrespondent || undefined,
      documentType: localDocumentType || undefined,
      tag: localTag || undefined,
      seed: effectiveSeed ? String(effectiveSeed) : undefined,
    });
  }

  function handleSearchKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter') emitFilters();
  }

  function handleSelectChange() {
    emitFilters();
  }

  function handleReshuffle() {
    localSeed = generateSeed();
    emitFilters();
  }

  const selectClass =
    'border-border-hover bg-surface-raised text-ink placeholder:text-muted h-7 rounded-sm border px-2 text-sm';
</script>

<div class="border-border flex flex-wrap items-end gap-3 border-y py-2">
  <div class="flex flex-col gap-1">
    <label for={searchId} class="text-ink text-xs font-medium">Search documents</label>
    <div class="relative">
      <MagnifyingGlassIcon
        class="text-muted pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2"
        aria-hidden="true"
      />
      <input
        id={searchId}
        type="text"
        bind:value={localSearch}
        placeholder="Search documents..."
        onkeydown={handleSearchKeydown}
        class="border-border-hover bg-surface-raised text-ink placeholder:text-muted h-7 rounded-sm border px-2 pl-7 text-sm"
      />
    </div>
  </div>

  <div class="flex items-end gap-1.5">
    <div class="flex flex-col gap-1">
      <label for={sortId} class="text-ink text-xs font-medium">Sort documents</label>
      <select id={sortId} bind:value={localSort} onchange={handleSelectChange} class={selectClass}>
        <option value="">Newest</option>
        <option value="oldest">Oldest</option>
        <option value="title_asc">Title A→Z</option>
        <option value="title_desc">Title Z→A</option>
        <option value="random">Shuffle</option>
      </select>
    </div>

    {#if localSort === 'random'}
      <button
        type="button"
        onclick={handleReshuffle}
        class="border-border text-muted hover:text-ink hover:bg-canvas-deep flex h-7 items-center gap-1.5 rounded-sm border px-2 text-sm transition-colors"
        aria-label="Re-shuffle"
        title="Re-shuffle"
      >
        <ShuffleIcon class="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    {/if}
  </div>

  {#if correspondents.length > 0}
    <div class="flex flex-col gap-1">
      <label for={correspondentId} class="text-ink text-xs font-medium">Correspondent</label>
      <select
        id={correspondentId}
        bind:value={localCorrespondent}
        onchange={handleSelectChange}
        class={selectClass}
      >
        <option value="">All correspondents</option>
        {#each correspondents as c (c)}
          <option value={c}>{c}</option>
        {/each}
      </select>
    </div>
  {/if}

  {#if documentTypes.length > 0}
    <div class="flex flex-col gap-1">
      <label for={documentTypeId} class="text-ink text-xs font-medium">Document type</label>
      <select
        id={documentTypeId}
        bind:value={localDocumentType}
        onchange={handleSelectChange}
        class={selectClass}
      >
        <option value="">All types</option>
        {#each documentTypes as dt (dt)}
          <option value={dt}>{dt}</option>
        {/each}
      </select>
    </div>
  {/if}

  <div class="flex flex-col gap-1">
    <label for={tagId} class="text-ink text-xs font-medium">Filter by tag</label>
    <input
      id={tagId}
      type="text"
      bind:value={localTag}
      placeholder="Filter by tag..."
      onkeydown={handleSearchKeydown}
      class="border-border-hover bg-surface-raised text-ink placeholder:text-muted h-7 w-36 rounded-sm border px-2 text-sm"
    />
  </div>
</div>
