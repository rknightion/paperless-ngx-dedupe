import { type JobCompletion } from './sse';

export interface UndoDeletionRun {
  planId: string;
  documentsDeleted: number;
  groupCount: number;
}

export interface DeletionCounts {
  deletedDocuments: number;
  alreadyMissingDocuments: number;
  deletedGroups: number;
  conflicts: number;
  errors: number;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

function extractConflictCount(conflicts: JobCompletion['conflicts']): number {
  if (Array.isArray(conflicts)) return conflicts.length;
  if (typeof conflicts === 'number' && Number.isFinite(conflicts)) {
    return Math.max(0, conflicts);
  }
  return 0;
}

function extractDeletionCounts(event: JobCompletion): DeletionCounts {
  const reconciledDocuments = Math.max(0, event.deletedDocuments ?? 0);
  const alreadyMissingDocuments = Math.max(0, event.alreadyMissingDocuments ?? 0);
  const deletedDocuments = Math.max(0, reconciledDocuments - alreadyMissingDocuments);
  const deletedGroups = Math.max(0, event.deletedGroups ?? 0);
  const conflicts = extractConflictCount(event.conflicts);
  const errors = Array.isArray(event.errors)
    ? event.errors.length
    : typeof event.failed === 'number' && Number.isFinite(event.failed)
      ? Math.max(0, event.failed)
      : 0;
  return {
    deletedDocuments,
    alreadyMissingDocuments,
    deletedGroups,
    conflicts,
    errors,
  };
}

export function deletionRunFromCompletion(event: JobCompletion): UndoDeletionRun | null {
  if (event.status !== 'completed' && event.status !== 'failed' && event.status !== 'cancelled') {
    return null;
  }
  if (!event.planId) return null;
  const counts = extractDeletionCounts(event);
  if (counts.deletedDocuments <= 0) return null;
  return {
    planId: event.planId,
    documentsDeleted: counts.deletedDocuments,
    groupCount: counts.deletedGroups > 0 ? counts.deletedGroups : 1,
  };
}

export type WorkflowOutcome = 'completed' | 'cancelled' | 'failed' | 'disconnected';
export type FeedbackTone = 'success' | 'warning' | 'error';

export interface DeletionOutcome {
  outcome: WorkflowOutcome;
  ok: boolean;
  openRecycleBinPrompt: boolean;
  deletionRun: UndoDeletionRun | null;
  tone: FeedbackTone;
  message: string;
  counts: DeletionCounts;
}

export interface WizardDeletionSummary {
  outcome: WorkflowOutcome;
  success: boolean;
  tone: FeedbackTone;
  heading: string;
  processed: number;
  summary: string;
  errors: string[];
}

function formatPartialDetails(counts: DeletionCounts): string[] {
  const details: string[] = [];
  if (counts.deletedGroups > 0) {
    details.push(`${counts.deletedGroups} ${plural(counts.deletedGroups, 'group')} completed`);
  }
  if (counts.alreadyMissingDocuments > 0) {
    details.push(
      `${counts.alreadyMissingDocuments} ${plural(counts.alreadyMissingDocuments, 'document')} already missing`,
    );
  }
  if (counts.conflicts > 0) {
    details.push(`${counts.conflicts} ${plural(counts.conflicts, 'conflict')}`);
  }
  if (counts.errors > 0) {
    details.push(`${counts.errors} failed`);
  }
  return details;
}

export function resolveDeletionOutcome(event: JobCompletion): DeletionOutcome {
  const counts = extractDeletionCounts(event);

  if (event.status === 'completed') {
    if (counts.deletedDocuments === 0) {
      if (counts.deletedGroups === 0 && counts.conflicts > 0) {
        return {
          outcome: 'completed',
          ok: false,
          openRecycleBinPrompt: false,
          deletionRun: null,
          tone: 'warning',
          message: `No documents were deleted. ${counts.conflicts} ${plural(counts.conflicts, 'group was', 'groups were')} skipped due to ${plural(counts.conflicts, 'conflict')}. Refresh and review before retrying.`,
          counts,
        };
      }
      if (counts.alreadyMissingDocuments > 0) {
        const conflictSuffix =
          counts.conflicts > 0
            ? `, ${counts.conflicts} skipped due to ${plural(counts.conflicts, 'conflict')}`
            : '';
        return {
          outcome: 'completed',
          ok: false,
          openRecycleBinPrompt: false,
          deletionRun: null,
          tone: 'warning',
          message: `${counts.deletedGroups} ${plural(counts.deletedGroups, 'group')} resolved (${counts.alreadyMissingDocuments} ${plural(counts.alreadyMissingDocuments, 'document')} already missing in Paperless-NGX${conflictSuffix}). Nothing was moved to the recycle bin.`,
          counts,
        };
      }
      return {
        outcome: 'completed',
        ok: false,
        openRecycleBinPrompt: false,
        deletionRun: null,
        tone: 'warning',
        message: 'No documents were deleted.',
        counts,
      };
    }

    const deletionRun = deletionRunFromCompletion(event);
    const missingSuffix =
      counts.alreadyMissingDocuments > 0
        ? ` (${counts.alreadyMissingDocuments} already missing)`
        : '';

    if (counts.conflicts > 0) {
      return {
        outcome: 'completed',
        ok: false,
        openRecycleBinPrompt: true,
        deletionRun,
        tone: 'warning',
        message: `Deleted ${counts.deletedDocuments} ${plural(counts.deletedDocuments, 'document')} across ${counts.deletedGroups} ${plural(counts.deletedGroups, 'group')}${missingSuffix}; ${counts.conflicts} ${plural(counts.conflicts, 'group')} skipped due to ${plural(counts.conflicts, 'conflict')}.`,
        counts,
      };
    }

    return {
      outcome: 'completed',
      ok: true,
      openRecycleBinPrompt: true,
      deletionRun,
      tone: 'success',
      message: `Deleted ${counts.deletedDocuments} ${plural(counts.deletedDocuments, 'document')} across ${counts.deletedGroups} ${plural(counts.deletedGroups, 'group')}${missingSuffix}.`,
      counts,
    };
  }

  if (event.status === 'cancelled') {
    const deletionRun = deletionRunFromCompletion(event);
    const details = formatPartialDetails(counts);
    const detailSuffix = details.length > 0 ? ` (${details.join(', ')})` : '';
    const message =
      counts.deletedDocuments > 0
        ? `Deletion was cancelled after deleting ${counts.deletedDocuments} ${plural(counts.deletedDocuments, 'document')}${detailSuffix}. You can undo the deleted documents or check Jobs for status.`
        : details.length > 0
          ? `Deletion was cancelled before deleting any documents (${details.join(', ')}). Check Jobs for status.`
          : 'Deletion was cancelled before completion. Check Jobs for status.';
    return {
      outcome: 'cancelled',
      ok: false,
      openRecycleBinPrompt: false,
      deletionRun,
      tone: 'warning',
      message,
      counts,
    };
  }

  const isFailed = event.status === 'failed';
  const deletionRun = isFailed ? deletionRunFromCompletion(event) : null;
  const details = isFailed ? formatPartialDetails(counts) : [];
  const detailSuffix = details.length > 0 ? ` (${details.join(', ')})` : '';
  const message =
    isFailed && counts.deletedDocuments > 0
      ? `Deletion failed after deleting ${counts.deletedDocuments} ${plural(counts.deletedDocuments, 'document')}${detailSuffix}. You can undo the deleted documents or check Jobs for details.`
      : isFailed && details.length > 0
        ? `Deletion failed before deleting any documents (${details.join(', ')}). Check Jobs for details.`
        : 'Deletion failed. Check Jobs for details.';
  return {
    outcome: 'failed',
    ok: false,
    openRecycleBinPrompt: false,
    deletionRun,
    tone: 'error',
    message,
    counts: isFailed
      ? counts
      : {
          deletedDocuments: 0,
          alreadyMissingDocuments: 0,
          deletedGroups: 0,
          conflicts: 0,
          errors: 0,
        },
  };
}

export function resolveWizardDeletionSummary(outcome: DeletionOutcome): WizardDeletionSummary {
  if (outcome.outcome === 'completed') {
    if (outcome.tone === 'success') {
      return {
        outcome: 'completed',
        success: true,
        tone: 'success',
        heading: 'Operation Complete',
        processed: outcome.counts.deletedGroups,
        summary: outcome.message,
        errors: [],
      };
    }
    const heading =
      outcome.counts.deletedDocuments === 0 && outcome.counts.deletedGroups === 0
        ? 'No Documents Deleted'
        : outcome.counts.conflicts > 0
          ? 'Completed with Conflicts'
          : 'No Documents Moved to Recycle Bin';
    return {
      outcome: 'completed',
      success: false,
      tone: 'warning',
      heading,
      processed: outcome.counts.deletedGroups,
      summary: outcome.message,
      errors: [],
    };
  }

  if (outcome.outcome === 'disconnected') {
    return {
      outcome: 'disconnected',
      success: false,
      tone: 'warning',
      heading: 'Connection Lost',
      processed: 0,
      summary: outcome.message,
      errors: [outcome.message],
    };
  }

  if (outcome.outcome === 'cancelled') {
    return {
      outcome: 'cancelled',
      success: false,
      tone: 'warning',
      heading: 'Operation Cancelled',
      processed: outcome.counts.deletedGroups,
      summary: outcome.message,
      errors: [outcome.message],
    };
  }

  return {
    outcome: 'failed',
    success: false,
    tone: 'error',
    heading: 'Operation Failed',
    processed: outcome.counts.deletedGroups,
    summary: outcome.message,
    errors: [outcome.message],
  };
}

export function deletionDisconnectedOutcome(): DeletionOutcome {
  return {
    outcome: 'disconnected',
    ok: false,
    openRecycleBinPrompt: false,
    deletionRun: null,
    tone: 'warning',
    message:
      'Lost connection to progress updates. The deletion job may still be running on the server. Check Jobs for status.',
    counts: {
      deletedDocuments: 0,
      alreadyMissingDocuments: 0,
      deletedGroups: 0,
      conflicts: 0,
      errors: 0,
    },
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
    const alreadyRestored = event.alreadyRestored ?? 0;
    const missing = event.notRestorable ?? 0;
    let message: string;
    if (restored === 0) {
      if (alreadyRestored > 0 && missing === 0) {
        message = `${alreadyRestored} ${plural(alreadyRestored, 'document')} already restored.`;
      } else if (alreadyRestored > 0) {
        message = `${alreadyRestored} ${plural(alreadyRestored, 'document')} already restored. ${missing} not restorable.`;
      } else {
        message = `Nothing to restore. ${missing} ${missing === 1 ? 'document is' : 'documents are'} no longer in the recycle bin.`;
      }
    } else {
      const extras: string[] = [];
      if (alreadyRestored > 0) extras.push(`${alreadyRestored} already restored`);
      if (missing > 0 || alreadyRestored === 0) extras.push(`${missing} not restorable`);
      message = `Restored ${restored} ${plural(restored, 'document')}. ${extras.join(', ')}.`;
    }
    return {
      outcome: 'completed',
      ok: true,
      tone: missing > 0 || (restored === 0 && alreadyRestored === 0) ? 'warning' : 'success',
      message,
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
    const conflictCount = extractConflictCount(event.conflicts);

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
