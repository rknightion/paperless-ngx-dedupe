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
    typeof body.error === 'object'
  ) {
    const error = body.error as {
      message?: unknown;
      validationIssues?: Array<{ message?: unknown }>;
    };
    const issueMessage = Array.isArray(error.validationIssues)
      ? error.validationIssues[0]?.message
      : undefined;
    if (typeof issueMessage === 'string' && issueMessage.trim().length > 0) {
      return issueMessage;
    }
    if (typeof error.message === 'string' && error.message.trim().length > 0) {
      return error.message;
    }
  }
  return fallback;
}
