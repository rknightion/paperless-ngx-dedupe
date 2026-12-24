<script lang="ts">
  import { Button } from '$lib/components';
  import KeyboardShortcutsDialog from '$lib/components/KeyboardShortcutsDialog.svelte';
  import { isOpenModalDialogPresent } from '$lib/keyboard/shortcut-guard';
  import { shortcutsPreference } from '$lib/shortcuts-preference.svelte';
  import { resolveDuplicateShortcut, type DuplicateShortcutState } from './duplicate-keyboard';

  let {
    shortcutState,
    onaction,
    onselect,
    onprimary,
    onskip,
  }: {
    shortcutState: Omit<DuplicateShortcutState, 'dialogOpen' | 'enabled'>;
    onaction: (label: string) => void;
    onselect: (index: number) => void;
    onprimary: () => void;
    onskip: () => void;
  } = $props();

  let helpOpen = $state(false);
  const shortcuts = [
    ['n', 'Not a duplicate'],
    ['k', 'Keep all'],
    ['d', 'Open deletion confirmation'],
    ['s', 'Skip to the next group'],
    ['1–9', 'Select a comparison document'],
    ['p', 'Make the selected document primary'],
    ['?', 'Show shortcut help'],
  ] as const;

  function handleKeydown(event: KeyboardEvent) {
    const action = resolveDuplicateShortcut(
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
        ...shortcutState,
        enabled: shortcutsPreference.enabled,
        dialogOpen: isOpenModalDialogPresent(),
      },
    );
    if (!action) return;
    event.preventDefault();
    switch (action) {
      case 'not-duplicate':
        onaction('Not a Duplicate');
        break;
      case 'keep-all':
        onaction('Keep All');
        break;
      case 'delete':
        onaction('Delete Duplicates');
        break;
      case 'skip':
        onskip();
        break;
      case 'compare':
        onselect(Number(event.key) - 1);
        break;
      case 'primary':
        onprimary();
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
  note="Shortcuts pause while typing or a dialog is open. Deletion always requires confirmation."
/>
