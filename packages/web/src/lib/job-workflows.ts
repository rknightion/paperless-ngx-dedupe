import { type JobCompletion } from './sse';

export interface UndoDeletionRun {
  planId: string;
  documentsDeleted: number;
  groupCount: number;
}

export function deletionRunFromCompletion(event: JobCompletion): UndoDeletionRun | null {
  if (event.status !== 'completed' || !event.planId) return null;
  return {
    planId: event.planId,
    documentsDeleted: (event.deletedDocuments ?? 0) - (event.alreadyMissingDocuments ?? 0),
    groupCount: event.deletedGroups ?? 0,
  };
}

export type WorkflowOutcome = 'completed' | 'cancelled' | 'failed' | 'disconnected';
export type FeedbackTone = 'success' | 'warning' | 'error';

export interface DeletionOutcome {
  outcome: WorkflowOutcome;
  openRecycleBinPrompt: boolean;
  deletionRun: UndoDeletionRun | null;
  tone: FeedbackTone;
  message: string;
}

export function resolveDeletionOutcome(event: JobCompletion): DeletionOutcome {
  if (event.status === 'completed') {
    return {
      outcome: 'completed',
      openRecycleBinPrompt: true,
      deletionRun: deletionRunFromCompletion(event),
      tone: 'success',
      message: '',
    };
  }
  if (event.status === 'cancelled') {
    return {
      outcome: 'cancelled',
      openRecycleBinPrompt: false,
      deletionRun: null,
      tone: 'warning',
      message: 'Deletion was cancelled before completion. Check Jobs for status.',
    };
  }
  return {
    outcome: 'failed',
    openRecycleBinPrompt: false,
    deletionRun: null,
    tone: 'error',
    message: 'Deletion failed. Check Jobs for details.',
  };
}

export function deletionDisconnectedOutcome(): DeletionOutcome {
  return {
    outcome: 'disconnected',
    openRecycleBinPrompt: false,
    deletionRun: null,
    tone: 'warning',
    message:
      'Lost connection to progress updates. The deletion job may still be running on the server. Check Jobs for status.',
  };
}

export interface RestoreOutcome {
  outcome: WorkflowOutcome;
  ok: boolean;
  tone: FeedbackTone;
  message: string;
}

export function resolveRestoreOutcome(event: JobCompletion): RestoreOutcome {
  if (event.status === 'completed') {
    const restored = event.restored ?? 0;
    const missing = event.notRestorable ?? 0;
    return {
      outcome: 'completed',
      ok: true,
      tone: 'success',
      message:
        restored === 0
          ? `Nothing to restore. ${missing} ${missing === 1 ? 'document is' : 'documents are'} no longer in the recycle bin.`
          : `Restored ${restored} document${restored === 1 ? '' : 's'}. ${missing} not restorable.`,
    };
  }
  if (event.status === 'cancelled') {
    return {
      outcome: 'cancelled',
      ok: false,
      tone: 'warning',
      message: 'Restore was cancelled. Check Jobs before retrying.',
    };
  }
  return {
    outcome: 'failed',
    ok: false,
    tone: 'error',
    message: 'Restore did not complete. Check Jobs before retrying.',
  };
}

export function restoreDisconnectedOutcome(): RestoreOutcome {
  return {
    outcome: 'disconnected',
    ok: false,
    tone: 'warning',
    message:
      'Lost connection to restore progress. The restore job may still be running on the server. Check Jobs before retrying.',
  };
}

export interface AiProcessingOutcome {
  outcome: 'completed' | 'cancelled' | 'failed';
  progress?: number;
  message: string;
  error: string | null;
  showResumeHint: boolean;
}

export const AI_PROCESSING_DISCONNECTED_MESSAGE =
  'Lost connection to live processing updates. Processing may still be running on the server. Check Jobs for status.';

export function resolveAiProcessingOutcome(event: JobCompletion): AiProcessingOutcome {
  if (event.status === 'completed') {
    return {
      outcome: 'completed',
      progress: 1,
      message: 'Processing complete',
      error: null,
      showResumeHint: false,
    };
  }
  if (event.status === 'cancelled') {
    return {
      outcome: 'cancelled',
      message: 'Processing cancelled',
      error: null,
      showResumeHint: true,
    };
  }
  return {
    outcome: 'failed',
    progress: 0,
    message: '',
    error: 'Processing failed. Check Jobs for details.',
    showResumeHint: false,
  };
}

export type AiMutationOperation = 'apply' | 'revert';

export interface AiMutationCopy {
  heading: string;
  initialMessage: string;
  fallbackMessage: string;
  reconnectingMessage: string;
  disconnectedMessage: string;
}

export function aiMutationCopy(operation: AiMutationOperation): AiMutationCopy {
  if (operation === 'revert') {
    return {
      heading: 'Reverting changes...',
      initialMessage: 'Reverting changes...',
      fallbackMessage: 'Reverting...',
      reconnectingMessage: 'Connection interrupted, reconnecting...',
      disconnectedMessage:
        'Lost connection while reverting changes. The revert job may still be running on the server. Check Jobs for status.',
    };
  }
  return {
    heading: 'Applying changes...',
    initialMessage: 'Applying changes...',
    fallbackMessage: 'Applying...',
    reconnectingMessage: 'Connection interrupted, reconnecting...',
    disconnectedMessage:
      'Lost connection during bulk apply. The apply job may still be running on the server. Check Jobs for status.',
  };
}

export interface AiMutationOutcome {
  outcome: 'completed' | 'cancelled' | 'failed';
  toastType: FeedbackTone;
  message: string;
  clearSelection: boolean;
}

export function resolveAiMutationOutcome(
  operation: AiMutationOperation,
  event: JobCompletion,
): AiMutationOutcome {
  if (event.status === 'completed') {
    const count = event.applied ?? 0;
    const failedCount = event.failed ?? 0;
    const conflictCount = event.conflicts ?? 0;

    if (operation === 'revert') {
      if (failedCount > 0 || conflictCount > 0) {
        const parts = [`${count} reverted`];
        if (conflictCount > 0) parts.push(`${conflictCount} conflicts`);
        if (failedCount > 0) parts.push(`${failedCount} failed`);
        return {
          outcome: 'completed',
          toastType: 'warning',
          message: `Revert: ${parts.join(', ')}`,
          clearSelection: false,
        };
      }
      return {
        outcome: 'completed',
        toastType: 'success',
        message: `Reverted ${count} ${count === 1 ? 'result' : 'results'}`,
        clearSelection: false,
      };
    }

    if (failedCount > 0 || conflictCount > 0) {
      const parts = [`${count} succeeded`];
      if (conflictCount > 0) parts.push(`${conflictCount} conflicts`);
      if (failedCount > 0) parts.push(`${failedCount} failed`);
      return {
        outcome: 'completed',
        toastType: 'warning',
        message: `Bulk apply: ${parts.join(', ')}`,
        clearSelection: true,
      };
    }
    return {
      outcome: 'completed',
      toastType: 'success',
      message: `Applied ${count} ${count === 1 ? 'result' : 'results'}`,
      clearSelection: true,
    };
  }

  if (event.status === 'cancelled') {
    return {
      outcome: 'cancelled',
      toastType: 'warning',
      message: operation === 'revert' ? 'Revert was cancelled' : 'Bulk apply was cancelled',
      clearSelection: false,
    };
  }

  return {
    outcome: 'failed',
    toastType: 'error',
    message: operation === 'revert' ? 'Revert failed' : 'Bulk apply failed',
    clearSelection: false,
  };
}

export type JobControlAction = 'cancel' | 'pause' | 'resume' | 'retry' | 'dismiss';
export type JobControlResult = { ok: true } | { ok: false; message: string };
export type CancelJobResult = JobControlResult;

const DEFAULT_CONTROL_ERRORS: Record<JobControlAction, string> = {
  cancel: 'Failed to cancel job',
  pause: 'Failed to pause job',
  resume: 'Failed to resume job',
  retry: 'Failed to retry job',
  dismiss: 'Failed to dismiss job',
};

export async function runJobControlRequest(
  jobTarget: string,
  action: JobControlAction,
  fetcher: typeof fetch = fetch,
): Promise<JobControlResult> {
  const fallback = DEFAULT_CONTROL_ERRORS[action];
  try {
    const response = await fetcher(`/api/v1/jobs/${encodeURIComponent(jobTarget)}/${action}`, {
      method: 'POST',
    });
    if (response.ok) {
      return { ok: true };
    }
    let message = fallback;
    try {
      const body = (await response.json()) as { error?: { message?: unknown } };
      if (typeof body?.error?.message === 'string' && body.error.message.trim().length > 0) {
        message = body.error.message;
      }
    } catch {
      // Fall back to default message when response body is not JSON.
    }
    return { ok: false, message };
  } catch {
    return { ok: false, message: fallback };
  }
}

export async function cancelJobRequest(
  jobId: string,
  fetcher: typeof fetch = fetch,
): Promise<CancelJobResult> {
  return runJobControlRequest(jobId, 'cancel', fetcher);
}
