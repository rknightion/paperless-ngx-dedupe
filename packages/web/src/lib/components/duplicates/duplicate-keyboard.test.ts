import { describe, expect, it } from 'vitest';
import { resolveDuplicateShortcut, type DuplicateShortcutState } from './duplicate-keyboard';

const baseState: DuplicateShortcutState = {
  enabled: true,
  dialogOpen: false,
  pending: true,
  canDelete: true,
  hasNext: true,
  secondaryCount: 3,
  canSetPrimary: true,
};

describe('resolveDuplicateShortcut', () => {
  it('resolves review and help shortcuts when enabled, including Shift+?', () => {
    expect(resolveDuplicateShortcut({ key: 'n' }, baseState)).toBe('not-duplicate');
    expect(resolveDuplicateShortcut({ key: 'k' }, baseState)).toBe('keep-all');
    expect(resolveDuplicateShortcut({ key: 'd' }, baseState)).toBe('delete');
    expect(resolveDuplicateShortcut({ key: 's' }, baseState)).toBe('skip');
    expect(resolveDuplicateShortcut({ key: '2' }, baseState)).toBe('compare');
    expect(resolveDuplicateShortcut({ key: 'p' }, baseState)).toBe('primary');
    expect(resolveDuplicateShortcut({ key: '?' }, baseState)).toBe('help');
    expect(resolveDuplicateShortcut({ key: '?', shiftKey: true }, baseState)).toBe('help');
  });

  it('disables every shortcut including ? when shortcuts are turned off', () => {
    const disabled = { ...baseState, enabled: false };
    for (const key of ['n', 'k', 'd', 's', '1', '2', 'p', '?']) {
      expect(resolveDuplicateShortcut({ key }, disabled)).toBeNull();
    }
    expect(resolveDuplicateShortcut({ key: '?', shiftKey: true }, disabled)).toBeNull();
  });

  it('ignores modifier chords, Shift on non-help keys, open dialogs, and editable controls', () => {
    expect(resolveDuplicateShortcut({ key: 'n', ctrlKey: true }, baseState)).toBeNull();
    expect(resolveDuplicateShortcut({ key: 'k', altKey: true }, baseState)).toBeNull();
    expect(resolveDuplicateShortcut({ key: 'd', metaKey: true }, baseState)).toBeNull();
    expect(resolveDuplicateShortcut({ key: 'n', shiftKey: true }, baseState)).toBeNull();
    expect(
      resolveDuplicateShortcut({ key: '?', ctrlKey: true, shiftKey: true }, baseState),
    ).toBeNull();
    expect(resolveDuplicateShortcut({ key: 'n' }, { ...baseState, dialogOpen: true })).toBeNull();
    expect(
      resolveDuplicateShortcut({ key: '?', shiftKey: true }, { ...baseState, dialogOpen: true }),
    ).toBeNull();
    expect(
      resolveDuplicateShortcut({ key: 'n', target: { tagName: 'INPUT' } }, baseState),
    ).toBeNull();
    expect(
      resolveDuplicateShortcut({ key: '?', target: { tagName: 'TEXTAREA' } }, baseState),
    ).toBeNull();
    expect(
      resolveDuplicateShortcut(
        { key: 'd', target: { tagName: 'DIV', isContentEditable: true } },
        baseState,
      ),
    ).toBeNull();
  });

  it('blocks comparison tab selection, primary promotion, and review actions while selection is locked', () => {
    const locked = { ...baseState, selectionLocked: true };
    for (const key of ['1', '2', '3', 'p', 'n', 'k', 'd', 's']) {
      expect(resolveDuplicateShortcut({ key }, locked)).toBeNull();
    }
    expect(resolveDuplicateShortcut({ key: '?' }, locked)).toBe('help');
  });
});
