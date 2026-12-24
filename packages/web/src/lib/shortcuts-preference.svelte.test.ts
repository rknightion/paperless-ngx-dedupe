import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));

function createStorageMock(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value);
    }),
    clear: () => store.clear(),
  };
}

describe('shortcutsPreference', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.stubGlobal('window', originalWindow);
    vi.restoreAllMocks();
  });

  it('defaults to true when storage has no value', async () => {
    const localStorage = createStorageMock();
    vi.stubGlobal('window', {
      localStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const { shortcutsPreference, readStoredShortcutsEnabled } =
      await import('./shortcuts-preference.svelte.js');

    expect(readStoredShortcutsEnabled()).toBe(true);
    expect(shortcutsPreference.enabled).toBe(true);
  });

  it('persists false and true in localStorage and hydrates from storage on init', async () => {
    const localStorage = createStorageMock({ 'pngx-dedupe-shortcuts-enabled': 'false' });
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    vi.stubGlobal('window', {
      localStorage,
      addEventListener,
      removeEventListener,
    });

    const { shortcutsPreference, SHORTCUTS_STORAGE_KEY } =
      await import('./shortcuts-preference.svelte.js');

    const cleanup = shortcutsPreference.init();
    expect(shortcutsPreference.enabled).toBe(false);

    shortcutsPreference.set(true);
    expect(shortcutsPreference.enabled).toBe(true);
    expect(localStorage.setItem).toHaveBeenCalledWith(SHORTCUTS_STORAGE_KEY, 'true');

    shortcutsPreference.set(false);
    expect(shortcutsPreference.enabled).toBe(false);
    expect(localStorage.setItem).toHaveBeenCalledWith(SHORTCUTS_STORAGE_KEY, 'false');

    cleanup();
    expect(removeEventListener).toHaveBeenCalledWith('storage', expect.any(Function));
  });

  it('falls back to true and stays usable when localStorage throws', async () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('SecurityError');
        },
        setItem: () => {
          throw new Error('SecurityError');
        },
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const { shortcutsPreference, readStoredShortcutsEnabled } =
      await import('./shortcuts-preference.svelte.js');

    expect(readStoredShortcutsEnabled()).toBe(true);
    expect(shortcutsPreference.enabled).toBe(true);
    expect(() => shortcutsPreference.set(false)).not.toThrow();
    expect(shortcutsPreference.enabled).toBe(false);
  });
});
