<script lang="ts">
  import type { AiFieldSelection, AiResultSummary } from '@paperless-dedupe/core';
  import { Button } from '$lib/components';
  import KeyboardShortcutsDialog from '$lib/components/KeyboardShortcutsDialog.svelte';
  import { isOpenModalDialogPresent } from '$lib/keyboard/shortcut-guard';
  import { shortcutsPreference } from '$lib/shortcuts-preference.svelte';
  import { resolveAiShortcut } from './ai-keyboard';
  import {
    selectNextResult,
    selectPrevResult,
    getActiveResultId,
    toggleField,
    closeDetail,
    fieldSelections,
  } from './AiReviewStore.svelte';

  interface Props {
    results: AiResultSummary[];
    onapply: (id: string, selection: AiFieldSelection) => Promise<void>;
    onreject: (id: string) => Promise<void>;
    searchInputRef: HTMLInputElement | null;
  }

  let { results, onapply, onreject, searchInputRef }: Props = $props();
  let helpOpen = $state(false);

  const shortcuts = [
    ['j', 'Next result'],
    ['k', 'Previous result'],
    ['a', 'Apply selected fields'],
    ['r', 'Reject result'],
    ['1', 'Toggle correspondent'],
    ['2', 'Toggle document type'],
    ['3', 'Toggle tags'],
    ['4', 'Toggle title'],
    ['/', 'Focus search'],
    ['?', 'Show shortcut help'],
    ['Esc', 'Close details'],
  ] as const;

  function handleKeydown(event: KeyboardEvent) {
    const id = getActiveResultId();
    const activeResult = results.find((item) => item.id === id);
    const selection = id ? fieldSelections.get(id) : null;
    const hasFieldSelection = Boolean(
      selection &&
      (selection.title ||
        selection.correspondent ||
        selection.documentType ||
        selection.tags ||
        selection.created ||
        selection.processedTag ||
        selection.customFieldIds.length > 0),
    );

    const action = resolveAiShortcut(
      {
        key: event.key,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        repeat: event.repeat,
        isComposing: event.isComposing,
        defaultPrevented: event.defaultPrevented,
        target: event.target instanceof HTMLElement ? event.target : null,
      },
      {
        enabled: shortcutsPreference.enabled,
        dialogOpen: isOpenModalDialogPresent(),
        hasActiveDetail: Boolean(id),
        activeResult,
        hasFieldSelection,
      },
    );
    if (!action) return;

    event.preventDefault();
    switch (action) {
      case 'next':
        selectNextResult(results);
        break;
      case 'prev':
        selectPrevResult(results);
        break;
      case 'apply':
        if (id && selection) onapply(id, selection);
        break;
      case 'reject':
        if (id) onreject(id);
        break;
      case 'toggle-correspondent':
        if (id) toggleField(id, 'correspondent');
        break;
      case 'toggle-document-type':
        if (id) toggleField(id, 'documentType');
        break;
      case 'toggle-tags':
        if (id) toggleField(id, 'tags');
        break;
      case 'toggle-title':
        if (id) toggleField(id, 'title');
        break;
      case 'search':
        searchInputRef?.focus();
        break;
      case 'close-detail':
        closeDetail();
        break;
      case 'help':
        helpOpen = true;
        break;
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />
<Button variant="secondary" size="sm" onclick={() => (helpOpen = true)}>
  Keyboard shortcuts (?)
</Button>
<KeyboardShortcutsDialog
  bind:open={helpOpen}
  {shortcuts}
  note="Shortcuts pause while typing or a dialog is open. Applying always opens a preflight preview first."
/>
