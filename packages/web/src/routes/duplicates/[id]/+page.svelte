<script lang="ts">
  import DuplicateKeyboardHandler from '$lib/components/duplicates/DuplicateKeyboardHandler.svelte';
  import { untrack } from 'svelte';
  import { type DuplicateGroupFiles } from '@paperless-dedupe/core';
  import { goto, invalidateAll } from '$app/navigation';
  import { browser } from '$app/env';
  import { page } from '$app/state';
  import {
    ConfidenceBadge,
    StatusBadge,
    ConfidenceBreakdown,
    DocumentCompare,
    TextDiff,
    GroupActionBar,
    DocumentVisualCompare,
    MatchExplanation,
  } from '$lib/components';
  import { ConfirmDialog, Button, Spinner } from '$lib/components';
  import ConfidenceLegend from '$lib/components/ui/ConfidenceLegend.svelte';
  import { trackGroupViewed, trackMemberAction } from '$lib/faro-events';
  import { safeDocumentReturnTarget } from '$lib/utils/safe-return';
  import { resolveSecondarySelection, selectSecondaryByIndex } from './detail-review-state';
  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeftIcon';
  import ArrowSquareOutIcon from 'phosphor-svelte/lib/ArrowSquareOutIcon';
  import TrashIcon from 'phosphor-svelte/lib/TrashIcon';
  import UserMinusIcon from 'phosphor-svelte/lib/UserMinusIcon';

  let { data } = $props();
  const readOnly = $derived(data.readOnly === true);

  let fileFacts = $state<DuplicateGroupFiles | null>(null);
  let fileError = $state(false);
  let fileRequest = $state(0);
  $effect(() => {
    const group = data.group;
    void fileRequest;
    const controller = new AbortController();
    fileFacts = null;
    fileError = false;
    void fetch(`/api/v1/duplicates/${encodeURIComponent(group.id)}/files`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('File metadata unavailable');
        const body = await response.json();
        if (!controller.signal.aborted) fileFacts = body.data;
      })
      .catch(() => {
        if (!controller.signal.aborted) fileError = true;
      });
    return () => controller.abort();
  });

  interface MemberActionTarget {
    groupId: string;
    memberId: string;
    documentId: string;
    paperlessId: number;
    title: string;
  }

  let activeGroupId = untrack(() => data.group.id);
  let selectedSecondaryDocumentId = $state<string | null>(null);
  let lastSecondaryIndex = $state(0);
  let isSettingPrimary = $state(false);
  let primaryErrorGroupId = $state<string | null>(null);
  let isMemberAction = $state(false);
  let memberActionError = $state<string | null>(null);
  let pendingMemberAction = $state<{
    kind: 'remove' | 'delete';
    target: MemberActionTarget;
  } | null>(null);
  let isGroupActionUpdating = $state(false);
  let isNavigating = $state(false);

  const isMutating = $derived(isSettingPrimary || isMemberAction || isGroupActionUpdating);
  const isNavigationBlocked = $derived(isMutating || isNavigating);

  let actionBar: HTMLDivElement | undefined = $state();
  function activateGroupAction(label: string) {
    const button = [...(actionBar?.querySelectorAll('button') ?? [])].find(
      (button) => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === label,
    );
    if (button && !button.disabled) button.click();
  }

  const isDeleted = $derived(data.group.status === 'deleted');
  const primaryMember = $derived(
    data.group.members.find((m) => m.isPrimary) || data.group.members[0] || null,
  );
  const secondaryMembers = $derived(
    primaryMember ? data.group.members.filter((m) => m.memberId !== primaryMember!.memberId) : [],
  );
  const resolvedSecondary = $derived(
    resolveSecondarySelection(secondaryMembers, selectedSecondaryDocumentId, lastSecondaryIndex),
  );
  const selectedSecondaryIndex = $derived(resolvedSecondary.index);
  const selectedSecondary = $derived(resolvedSecondary.member);

  $effect.pre(() => {
    const currentGroupId = data.group.id;
    if (currentGroupId !== activeGroupId) {
      activeGroupId = currentGroupId;
      selectedSecondaryDocumentId = null;
      lastSecondaryIndex = 0;
      isSettingPrimary = false;
      primaryErrorGroupId = null;
      isMemberAction = false;
      memberActionError = null;
      pendingMemberAction = null;
      isGroupActionUpdating = false;
    }
  });

  $effect(() => {
    if (resolvedSecondary.documentId !== selectedSecondaryDocumentId) {
      selectedSecondaryDocumentId = resolvedSecondary.documentId;
    }
    if (resolvedSecondary.index !== lastSecondaryIndex) {
      lastSecondaryIndex = resolvedSecondary.index;
    }
  });

  function selectSecondary(index: number) {
    if (isNavigationBlocked) return;
    const next = selectSecondaryByIndex(secondaryMembers, index);
    lastSecondaryIndex = next.index;
    selectedSecondaryDocumentId = next.documentId;
  }

  const groupStatus = $derived(data.group.status);
  const returnParams = $derived(page.url.searchParams.get('returnParams') ?? '');
  const documentReturnUrl = $derived(
    safeDocumentReturnTarget(page.url.searchParams.get('returnTo')),
  );
  const returnUrl = $derived(
    documentReturnUrl ?? (returnParams ? `/duplicates?${returnParams}` : '/duplicates'),
  );
  const groupNavigationQuery = $derived(
    `returnParams=${encodeURIComponent(returnParams)}${documentReturnUrl ? `&returnTo=${encodeURIComponent(documentReturnUrl)}` : ''}`,
  );

  let autoAdvance = $state(true);
  $effect(() => {
    if (!browser) return;
    try {
      autoAdvance = localStorage.getItem('pnd.review.autoAdvance') !== 'false';
    } catch {
      /* Keep the default when browser storage is unavailable. */
    }
  });

  function setAutoAdvance(value: boolean) {
    autoAdvance = value;
    try {
      localStorage.setItem('pnd.review.autoAdvance', String(value));
    } catch {
      /* The preference still applies to this page session. */
    }
  }

  async function navigateToGroup(targetGroupId: string) {
    isNavigating = true;
    try {
      await goto(`/duplicates/${targetGroupId}?${groupNavigationQuery}`);
    } finally {
      isNavigating = false;
    }
  }

  async function goToPreviousGroup() {
    if (isNavigationBlocked || !data.previousGroupId) return;
    await navigateToGroup(data.previousGroupId);
  }

  async function goToNextGroup() {
    if (isNavigationBlocked || !data.nextGroupId) return;
    await navigateToGroup(data.nextGroupId);
  }

  async function handleGroupAction() {
    const groupId = data.group.id;
    await invalidateAll();
    if (data.group.id !== groupId) return;
    if (
      autoAdvance &&
      (data.group.status === 'false_positive' || data.group.status === 'ignored') &&
      data.nextGroupId
    ) {
      await navigateToGroup(data.nextGroupId);
    }
  }

  let trackedGroupId: string | null = null;
  $effect(() => {
    const groupId = data.group.id;
    if (groupId === trackedGroupId) return;
    trackedGroupId = groupId;
    untrack(() =>
      trackGroupViewed({
        groupId,
        memberCount: data.group.members.length,
        confidenceScore: data.group.confidenceScore,
        status: data.group.status,
      }),
    );
  });

  function formatMemberTarget(target: MemberActionTarget | null): string {
    if (!target) return 'Untitled document';
    const title = target.title.trim() || 'Untitled document';
    return `“${title}” (Paperless #${target.paperlessId})`;
  }

  function openMemberAction(kind: 'remove' | 'delete') {
    if (isNavigationBlocked || !selectedSecondary) return;
    if (kind === 'delete' && readOnly) return;
    pendingMemberAction = {
      kind,
      target: {
        groupId: data.group.id,
        memberId: selectedSecondary.memberId,
        documentId: selectedSecondary.documentId,
        paperlessId: selectedSecondary.paperlessId,
        title: selectedSecondary.title,
      },
    };
  }

  async function setPrimary(documentId: string) {
    if (isNavigationBlocked) return;
    const groupId = data.group.id;
    isSettingPrimary = true;
    primaryErrorGroupId = null;
    trackMemberAction('set_primary', { groupId, memberId: documentId });
    try {
      const response = await fetch(`/api/v1/duplicates/${groupId}/primary`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documentId }),
      });
      if (!response.ok) throw new Error('Primary update failed');
      if (data.group.id === groupId) {
        await invalidateAll();
      }
    } catch {
      if (data.group.id === groupId) {
        primaryErrorGroupId = groupId;
      }
    } finally {
      if (data.group.id === groupId) {
        isSettingPrimary = false;
      }
    }
  }

  async function removeMember(groupId: string, memberId: string) {
    const res = await fetch(`/api/v1/duplicates/${groupId}/members/${memberId}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      const json = await res.json().catch(() => null);
      throw new Error(json?.error?.message ?? 'Failed to remove member');
    }
  }

  async function handleRemoveFromGroup() {
    const action = pendingMemberAction;
    if (!action || action.kind !== 'remove' || isNavigationBlocked) return;
    const { target } = action;
    pendingMemberAction = null;
    isMemberAction = true;
    memberActionError = null;
    trackMemberAction('remove', { groupId: target.groupId, memberId: target.memberId });
    try {
      await removeMember(target.groupId, target.memberId);
      if (data.group.id === target.groupId) {
        await invalidateAll();
      }
    } catch (e) {
      if (data.group.id === target.groupId) {
        memberActionError = e instanceof Error ? e.message : 'Unknown error';
      }
    } finally {
      if (data.group.id === target.groupId) {
        isMemberAction = false;
      }
    }
  }

  async function handleDeleteFromPaperless() {
    const action = pendingMemberAction;
    if (readOnly || !action || action.kind !== 'delete' || isNavigationBlocked) return;
    const { target } = action;
    pendingMemberAction = null;
    isMemberAction = true;
    memberActionError = null;
    trackMemberAction('delete_from_paperless', {
      groupId: target.groupId,
      memberId: target.memberId,
    });
    try {
      // The DELETE route removes the document from Paperless, all duplicate groups, and locally.
      const res = await fetch(`/api/v1/paperless/documents/${target.paperlessId}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const json = await res.json().catch(() => null);
        throw new Error(json?.error?.message ?? 'Failed to delete from Paperless');
      }
      if (data.group.id === target.groupId) {
        await invalidateAll();
      }
    } catch (e) {
      if (data.group.id === target.groupId) {
        memberActionError = e instanceof Error ? e.message : 'Unknown error';
      }
    } finally {
      if (data.group.id === target.groupId) {
        isMemberAction = false;
      }
    }
  }
</script>

<svelte:head>
  <title
    >{primaryMember?.title ?? data.group.archivedPrimaryTitle ?? 'Duplicate Group'} - Paperless NGX Dedupe</title
  >
</svelte:head>

<div data-comparison-review class="comparison-review flex flex-col gap-3 md:gap-6">
  <header class="space-y-3 md:space-y-6">
    {@render groupHeading()}
  </header>

  <!-- Keep the action bar below the scrollable comparison on narrow screens. -->
  <div bind:this={actionBar} class="max-md:order-last">
    {#key data.group.id}
      <GroupActionBar
        groupId={data.group.id}
        status={data.group.status}
        memberCount={data.group.members.length}
        disabled={isSettingPrimary || isMemberAction || isNavigating}
        onaction={() => handleGroupAction()}
        onbusychange={(busy) => (isGroupActionUpdating = busy)}
        {returnParams}
        {returnUrl}
      />
    {/key}
  </div>

  <div class="comparison-content space-y-4 md:space-y-6">
    {@render reviewContent()}
  </div>
</div>

{#snippet groupHeading()}
  <!-- Breadcrumb -->
  <div class="flex flex-wrap items-center gap-3">
    <a
      href={returnUrl}
      class="text-accent hover:text-accent-hover inline-flex items-center gap-1.5 text-sm font-medium"
    >
      <ArrowLeftIcon class="h-4 w-4" />
      {documentReturnUrl ? 'Back to Documents' : 'Back to Duplicates'}
    </a>
    <Button
      variant="secondary"
      size="sm"
      class="max-md:h-8"
      disabled={!data.previousGroupId || isNavigationBlocked}
      onclick={() => void goToPreviousGroup()}
    >
      Previous
    </Button>
    {#if data.nextGroupId}<Button
        variant="secondary"
        size="sm"
        class="max-md:h-8"
        disabled={isNavigationBlocked}
        onclick={() => void goToNextGroup()}
      >
        Skip
      </Button>{/if}
  </div>
  <!-- Group header -->
  <div>
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h1
        class="text-ink w-full text-lg font-semibold [overflow-wrap:anywhere] max-md:line-clamp-2 md:w-auto md:text-xl"
      >
        {primaryMember?.title || data.group.archivedPrimaryTitle || 'Untitled Group'}
      </h1>
      <ConfidenceBadge score={data.group.confidenceScore} />
      <StatusBadge status={groupStatus} />
    </div>
    <p class="text-muted mt-1 font-mono text-xs">
      Algorithm v{data.group.algorithmVersion}
      &middot; Created {new Date(data.group.createdAt).toLocaleDateString()}
      &middot; <span>{data.group.id.slice(0, 8)}&hellip;</span>
    </p>
    <div class="mt-2">
      <ConfidenceLegend />
    </div>
  </div>
  <!-- Confidence breakdown -->
  <ConfidenceBreakdown
    overallScore={data.group.confidenceScore}
    jaccardSimilarity={data.group.jaccardSimilarity}
    fuzzyTextRatio={data.group.fuzzyTextRatio}
    discriminativeScore={data.group.discriminativeScore}
    weights={data.weights}
    showLegend={false}
  />
{/snippet}

{#snippet reviewContent()}
  <label class="text-ink flex items-center gap-2 text-sm">
    <input
      type="checkbox"
      checked={autoAdvance}
      onchange={(event) => setAutoAdvance(event.currentTarget.checked)}
    />
    Go to next group after an action
  </label>
  {#if !data.nextGroupId && data.group.status !== 'pending'}
    <p class="text-muted text-sm">
      <span>Queue empty</span> ·
      <a class="text-accent underline" href={returnUrl}>Return to queue</a>
    </p>
  {/if}

  <DuplicateKeyboardHandler
    shortcutState={{
      pending: data.group.status === 'pending' && !isNavigationBlocked,
      canDelete: !readOnly && !isNavigationBlocked,
      hasNext: Boolean(data.nextGroupId) && !isNavigationBlocked,
      secondaryCount: secondaryMembers.length,
      canSetPrimary: !isDeleted && !isNavigationBlocked && Boolean(selectedSecondary),
      selectionLocked: isNavigationBlocked,
    }}
    onaction={activateGroupAction}
    onselect={selectSecondary}
    onprimary={() => {
      if (selectedSecondary && !isNavigationBlocked && !isDeleted)
        void setPrimary(selectedSecondary.documentId);
    }}
    onskip={() => void goToNextGroup()}
  />

  {#snippet groupMembers()}
    <!-- Members table -->
    <div class="panel">
      <div class="mb-3 flex items-baseline gap-3">
        <h2 class="text-ink text-lg font-semibold">Members</h2>
        <span class="text-muted font-mono text-xs tabular-nums">{data.group.members.length}</span>
      </div>
      {#if primaryErrorGroupId === data.group.id}
        <p role="alert" class="text-ember mb-3 text-sm">
          Failed to set primary document. Try again.
        </p>
      {/if}
      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead>
            <tr class="border-b-border-hover border-b text-left">
              <th scope="col" class="label-micro py-1.5 pr-4">Title</th>
              <th scope="col" class="label-micro hidden py-1.5 pr-4 sm:table-cell">
                Correspondent
              </th>
              <th scope="col" class="label-micro py-1.5 pr-4">Role</th>
              <th scope="col" class="label-micro py-1.5">Actions</th>
            </tr>
          </thead>
          <tbody>
            {#each data.group.members as member (member.documentId)}
              <tr class="border-soft border-b last:border-0">
                <td class="text-ink h-9 py-1.5 pr-4 font-medium [overflow-wrap:anywhere]">
                  {member.title}
                </td>
                <td class="text-muted hidden py-1.5 pr-4 [overflow-wrap:anywhere] sm:table-cell">
                  {member.correspondent ?? '-'}
                </td>
                <td class="py-1.5 pr-4">
                  {#if member.isPrimary}
                    <span class="status-word text-ink uppercase">
                      <span aria-hidden="true">&#9632;</span>
                      <span>Primary</span>
                    </span>
                  {:else}
                    <span class="text-muted">-</span>
                  {/if}
                </td>
                <td class="py-1.5">
                  <div class="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                    {#if !member.isPrimary}
                      <Button
                        variant="secondary"
                        size="sm"
                        class="max-md:h-8"
                        loading={isSettingPrimary}
                        disabled={isNavigationBlocked}
                        onclick={() => setPrimary(member.documentId)}
                      >
                        {isSettingPrimary ? 'Setting...' : 'Set as Primary'}
                      </Button>
                    {/if}
                    <a
                      href="{data.paperlessUrl}/documents/{member.paperlessId}/details"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="text-accent hover:text-accent-hover"
                      title="Open in Paperless-NGX"
                    >
                      <ArrowSquareOutIcon class="h-4 w-4" />
                    </a>
                  </div>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    </div>
  {/snippet}

  {#if isDeleted}
    <!-- Archived group info -->
    <div class="flex items-center gap-4">
      <span class="label-micro">Archive</span>
      <div class="divider flex-1"></div>
    </div>

    <div class="border-soft bg-canvas border p-4">
      <p class="text-muted text-sm">
        This group was resolved{#if data.group.deletedAt}
          on {new Date(data.group.deletedAt).toLocaleDateString()}{/if}.
        {#if data.group.archivedMemberCount}
          {data.group.archivedMemberCount} documents were originally in this group.
        {/if}
        Member details are no longer available.
      </p>
    </div>
  {:else}
    <!-- Document comparison -->
    {#if selectedSecondary}
      <div class="space-y-4">
        <h2 class="text-ink text-lg font-semibold">Document Comparison</h2>
        {#if fileFacts?.identicalOriginals}
          <span
            class="border-border text-ink-light inline-flex w-fit border px-2 py-0.5 font-mono text-xs"
          >
            Byte-identical originals
          </span>
        {/if}
        {#if fileError}
          <p role="status" class="text-muted text-sm">
            File metadata is unavailable.
            <button class="text-accent underline" onclick={() => fileRequest++}>
              Retry file metadata
            </button>
          </p>
        {:else if !fileFacts}
          <p role="status" class="text-muted text-sm">Loading file metadata…</p>
        {/if}

        {#if secondaryMembers.length > 1}
          {#if secondaryMembers.length <= 4}
            <div class="border-border flex w-fit max-w-full flex-wrap border">
              {#each secondaryMembers as sec, i (sec.documentId)}
                <button
                  type="button"
                  disabled={isNavigationBlocked}
                  onclick={() => selectSecondary(i)}
                  aria-pressed={selectedSecondaryIndex === i}
                  title={sec.title}
                  class="border-border h-[26px] max-w-full truncate border-r px-3 text-sm last:border-r-0 disabled:cursor-not-allowed disabled:opacity-60 max-md:h-8 {selectedSecondaryIndex ===
                  i
                    ? 'bg-selected text-ink font-medium'
                    : 'text-muted hover:bg-canvas-deep'}"
                >
                  {sec.title.length > 30 ? sec.title.slice(0, 30) + '...' : sec.title}
                </button>
              {/each}
            </div>
          {:else}
            <select
              aria-label="Comparison document"
              disabled={isNavigationBlocked}
              value={selectedSecondaryIndex}
              onchange={(e) => selectSecondary(Number((e.target as HTMLSelectElement).value))}
              class="border-border-hover bg-surface-raised text-ink h-7 max-w-full rounded-sm border px-2 text-sm disabled:cursor-not-allowed disabled:opacity-60 max-md:h-8"
            >
              {#each secondaryMembers as sec, i (sec.documentId)}
                <option value={i}>{sec.title}</option>
              {/each}
            </select>
          {/if}
        {/if}

        <DocumentCompare
          primary={primaryMember}
          secondary={selectedSecondary}
          paperlessUrl={data.paperlessUrl}
          primaryFile={fileFacts?.members.find(
            (member) => member.documentId === primaryMember.documentId,
          )}
          secondaryFile={fileFacts?.members.find(
            (member) => member.documentId === selectedSecondary.documentId,
          )}
        />

        <MatchExplanation
          explanation={data.group.matchExplanation}
          comparisonDocumentId={selectedSecondary.documentId}
          primaryTitle={primaryMember.title}
          comparisonTitle={selectedSecondary.title}
        />

        <!-- Per-document actions -->
        {#if groupStatus !== 'deleted'}
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-muted text-xs">
              Actions for <strong class="text-ink">
                {selectedSecondary.title.length > 40
                  ? selectedSecondary.title.slice(0, 40) + '...'
                  : selectedSecondary.title}
              </strong>
              <span class="font-mono tabular-nums">(#{selectedSecondary.paperlessId})</span>:
            </span>
            <Button
              variant="secondary"
              size="sm"
              class="max-md:h-8"
              icon={UserMinusIcon}
              disabled={isNavigationBlocked}
              onclick={() => openMemberAction('remove')}
            >
              Remove from Group
            </Button>
            <Button
              variant="destructive"
              size="sm"
              class="max-md:h-8"
              icon={TrashIcon}
              disabled={readOnly || isNavigationBlocked}
              title={readOnly ? 'Paperless is read-only' : undefined}
              onclick={() => openMemberAction('delete')}
            >
              Delete from Paperless
            </Button>
            {#if isMemberAction}
              <Spinner size="sm" class="text-accent" />
            {/if}
            {#if memberActionError}
              <span role="alert" class="text-ember text-xs">{memberActionError}</span>
            {/if}
          </div>
        {/if}

        {#key `${data.group.id}-${primaryMember.documentId}-${selectedSecondary.documentId}`}
          <TextDiff
            groupId={data.group.id}
            docAId={primaryMember.documentId}
            docBId={selectedSecondary.documentId}
            docAWordCount={primaryMember.content?.wordCount ?? null}
            docBWordCount={selectedSecondary.content?.wordCount ?? null}
          />
        {/key}

        <h3 class="text-ink text-lg font-semibold">Visual Comparison</h3>
        {#key `${data.group.id}-${primaryMember.documentId}-${selectedSecondary.documentId}`}
          <DocumentVisualCompare
            primary={primaryMember}
            secondary={selectedSecondary}
            primaryMedia={data.mediaByDocumentId[primaryMember.documentId]}
            secondaryMedia={data.mediaByDocumentId[selectedSecondary.documentId]}
            secondaryIndex={selectedSecondaryIndex}
            secondaryCount={secondaryMembers.length}
            navigationDisabled={isNavigationBlocked}
            onnavigate={selectSecondary}
          />
        {/key}
      </div>
    {/if}
    {@render groupMembers()}
  {/if}
{/snippet}

<ConfirmDialog
  open={pendingMemberAction?.kind === 'remove'}
  title="Remove from Group"
  message={`This will remove ${formatMemberTarget(pendingMemberAction?.target ?? null)} from this duplicate group. The document will remain in Paperless-NGX.`}
  confirmLabel="Remove"
  variant="accent"
  onconfirm={handleRemoveFromGroup}
  oncancel={() => (pendingMemberAction = null)}
/>

<ConfirmDialog
  open={pendingMemberAction?.kind === 'delete'}
  title="Delete from Paperless"
  message={`This will move ${formatMemberTarget(pendingMemberAction?.target ?? null)} to the Paperless-NGX recycle bin and remove it from duplicate groups. This can be undone from the Paperless-NGX recycle bin.`}
  confirmLabel="Delete Document"
  variant="ember"
  confirmDisabled={readOnly}
  onconfirm={handleDeleteFromPaperless}
  oncancel={() => (pendingMemberAction = null)}
/>

<style>
  /* On short screens the whole page can scroll, so the pinned regions cannot crowd out review. */
  @media (width < 48rem) and (height >= 36rem) {
    :global(main:has(> [data-comparison-review])) {
      display: flex;
      flex-direction: column;
    }

    :global(main:has(> [data-comparison-review]) > [role='note']) {
      flex-shrink: 0;
    }

    .comparison-review {
      min-height: 0;
      flex: 1;
    }

    .comparison-content {
      /* Keep the shell scrollable if pinned content leaves too little room. */
      min-height: 10rem;
      flex: 1;
      overflow-y: auto;
      /* Room for focus outlines inside the clipped scroll region. */
      padding: 4px;
    }
  }
</style>
