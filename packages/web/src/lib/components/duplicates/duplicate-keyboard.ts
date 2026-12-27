import { isShortcutModifierBlocked, type ShortcutEventLike } from '$lib/keyboard/shortcut-guard';

export type DuplicateKeyboardAction =
  'not-duplicate' | 'keep-all' | 'delete' | 'skip' | 'compare' | 'primary' | 'help';

export interface DuplicateShortcutState {
  enabled?: boolean;
  dialogOpen: boolean;
  pending: boolean;
  canDelete: boolean;
  hasNext: boolean;
  secondaryCount: number;
  canSetPrimary: boolean;
  selectionLocked?: boolean;
}

/** Resolve review keys without changing focus, preventing defaults or performing an action. */
export function resolveDuplicateShortcut(
  event: ShortcutEventLike,
  state: DuplicateShortcutState,
): DuplicateKeyboardAction | null {
  if (
    state.enabled === false ||
    state.dialogOpen ||
    isShortcutModifierBlocked(event, { allowShift: event.key === '?' })
  ) {
    return null;
  }
  const target = event.target;
  const tagName = target?.tagName?.toUpperCase() ?? '';
  if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName)) {
    return null;
  }
  if (event.key === '?') return 'help';
  if (state.selectionLocked) return null;
  if (event.key === 'n' && state.pending) return 'not-duplicate';
  if (event.key === 'k' && state.pending) return 'keep-all';
  if (event.key === 'd' && state.pending && state.canDelete) return 'delete';
  if (event.key === 's' && state.hasNext) return 'skip';
  if (/^[1-9]$/.test(event.key) && Number(event.key) <= state.secondaryCount) return 'compare';
  if (event.key === 'p' && state.canSetPrimary) return 'primary';
  return null;
}

export type InboxPagingDirection = 'next' | 'previous';

export interface InboxPagingShortcutState {
  dialogOpen: boolean;
  selectedCount: number;
  busy: boolean;
  hasNext: boolean;
  hasPrevious: boolean;
}

/** Resolve Left/Right inbox paging only when idle with no selection or open dialog. */
export function resolveInboxPagingAction(
  event: ShortcutEventLike,
  state: InboxPagingShortcutState,
): InboxPagingDirection | null {
  if (
    state.dialogOpen ||
    state.selectedCount > 0 ||
    state.busy ||
    isShortcutModifierBlocked(event)
  ) {
    return null;
  }
  const target = event.target;
  const tagName = target?.tagName?.toUpperCase() ?? '';
  if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName)) {
    return null;
  }
  if (event.key === 'ArrowRight' && state.hasNext) return 'next';
  if (event.key === 'ArrowLeft' && state.hasPrevious) return 'previous';
  return null;
}
