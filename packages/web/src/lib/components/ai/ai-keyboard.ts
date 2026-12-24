import type { AiResultSummary } from '@paperless-dedupe/core';
import {
  isShortcutModifierBlocked,
  type ShortcutEventLike,
  type ShortcutTargetLike,
} from '$lib/keyboard/shortcut-guard';

export function shouldIgnoreAiShortcutTarget(
  target: ShortcutTargetLike | null | undefined,
): boolean {
  if (!target) return false;
  const tagName = target.tagName?.toUpperCase() ?? '';
  if (target.isContentEditable || tagName === 'TEXTAREA' || tagName === 'SELECT') {
    return true;
  }
  return tagName === 'INPUT' && target.type !== 'checkbox' && target.type !== 'radio';
}

export type AiKeyboardAction = 'apply' | 'reject' | 'toggle-field' | 'navigate' | 'search';

export function isAiKeyboardActionAllowed(
  result: Pick<AiResultSummary, 'appliedStatus' | 'failureType'> | undefined,
  action: AiKeyboardAction,
): boolean {
  if (action === 'navigate' || action === 'search') return true;
  return Boolean(
    result &&
    (result.appliedStatus === 'pending_review' ||
      (result.appliedStatus === 'failed' && result.failureType === 'review_conflict')),
  );
}

export type ResolvedAiShortcut =
  | 'next'
  | 'prev'
  | 'apply'
  | 'reject'
  | 'toggle-correspondent'
  | 'toggle-document-type'
  | 'toggle-tags'
  | 'toggle-title'
  | 'search'
  | 'close-detail'
  | 'help';

export interface AiShortcutState {
  enabled?: boolean;
  dialogOpen: boolean;
  hasActiveDetail?: boolean;
  activeResult?: Pick<AiResultSummary, 'appliedStatus' | 'failureType'>;
  hasFieldSelection?: boolean;
}

/** Resolve AI review keyboard shortcuts while honoring modifiers, open dialogs, and opt-out state. */
export function resolveAiShortcut(
  event: ShortcutEventLike,
  state: AiShortcutState,
): ResolvedAiShortcut | null {
  if (
    state.dialogOpen ||
    isShortcutModifierBlocked(event, { allowShift: event.key === '?' || event.key === '/' })
  ) {
    return null;
  }
  if (shouldIgnoreAiShortcutTarget(event.target)) {
    return null;
  }

  if (event.key === 'Escape') {
    return state.hasActiveDetail ? 'close-detail' : null;
  }

  if (state.enabled === false) {
    return null;
  }

  if (event.key === '?') {
    return 'help';
  }
  if (event.key === '/') {
    return 'search';
  }

  switch (event.key) {
    case 'j':
      return 'next';
    case 'k':
      return 'prev';
    case 'a':
      return isAiKeyboardActionAllowed(state.activeResult, 'apply') && state.hasFieldSelection
        ? 'apply'
        : null;
    case 'r':
      return isAiKeyboardActionAllowed(state.activeResult, 'reject') ? 'reject' : null;
    case '1':
      return isAiKeyboardActionAllowed(state.activeResult, 'toggle-field')
        ? 'toggle-correspondent'
        : null;
    case '2':
      return isAiKeyboardActionAllowed(state.activeResult, 'toggle-field')
        ? 'toggle-document-type'
        : null;
    case '3':
      return isAiKeyboardActionAllowed(state.activeResult, 'toggle-field') ? 'toggle-tags' : null;
    case '4':
      return isAiKeyboardActionAllowed(state.activeResult, 'toggle-field') ? 'toggle-title' : null;
    default:
      return null;
  }
}
