export interface ShortcutTargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
}

export interface ShortcutEventLike {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  target?: ShortcutTargetLike | null;
}

/**
 * Check whether a keyboard event carries modifiers, repeats, or composition state
 * that should suppress single-key review shortcuts.
 */
export function isShortcutModifierBlocked(
  event: ShortcutEventLike,
  options: { allowShift?: boolean } = {},
): boolean {
  if (
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey
  ) {
    return true;
  }
  if (!options.allowShift && event.shiftKey) {
    return true;
  }
  return false;
}

export function isOpenModalDialogPresent(): boolean {
  return Boolean(document.querySelector('dialog[open], [role="dialog"]'));
}
