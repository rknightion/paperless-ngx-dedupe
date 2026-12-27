import { describe, expect, it } from 'vitest';
import { extractTrashErrorMessage, resolveRecycleBinViewState } from './recycle-bin-state';

describe('recycle-bin-state', () => {
  it('shows emptied confirmation even when trashCount is reset to 0 after emptying', () => {
    expect(
      resolveRecycleBinViewState({
        isLoading: false,
        trashCount: 0,
        emptyResult: { success: true },
      }),
    ).toBe('emptied');
  });

  it('shows loading, populated, empty, and error states appropriately', () => {
    expect(
      resolveRecycleBinViewState({
        isLoading: true,
        trashCount: 0,
        emptyResult: { success: true },
      }),
    ).toBe('loading');

    expect(
      resolveRecycleBinViewState({
        isLoading: false,
        trashCount: 2,
        emptyResult: { success: false, error: 'Failed to empty recycle bin' },
      }),
    ).toBe('populated');

    expect(
      resolveRecycleBinViewState({
        isLoading: false,
        trashCount: 0,
        emptyResult: null,
      }),
    ).toBe('empty');

    expect(
      resolveRecycleBinViewState({
        isLoading: false,
        trashCount: null,
        emptyResult: null,
      }),
    ).toBe('error');
  });

  it('extracts API error messages with a safe fallback, preferring validationIssues messages', () => {
    expect(
      extractTrashErrorMessage(
        {
          error: {
            message: 'The request conflicts with the current state',
            validationIssues: [
              { path: ['expectedCount'], message: 'Recycle bin currently contains 3 documents.' },
            ],
          },
        },
        'Failed to empty recycle bin',
      ),
    ).toBe('Recycle bin currently contains 3 documents.');
    expect(
      extractTrashErrorMessage(
        { error: { message: 'Paperless is read-only' } },
        'Failed to empty recycle bin',
      ),
    ).toBe('Paperless is read-only');
    expect(
      extractTrashErrorMessage({ error: { message: '   ' } }, 'Failed to empty recycle bin'),
    ).toBe('Failed to empty recycle bin');
    expect(extractTrashErrorMessage(null, 'Failed to empty recycle bin')).toBe(
      'Failed to empty recycle bin',
    );
  });
});
