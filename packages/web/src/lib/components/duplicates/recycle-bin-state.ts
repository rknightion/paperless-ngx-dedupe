export interface EmptyTrashResult {
  success: boolean;
  error?: string;
}

export type RecycleBinViewState = 'loading' | 'emptied' | 'populated' | 'empty' | 'error';

/**
 * Determine which recycle bin status panel to render.
 * An explicit successful empty action takes precedence over `trashCount === 0`
 * so the confirmation banner is never masked by resetting the count to zero.
 */
export function resolveRecycleBinViewState(input: {
  isLoading: boolean;
  trashCount: number | null;
  emptyResult: EmptyTrashResult | null;
}): RecycleBinViewState {
  if (input.isLoading) return 'loading';
  if (input.emptyResult?.success) return 'emptied';
  if (input.trashCount !== null && input.trashCount > 0) return 'populated';
  if (input.trashCount === 0) return 'empty';
  return 'error';
}

export function extractTrashErrorMessage(body: unknown, fallback: string): string {
  if (
    body &&
    typeof body === 'object' &&
    'error' in body &&
    body.error &&
    typeof body.error === 'object' &&
    'message' in body.error &&
    typeof body.error.message === 'string' &&
    body.error.message.trim().length > 0
  ) {
    return body.error.message;
  }
  return fallback;
}
