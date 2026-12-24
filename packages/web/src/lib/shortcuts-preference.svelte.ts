import { browser } from '$app/env';

export const SHORTCUTS_STORAGE_KEY = 'pngx-dedupe-shortcuts-enabled';

/**
 * Read the per-browser single-key shortcut preference. Defaults to true when
 * unset, invalid, or when browser storage is blocked.
 */
export function readStoredShortcutsEnabled(): boolean {
  if (!browser) return true;
  try {
    return window.localStorage.getItem(SHORTCUTS_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

const state = $state({
  enabled: readStoredShortcutsEnabled(),
});

export const shortcutsPreference = {
  get enabled(): boolean {
    return state.enabled;
  },

  set(enabled: boolean): void {
    state.enabled = enabled;
    if (!browser) return;
    try {
      window.localStorage.setItem(SHORTCUTS_STORAGE_KEY, String(enabled));
    } catch {
      // Storage blocked. The preference still applies for this session.
    }
  },

  init(): () => void {
    if (!browser) return () => {};
    state.enabled = readStoredShortcutsEnabled();
    const onStorage = (event: StorageEvent) => {
      if (event.key === SHORTCUTS_STORAGE_KEY) {
        state.enabled = event.newValue !== 'false';
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
    };
  },
};
