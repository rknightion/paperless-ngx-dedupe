export interface TooltipTriggerProps {
  describedBy: string | undefined;
  visible: boolean;
  onTriggerClick: () => void;
  onTriggerKeyDown: (event: KeyboardEvent) => void;
}

export interface TooltipState {
  readonly visible: boolean;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onFocusIn: () => void;
  onFocusOut: (event: FocusEvent) => void;
  onTriggerKeyDown: (event: KeyboardEvent) => void;
  onWindowKeyDown: (event: KeyboardEvent) => void;
  onTriggerClick: () => void;
  cleanup: () => void;
}

export function createTooltipState(closeDelayMs = 100): TooltipState {
  let hovered = $state(false);
  let focused = $state(false);
  let dismissed = $state(false);
  let closeTimer: ReturnType<typeof setTimeout> | undefined = undefined;

  const visible = $derived((hovered || focused) && !dismissed);

  function cancelClose(): void {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function onMouseEnter(): void {
    cancelClose();
    hovered = true;
    dismissed = false;
  }

  function onMouseLeave(): void {
    cancelClose();
    closeTimer = setTimeout(() => {
      closeTimer = undefined;
      hovered = false;
      if (!focused) {
        dismissed = false;
      }
    }, closeDelayMs);
  }

  function onFocusIn(): void {
    cancelClose();
    focused = true;
    dismissed = false;
  }

  function onFocusOut(event: FocusEvent): void {
    const currentTarget = event.currentTarget as HTMLElement | null;
    const relatedTarget = event.relatedTarget as Node | null;
    if (currentTarget && relatedTarget && currentTarget.contains(relatedTarget)) {
      return;
    }
    focused = false;
    if (!hovered) {
      dismissed = false;
    }
  }

  function dismiss(): void {
    cancelClose();
    dismissed = true;
  }

  function onTriggerKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && visible) {
      event.stopPropagation();
      dismiss();
    }
  }

  function onWindowKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && visible) {
      dismiss();
    }
  }

  function onTriggerClick(): void {
    if (dismissed) {
      dismissed = false;
    }
  }

  function cleanup(): void {
    cancelClose();
  }

  return {
    get visible() {
      return visible;
    },
    onMouseEnter,
    onMouseLeave,
    onFocusIn,
    onFocusOut,
    onTriggerKeyDown,
    onWindowKeyDown,
    onTriggerClick,
    cleanup,
  };
}
