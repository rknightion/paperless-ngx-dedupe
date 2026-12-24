import { describe, expect, it } from 'vitest';
import {
  isAiKeyboardActionAllowed,
  resolveAiShortcut,
  shouldIgnoreAiShortcutTarget,
} from './ai-keyboard';

const pendingResult = { appliedStatus: 'pending_review', failureType: null } as const;

describe('AI review keyboard shortcut targets', () => {
  it('allows reviewed actions after toggling a checkbox', () => {
    expect(shouldIgnoreAiShortcutTarget({ tagName: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(shouldIgnoreAiShortcutTarget({ tagName: 'INPUT', type: 'radio' })).toBe(false);
  });

  it('ignores shortcuts while typing into text or editable controls', () => {
    expect(shouldIgnoreAiShortcutTarget({ tagName: 'INPUT', type: 'search' })).toBe(true);
    expect(shouldIgnoreAiShortcutTarget({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(shouldIgnoreAiShortcutTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(shouldIgnoreAiShortcutTarget({ tagName: 'SELECT' })).toBe(true);
    expect(shouldIgnoreAiShortcutTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  });

  it.each([
    ['pending_review', null, true],
    ['failed', 'review_conflict', true],
    ['failed', 'timeout', false],
    ['skipped', 'no_content', false],
    ['applied', null, false],
    ['partial', null, false],
    ['reverted', null, false],
    ['rejected', null, false],
  ])(
    'matches drawer apply/reject eligibility for %s/%s',
    (appliedStatus, failureType, expected) => {
      const result = { appliedStatus, failureType } as never;
      expect(isAiKeyboardActionAllowed(result, 'apply')).toBe(expected);
      expect(isAiKeyboardActionAllowed(result, 'reject')).toBe(expected);
      expect(isAiKeyboardActionAllowed(result, 'toggle-field')).toBe(expected);
      expect(isAiKeyboardActionAllowed(result, 'navigate')).toBe(true);
      expect(isAiKeyboardActionAllowed(result, 'search')).toBe(true);
    },
  );
});

describe('resolveAiShortcut', () => {
  const baseState = {
    enabled: true,
    dialogOpen: false,
    hasActiveDetail: true,
    activeResult: pendingResult,
    hasFieldSelection: true,
  };

  it('resolves review, navigation, search, and help shortcuts when enabled', () => {
    expect(resolveAiShortcut({ key: 'j' }, baseState)).toBe('next');
    expect(resolveAiShortcut({ key: 'k' }, baseState)).toBe('prev');
    expect(resolveAiShortcut({ key: 'a' }, baseState)).toBe('apply');
    expect(resolveAiShortcut({ key: 'r' }, baseState)).toBe('reject');
    expect(resolveAiShortcut({ key: '1' }, baseState)).toBe('toggle-correspondent');
    expect(resolveAiShortcut({ key: '2' }, baseState)).toBe('toggle-document-type');
    expect(resolveAiShortcut({ key: '3' }, baseState)).toBe('toggle-tags');
    expect(resolveAiShortcut({ key: '4' }, baseState)).toBe('toggle-title');
    expect(resolveAiShortcut({ key: '/' }, baseState)).toBe('search');
    expect(resolveAiShortcut({ key: '?' }, baseState)).toBe('help');
    expect(resolveAiShortcut({ key: '?', shiftKey: true }, baseState)).toBe('help');
    expect(resolveAiShortcut({ key: 'Escape' }, baseState)).toBe('close-detail');
  });

  it('disables every single-key shortcut when shortcuts are turned off', () => {
    const disabled = { ...baseState, enabled: false };
    for (const key of ['j', 'k', 'a', 'r', '1', '2', '3', '4', '/', '?']) {
      expect(resolveAiShortcut({ key }, disabled)).toBeNull();
    }
    expect(resolveAiShortcut({ key: '?', shiftKey: true }, disabled)).toBeNull();
    expect(resolveAiShortcut({ key: 'Escape' }, disabled)).toBe('close-detail');
  });

  it('ignores modified keys such as Ctrl+A, Meta+R, Alt+J, and Shift+letter', () => {
    expect(resolveAiShortcut({ key: 'a', ctrlKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: 'r', metaKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: 'j', altKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: 'k', ctrlKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: 'a', shiftKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '4', ctrlKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '4', metaKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '4', altKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '4', shiftKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '?', ctrlKey: true, shiftKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '?', metaKey: true, shiftKey: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '?', altKey: true }, baseState)).toBeNull();
  });

  it('blocks all shortcuts including Escape when a modal dialog is open', () => {
    const withDialog = { ...baseState, dialogOpen: true };
    for (const key of ['j', 'k', 'a', 'r', '1', '2', '3', '4', '/', '?', 'Escape']) {
      expect(resolveAiShortcut({ key }, withDialog)).toBeNull();
    }
    expect(resolveAiShortcut({ key: '?', shiftKey: true }, withDialog)).toBeNull();
  });

  it('ignores repeat, composing, defaultPrevented, and editable targets', () => {
    expect(resolveAiShortcut({ key: 'a', repeat: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '4', repeat: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: 'a', isComposing: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '4', isComposing: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: 'a', defaultPrevented: true }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '4', defaultPrevented: true }, baseState)).toBeNull();
    expect(
      resolveAiShortcut({ key: 'a', target: { tagName: 'INPUT', type: 'text' } }, baseState),
    ).toBeNull();
    expect(
      resolveAiShortcut({ key: '4', target: { tagName: 'INPUT', type: 'text' } }, baseState),
    ).toBeNull();
    expect(resolveAiShortcut({ key: '?', target: { tagName: 'TEXTAREA' } }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '4', target: { tagName: 'TEXTAREA' } }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: 'j', target: { tagName: 'SELECT' } }, baseState)).toBeNull();
    expect(resolveAiShortcut({ key: '4', target: { tagName: 'SELECT' } }, baseState)).toBeNull();
    expect(
      resolveAiShortcut(
        { key: 'r', target: { tagName: 'DIV', isContentEditable: true } },
        baseState,
      ),
    ).toBeNull();
    expect(
      resolveAiShortcut(
        { key: '4', target: { tagName: 'DIV', isContentEditable: true } },
        baseState,
      ),
    ).toBeNull();
  });

  it('ignores key 4 when activeResult is ineligible for field toggling', () => {
    expect(
      resolveAiShortcut(
        { key: '4' },
        { ...baseState, activeResult: { appliedStatus: 'applied', failureType: null } },
      ),
    ).toBeNull();
    expect(
      resolveAiShortcut(
        { key: '4' },
        { ...baseState, activeResult: { appliedStatus: 'failed', failureType: 'timeout' } },
      ),
    ).toBeNull();
  });
});
