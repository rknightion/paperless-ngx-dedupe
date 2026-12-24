<script lang="ts">
  import { Button } from '$lib/components';
  import {
    DELETION_PREVIEW_PAGE_SIZE,
    formatPreviewDate,
    type DuplicateDeletionPreview,
  } from '$lib/duplicate-deletion-preview';
  import MetadataMergePreview from './MetadataMergePreview.svelte';

  interface Props {
    preview: DuplicateDeletionPreview;
    expired?: boolean;
    disabled?: boolean;
    pageSize?: number;
    onrefresh?: () => void;
  }

  let {
    preview,
    expired = false,
    disabled = false,
    pageSize = DELETION_PREVIEW_PAGE_SIZE,
    onrefresh,
  }: Props = $props();

  let currentPage = $state(0);

  $effect(() => {
    void preview.planToken;
    currentPage = 0;
  });

  const totalGroups = $derived(preview.groups.length);
  const totalPages = $derived(Math.max(1, Math.ceil(totalGroups / pageSize)));
  const safePage = $derived(Math.min(currentPage, totalPages - 1));
  const pageStart = $derived(safePage * pageSize);
  const pageEnd = $derived(Math.min(pageStart + pageSize, totalGroups));
  const visibleGroups = $derived(
    preview.groups.slice(pageStart, pageEnd).map((group) => {
      const primaryDoc = group.primaryDocument;
      return {
        groupId: group.groupId,
        primaryPaperlessId: group.primaryPaperlessId,
        primaryTitle: primaryDoc?.title?.trim() || null,
        primaryCorrespondent: primaryDoc?.correspondent ?? 'No correspondent',
        primaryDate: formatPreviewDate(primaryDoc?.createdDate) ?? 'No date',
        merge: group.merge,
        nonPrimaryDocuments: group.nonPrimaryDocuments.map((doc) => ({
          documentId: doc.documentId,
          paperlessId: doc.paperlessId,
          title: doc.title?.trim() || null,
          correspondent: doc.correspondent ?? 'No correspondent',
          date: formatPreviewDate(doc.createdDate) ?? 'No date',
        })),
      };
    }),
  );
</script>

<div class="space-y-3">
  <div class="text-muted flex flex-wrap items-center justify-between gap-2 text-xs">
    <span class="font-mono tabular-nums">
      {preview.groupCount.toLocaleString()} group{preview.groupCount === 1 ? '' : 's'} ·
      {preview.documentCount.toLocaleString()} document{preview.documentCount === 1 ? '' : 's'} to remove
    </span>
    {#if totalGroups > pageSize}
      <span class="font-mono tabular-nums">
        Showing {pageStart + 1}-{pageEnd} of {totalGroups.toLocaleString()} groups
      </span>
    {/if}
  </div>

  {#if visibleGroups.length > 0}
    <div class="space-y-3">
      {#each visibleGroups as group (group.groupId)}
        <section class="border-soft bg-surface border p-3">
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <h3 class="text-ink text-sm font-semibold">
              {#if group.primaryTitle}
                Primary kept: {group.primaryTitle}
              {:else}
                Primary kept: Paperless document #{group.primaryPaperlessId}
              {/if}
            </h3>
            {#if group.primaryTitle}
              <span class="text-muted font-mono text-xs tabular-nums">
                Paperless document #{group.primaryPaperlessId}
              </span>
            {/if}
          </div>
          {#if group.primaryTitle}
            <p class="text-muted mt-0.5 text-xs">
              <span>{group.primaryCorrespondent}</span>
              <span aria-hidden="true"> · </span>
              <span class="font-mono tabular-nums">{group.primaryDate}</span>
            </p>
          {/if}

          <p class="label-micro mt-2">Documents to remove</p>
          <ul class="text-muted mt-1 space-y-1.5 text-sm">
            {#each group.nonPrimaryDocuments as doc (doc.documentId)}
              <li class="border-ember/40 border-l-2 pl-2.5">
                {#if doc.title}
                  <div class="flex flex-wrap items-baseline justify-between gap-2">
                    <span class="text-ink font-medium">{doc.title}</span>
                    <span class="text-muted font-mono text-xs tabular-nums">
                      Paperless document #{doc.paperlessId}
                    </span>
                  </div>
                  <div class="text-muted text-xs">
                    <span>{doc.correspondent}</span>
                    <span aria-hidden="true"> · </span>
                    <span class="font-mono tabular-nums">{doc.date}</span>
                  </div>
                {:else}
                  <span>Paperless document #{doc.paperlessId}</span>
                {/if}
              </li>
            {/each}
          </ul>
          {#if group.merge}<MetadataMergePreview merge={group.merge} />{/if}
        </section>
      {/each}
    </div>
  {:else if preview.groupCount > 0}
    <p class="text-muted text-sm">
      Frozen plan covers {preview.groupCount.toLocaleString()} group{preview.groupCount === 1
        ? ''
        : 's'} ({preview.documentCount.toLocaleString()} document{preview.documentCount === 1
        ? ''
        : 's'} to remove).
    </p>
  {/if}

  {#if totalGroups > pageSize}
    <nav
      aria-label="Deletion preview pages"
      class="flex flex-wrap items-center justify-between gap-2 pt-1"
    >
      <span class="text-muted font-mono text-xs tabular-nums">
        Page {safePage + 1} of {totalPages}
      </span>
      <div class="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={safePage === 0}
          onclick={() => (currentPage = Math.max(0, safePage - 1))}
        >
          Previous
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={safePage + 1 >= totalPages}
          onclick={() => (currentPage = Math.min(totalPages - 1, safePage + 1))}
        >
          Next
        </Button>
      </div>
    </nav>
  {/if}

  {#if expired}
    <div
      role="alert"
      class="border-ember bg-ember-light text-ember flex flex-wrap items-center justify-between gap-3 border px-3 py-2 text-sm"
    >
      <span>This reviewed plan has expired. Refresh the preview before deleting.</span>
      {#if onrefresh}
        <Button variant="outline" size="sm" onclick={onrefresh} {disabled}>Refresh preview</Button>
      {/if}
    </div>
  {:else}
    <p class="text-muted font-mono text-xs">
      Review expires {new Date(preview.expiresAt).toLocaleString()}.
    </p>
  {/if}
</div>
