<script lang="ts">
  import { onDestroy, untrack, type Snippet } from 'svelte';
  import { focusFirstOrContainer, isFocusableElement, trapFocusInContainer } from './modal-focus';

  interface Props {
    open: boolean;
    onclose: () => void;
    /** Visible heading rendered inside the dialog and wired via aria-labelledby. */
    title?: string;
    /** Accessible name when the dialog does not render a ModalDialog title heading. */
    ariaLabel?: string;
    variant?: 'dialog' | 'sheet';
    /** Element to focus on close when the original trigger is missing or disconnected. */
    fallbackFocus?: HTMLElement | null;
    /** Underlying dialog element for callers that manage inner focus updates. */
    dialogRef?: HTMLDialogElement | undefined;
    /** Prevent Escape and backdrop clicks from closing the dialog while work is active. */
    closeDisabled?: boolean;
    class?: string;
    children?: Snippet;
  }

  let {
    open,
    onclose,
    title,
    ariaLabel,
    variant = 'dialog',
    fallbackFocus = null,
    dialogRef = $bindable(),
    closeDisabled = false,
    class: className = '',
    children,
  }: Props = $props();

  const titleId = $props.id();
  let dialog: HTMLDialogElement | undefined = $state();
  let wasOpen = false;
  let restoreFocus: HTMLElement | null = null;

  $effect(() => {
    dialogRef = dialog;
  });

  function restoreFocusTarget() {
    const target = restoreFocus;
    const fallback = untrack(() => fallbackFocus);
    restoreFocus = null;
    if (isFocusableElement(target)) {
      target.focus();
      return;
    }
    if (isFocusableElement(fallback)) {
      fallback.focus();
    }
  }

  function closeAndRestore() {
    wasOpen = false;
    if (dialog?.open) {
      dialog.close();
    }
    restoreFocusTarget();
  }

  $effect(() => {
    if (!dialog) return;
    if (open && !wasOpen) {
      wasOpen = true;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      restoreFocus = active && !dialog.contains(active) ? active : null;
      if (!dialog.open) {
        dialog.showModal();
      }
      if (!dialog.contains(document.activeElement)) {
        focusFirstOrContainer(dialog);
      }
    } else if (!open && wasOpen) {
      closeAndRestore();
    }
  });

  onDestroy(() => {
    if (wasOpen) {
      closeAndRestore();
    }
  });

  function handleKeydown(event: KeyboardEvent) {
    if (!dialog) return;
    if (event.target instanceof Element && event.target.closest('dialog') !== dialog) return;
    if (dialog.querySelector('dialog[open]')) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!closeDisabled) onclose();
      return;
    }

    if (event.key === 'Tab') {
      trapFocusInContainer(event, dialog);
    }
  }

  function handleCancel(event: Event) {
    if (event.target !== dialog) return;
    event.preventDefault();
    if (!closeDisabled) onclose();
  }

  function handleNativeClose() {
    if (!wasOpen || dialog?.open) return;
    wasOpen = false;
    restoreFocusTarget();
    onclose();
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.key !== 'Escape') return;
    if (!open || !dialog || !dialog.open) return;
    if (dialog.querySelector('dialog[open]')) return;
    const activeDialog =
      document.activeElement instanceof Element
        ? document.activeElement.closest('dialog[open]')
        : null;
    if (activeDialog && activeDialog !== dialog) return;
    if (!activeDialog && document.querySelectorAll('dialog[open]').length > 1) return;
    event.preventDefault();
    event.stopPropagation();
    if (!closeDisabled) onclose();
  }

  const variantClasses = {
    dialog:
      'border-border-hover bg-surface-raised text-ink rounded-overlay backdrop:bg-inverse/55 m-auto max-h-[90vh] w-[calc(100%-2rem)] max-w-md overflow-y-auto border p-0 shadow-lg open:animate-[scale-in_var(--duration-base)_var(--ease-standard)]',
    sheet:
      'bg-surface-raised text-ink backdrop:bg-ink/50 fixed inset-x-0 bottom-0 top-auto m-0 h-[85dvh] max-h-[85dvh] w-full max-w-none overflow-y-auto overscroll-contain rounded-t-md border-0 p-0 shadow-lg',
  } as const;
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<dialog
  bind:this={dialog}
  tabindex="-1"
  onkeydown={handleKeydown}
  oncancel={handleCancel}
  onclose={handleNativeClose}
  onclick={(e) => {
    if (e.target === dialog && !closeDisabled) onclose();
  }}
  class="{variantClasses[variant]} {className}"
  aria-labelledby={title ? titleId : undefined}
  aria-label={title ? undefined : ariaLabel}
>
  {#if variant === 'sheet'}
    <div class="min-h-full">
      {#if title}
        <h2 id={titleId} class="text-ink px-4 pt-4 text-lg font-semibold">{title}</h2>
      {/if}
      {@render children?.()}
    </div>
  {:else}
    <div class="p-6">
      {#if title}
        <h2 id={titleId} class="text-ink text-lg font-semibold">{title}</h2>
      {/if}
      {@render children?.()}
    </div>
  {/if}
</dialog>
