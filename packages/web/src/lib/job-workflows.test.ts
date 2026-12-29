import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));

import {
  completionFromJobSnapshot,
  connectJobSSE,
  type JobCompletion,
  type SSEConnectionState,
  type SSEDisconnectDetail,
} from './sse';
import {
  aiMutationCopy,
  cancelJobRequest,
  deletionDisconnectedOutcome,
  deletionRunFromCompletion,
  resolveAiMutationOutcome,
  resolveAiProcessingOutcome,
  resolveDeletionOutcome,
  resolveRestoreOutcome,
  resolveWizardDeletionSummary,
  restoreDisconnectedOutcome,
  runJobControlRequest,
} from './job-workflows';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  onerror: ((event: Event) => void) | null = null;
  private listeners = new Map<string, Array<(event: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, data: unknown): void {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: payload } as MessageEvent);
    }
  }

  triggerError(): void {
    this.onerror?.({ type: 'error' } as Event);
  }

  close(): void {
    this.closed = true;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('connectJobSSE connection state, disconnect, and options', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    FakeEventSource.instances = [];
    fetchMock.mockReset();
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource as unknown as typeof EventSource);
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('emits reconnecting then live when a dropped stream recovers with progress', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ data: { status: 'running', progress: 0.3, progressMessage: 'Working' } }),
    );

    const states: SSEConnectionState[] = [];
    const disconnects: SSEDisconnectDetail[] = [];

    connectJobSSE(
      'job-state',
      {
        onConnectionStateChange: (state) => states.push(state),
        onDisconnect: (detail) => disconnects.push(detail),
      },
      { maxReconnectAttempts: 3, retryBaseMs: 100, retryCapMs: 400 },
    );

    FakeEventSource.instances[0].triggerError();
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual(['reconnecting']);

    await vi.advanceTimersByTimeAsync(500);
    expect(FakeEventSource.instances).toHaveLength(2);

    FakeEventSource.instances[1].emit('progress', { progress: 0.6, status: 'running' });
    expect(states).toEqual(['reconnecting', 'live']);
    expect(disconnects).toHaveLength(0);
  });

  it('calls onDisconnect without calling onError or onComplete when retries exhaust', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ data: { status: 'running', progress: 0.5, progressMessage: 'Still active' } }),
    );

    const states: SSEConnectionState[] = [];
    const disconnects: SSEDisconnectDetail[] = [];
    const completions: JobCompletion[] = [];
    const errors: Event[] = [];

    connectJobSSE(
      'job-exhaust',
      {
        onConnectionStateChange: (state) => states.push(state),
        onDisconnect: (detail) => disconnects.push(detail),
        onComplete: (data) => completions.push(data),
        onError: (event) => errors.push(event),
      },
      { maxReconnectAttempts: 2, retryBaseMs: 100, retryCapMs: 200 },
    );

    for (let i = 0; i < 3; i += 1) {
      FakeEventSource.instances.at(-1)!.triggerError();
      await vi.advanceTimersByTimeAsync(500);
    }

    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]?.attempts).toBe(2);
    expect(states).toEqual(['reconnecting', 'disconnected']);
    expect(completions).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  it('recovers authoritative terminal state via status probe when complete event JSON is malformed', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          status: 'failed',
          progress: 0.8,
          progressMessage: 'Stopped',
        },
      }),
    );

    const diagnostics: string[] = [];
    const completions: JobCompletion[] = [];

    connectJobSSE('job-malformed', {
      onDiagnostic: (d) => diagnostics.push(d.code),
      onComplete: (data) => completions.push(data),
    });

    FakeEventSource.instances[0].emit('complete', '{not-json');
    await vi.advanceTimersByTimeAsync(0);

    expect(diagnostics).toEqual(['malformed_event']);
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ status: 'failed', progress: 0.8 });
  });

  it('disables internal probe and retries when reconnect is false (ActivityStore mode)', async () => {
    const errors: Event[] = [];
    connectJobSSE(
      'job-raw',
      {
        onError: (event) => errors.push(event),
      },
      { reconnect: false },
    );

    FakeEventSource.instances[0].triggerError();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(errors).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });

  it('completionFromJobSnapshot preserves authoritative job status over resultJson fields', () => {
    const completion = completionFromJobSnapshot({
      status: 'failed',
      progress: 0.4,
      progressMessage: 'Worker failed',
      resultJson: JSON.stringify({ status: 'completed', planId: 'plan-1', deletedDocuments: 2 }),
    });

    expect(completion.status).toBe('failed');
    expect(completion.planId).toBe('plan-1');
    expect(completion.deletedDocuments).toBe(2);
  });
});

describe('workflow terminal outcomes (AC2)', () => {
  it('opens the recycle-bin prompt only when a completed deletion actually deleted documents', () => {
    const completed = resolveDeletionOutcome({
      status: 'completed',
      planId: 'plan-1',
      deletedDocuments: 3,
      alreadyMissingDocuments: 1,
      deletedGroups: 2,
    });
    expect(completed.outcome).toBe('completed');
    expect(completed.tone).toBe('success');
    expect(completed.openRecycleBinPrompt).toBe(true);
    expect(completed.deletionRun).toEqual({
      planId: 'plan-1',
      documentsDeleted: 2,
      groupCount: 2,
    });

    // Source: rknightion/paperless-ngx-dedupe#1425 — conflict-only completions must not claim
    // success or open the recycle-bin prompt when nothing was deleted.
    const allConflicted = resolveDeletionOutcome({
      status: 'completed',
      planId: 'plan-conflict',
      deletedDocuments: 0,
      alreadyMissingDocuments: 0,
      deletedGroups: 0,
      conflicts: [
        { groupId: 'g-1', reason: 'changed' },
        { groupId: 'g-2', reason: 'missing' },
      ] as unknown as number,
    });
    expect(allConflicted.outcome).toBe('completed');
    expect(allConflicted.tone).toBe('warning');
    expect(allConflicted.openRecycleBinPrompt).toBe(false);
    expect(allConflicted.deletionRun).toBeNull();
    expect(allConflicted.message).toContain('2');
    expect(allConflicted.message.toLowerCase()).toContain('conflict');

    const partialConflict = resolveDeletionOutcome({
      status: 'completed',
      planId: 'plan-partial-conflict',
      deletedDocuments: 1,
      alreadyMissingDocuments: 0,
      deletedGroups: 1,
      conflicts: [{ groupId: 'g-2', reason: 'changed' }] as unknown as number,
    });
    expect(partialConflict.outcome).toBe('completed');
    expect(partialConflict.tone).toBe('warning');
    expect(partialConflict.openRecycleBinPrompt).toBe(true);
    expect(partialConflict.deletionRun).toEqual({
      planId: 'plan-partial-conflict',
      documentsDeleted: 1,
      groupCount: 1,
    });
    expect(partialConflict.message).toContain('1');
    expect(partialConflict.message.toLowerCase()).toContain('conflict');

    // Source: rknightion/paperless-ngx-dedupe#1425 — failed or cancelled runs that deleted
    // documents still offer in-app undo without opening the recycle-bin prompt or claiming success.
    const partialFailed = resolveDeletionOutcome({
      status: 'failed',
      planId: 'plan-failed',
      deletedDocuments: 1,
      alreadyMissingDocuments: 0,
      deletedGroups: 1,
    });
    expect(partialFailed.outcome).toBe('failed');
    expect(partialFailed.tone).toBe('error');
    expect(partialFailed.openRecycleBinPrompt).toBe(false);
    expect(partialFailed.deletionRun).toEqual({
      planId: 'plan-failed',
      documentsDeleted: 1,
      groupCount: 1,
    });
    expect(partialFailed.message).toContain('1');

    const partialCancelled = resolveDeletionOutcome({
      status: 'cancelled',
      planId: 'plan-cancelled',
      deletedDocuments: 2,
      alreadyMissingDocuments: 1,
      deletedGroups: 1,
    });
    expect(partialCancelled.outcome).toBe('cancelled');
    expect(partialCancelled.tone).toBe('warning');
    expect(partialCancelled.openRecycleBinPrompt).toBe(false);
    expect(partialCancelled.deletionRun).toEqual({
      planId: 'plan-cancelled',
      documentsDeleted: 1,
      groupCount: 1,
    });
    expect(partialCancelled.message).toContain('1');

    for (const status of ['failed', 'cancelled']) {
      const zeroDeleted = resolveDeletionOutcome({
        status,
        planId: 'plan-zero',
        deletedDocuments: 0,
        alreadyMissingDocuments: 0,
        deletedGroups: 0,
      });
      expect(zeroDeleted.openRecycleBinPrompt).toBe(false);
      expect(zeroDeleted.deletionRun).toBeNull();
      expect(deletionRunFromCompletion({ status, planId: 'plan-zero' })).toBeNull();
    }

    for (const status of ['pending', 'running', 'paused', 'unknown']) {
      const nonTerminal = resolveDeletionOutcome({
        status,
        planId: 'plan-1',
        deletedDocuments: 3,
        deletedGroups: 2,
      });
      expect(nonTerminal.openRecycleBinPrompt).toBe(false);
      expect(nonTerminal.deletionRun).toBeNull();
      expect(nonTerminal.outcome).not.toBe('completed');
      expect(
        deletionRunFromCompletion({
          status,
          planId: 'plan-1',
          deletedDocuments: 3,
          deletedGroups: 2,
        }),
      ).toBeNull();
    }

    const disconnected = deletionDisconnectedOutcome();
    expect(disconnected.outcome).toBe('disconnected');
    expect(disconnected.openRecycleBinPrompt).toBe(false);
    expect(disconnected.deletionRun).toBeNull();
    expect(disconnected.tone).toBe('warning');
    expect(disconnected.message.toLowerCase()).not.toContain('failed');
  });

  it('builds honest wizard deletion summaries with actual processed and conflict counts', () => {
    const clean = resolveWizardDeletionSummary(
      resolveDeletionOutcome({
        status: 'completed',
        planId: 'plan-clean',
        deletedDocuments: 2,
        alreadyMissingDocuments: 0,
        deletedGroups: 2,
        conflicts: [],
      }),
    );
    expect(clean).toMatchObject({
      outcome: 'completed',
      success: true,
      tone: 'success',
      heading: 'Operation Complete',
      processed: 2,
      errors: [],
    });

    const allConflicted = resolveWizardDeletionSummary(
      resolveDeletionOutcome({
        status: 'completed',
        planId: 'plan-all-conflict',
        deletedDocuments: 0,
        alreadyMissingDocuments: 0,
        deletedGroups: 0,
        conflicts: [
          { groupId: 'g1', reason: 'changed' },
          { groupId: 'g2', reason: 'missing' },
        ],
      }),
    );
    expect(allConflicted).toMatchObject({
      outcome: 'completed',
      success: false,
      tone: 'warning',
      heading: 'No Documents Deleted',
      processed: 0,
    });
    expect(allConflicted.summary).toContain('2');

    const partialConflict = resolveWizardDeletionSummary(
      resolveDeletionOutcome({
        status: 'completed',
        planId: 'plan-mixed',
        deletedDocuments: 1,
        alreadyMissingDocuments: 0,
        deletedGroups: 1,
        conflicts: [{ groupId: 'g2', reason: 'changed' }],
      }),
    );
    expect(partialConflict).toMatchObject({
      outcome: 'completed',
      success: false,
      tone: 'warning',
      heading: 'Completed with Conflicts',
      processed: 1,
    });

    const alreadyMissingOnly = resolveDeletionOutcome({
      status: 'completed',
      planId: 'plan-missing',
      deletedDocuments: 1,
      alreadyMissingDocuments: 1,
      deletedGroups: 1,
      conflicts: [],
    });
    expect(alreadyMissingOnly.openRecycleBinPrompt).toBe(false);
    expect(alreadyMissingOnly.deletionRun).toBeNull();
    expect(alreadyMissingOnly.tone).toBe('warning');
    expect(resolveWizardDeletionSummary(alreadyMissingOnly)).toMatchObject({
      outcome: 'completed',
      success: false,
      tone: 'warning',
      processed: 1,
    });

    const partialFailed = resolveWizardDeletionSummary(
      resolveDeletionOutcome({
        status: 'failed',
        planId: 'plan-partial-fail',
        deletedDocuments: 1,
        alreadyMissingDocuments: 0,
        deletedGroups: 1,
        errors: [{ groupId: 'g2', code: 'paperless_delete_failed', retryable: false }],
      }),
    );
    expect(partialFailed).toMatchObject({
      outcome: 'failed',
      success: false,
      tone: 'error',
      heading: 'Operation Failed',
      processed: 1,
    });

    const withinGroupPartial = resolveDeletionOutcome({
      status: 'failed',
      planId: 'plan-within-group',
      deletedDocuments: 1,
      alreadyMissingDocuments: 0,
      deletedGroups: 0,
      errors: [{ groupId: 'g1', code: 'paperless_delete_failed', retryable: false }],
    });
    expect(withinGroupPartial.deletionRun).toEqual({
      planId: 'plan-within-group',
      documentsDeleted: 1,
      groupCount: 1,
    });
  });

  it('reports partial and interrupted restore outcomes separately', () => {
    const completed = resolveRestoreOutcome({
      status: 'completed',
      restored: 2,
      notRestorable: 1,
    });
    expect(completed).toMatchObject({
      outcome: 'completed',
      ok: true,
      tone: 'warning',
      message: 'Restored 2 documents. 1 not restorable.',
    });

    const cancelled = resolveRestoreOutcome({ status: 'cancelled', restored: 1 });
    expect(cancelled).toMatchObject({ outcome: 'cancelled', ok: false, tone: 'warning' });

    const failed = resolveRestoreOutcome({ status: 'failed', restored: 1 });
    expect(failed).toMatchObject({ outcome: 'failed', ok: false, tone: 'error' });

    const disconnected = restoreDisconnectedOutcome();
    expect(disconnected).toMatchObject({ outcome: 'disconnected', ok: false, tone: 'warning' });
    expect(disconnected.message.toLowerCase()).not.toContain('failed');
  });

  it('reports success for a full restore', () => {
    expect(
      resolveRestoreOutcome({ status: 'completed', restored: 2, notRestorable: 0 }),
    ).toMatchObject({ outcome: 'completed', ok: true, tone: 'success' });
  });

  it.each([0, 2])('warns when nothing was restored and %i were not restorable', (notRestorable) => {
    expect(
      resolveRestoreOutcome({
        status: 'completed',
        restored: 0,
        alreadyRestored: 0,
        notRestorable,
      }),
    ).toMatchObject({ outcome: 'completed', ok: true, tone: 'warning' });
  });

  it('reports already-restored documents separately from missing ones on retried restore', () => {
    const allAlreadyRestored = resolveRestoreOutcome({
      status: 'completed',
      restored: 0,
      alreadyRestored: 1,
      notRestorable: 0,
    } as JobCompletion);
    expect(allAlreadyRestored).toMatchObject({
      outcome: 'completed',
      ok: true,
      tone: 'success',
    });
    expect(allAlreadyRestored.message).toContain('1 document already restored');
    expect(allAlreadyRestored.message).not.toContain('no longer in the recycle bin');
    expect(allAlreadyRestored.message).not.toContain('not restorable');

    const alreadyAndMissing = resolveRestoreOutcome({
      status: 'completed',
      restored: 0,
      alreadyRestored: 2,
      notRestorable: 1,
    } as JobCompletion);
    expect(alreadyAndMissing).toMatchObject({
      outcome: 'completed',
      ok: true,
      tone: 'warning',
    });
    expect(alreadyAndMissing.message).toContain('2 documents already restored');
    expect(alreadyAndMissing.message).toContain('1 not restorable');

    const mixedRestore = resolveRestoreOutcome({
      status: 'completed',
      restored: 1,
      alreadyRestored: 2,
      notRestorable: 1,
    } as JobCompletion);
    expect(mixedRestore).toMatchObject({
      outcome: 'completed',
      ok: true,
      tone: 'warning',
    });
    expect(mixedRestore.message).toContain('Restored 1 document');
    expect(mixedRestore.message).toContain('2 already restored');
    expect(mixedRestore.message).toContain('1 not restorable');
  });

  it('reports AI processing completion only on completed status and hides raw worker errors', () => {
    expect(resolveAiProcessingOutcome({ status: 'completed' })).toMatchObject({
      outcome: 'completed',
      progress: 1,
      message: 'Processing complete',
      error: null,
      showResumeHint: false,
    });

    expect(resolveAiProcessingOutcome({ status: 'cancelled' })).toMatchObject({
      outcome: 'cancelled',
      error: null,
      showResumeHint: true,
    });

    const failed = resolveAiProcessingOutcome({
      status: 'failed',
      errorMessage: 'RAW_PRIVATE_WORKER_STACK_TRACE',
    });
    expect(failed.outcome).toBe('failed');
    expect(failed.error).toBe('Processing failed. Check Jobs for details.');
    expect(failed.error).not.toContain('RAW_PRIVATE_WORKER_STACK_TRACE');

    // Unknown/unexpected status never reports success
    expect(resolveAiProcessingOutcome({ status: 'paused' }).outcome).toBe('failed');
  });

  it('reports AI apply success only on completed status without treating cancelled as success', () => {
    expect(
      resolveAiMutationOutcome('apply', {
        status: 'completed',
        applied: 2,
        failed: 0,
        conflicts: 0,
      }),
    ).toEqual({
      outcome: 'completed',
      toastType: 'success',
      message: 'Applied 2 results',
      clearSelection: true,
    });

    expect(
      resolveAiMutationOutcome('apply', {
        status: 'completed',
        applied: 1,
        failed: 1,
        conflicts: 0,
      }),
    ).toEqual({
      outcome: 'completed',
      toastType: 'warning',
      message: 'Bulk apply: 1 succeeded, 1 failed',
      clearSelection: true,
    });

    expect(
      resolveAiMutationOutcome('apply', {
        status: 'cancelled',
        applied: 0,
        failed: 0,
      }),
    ).toEqual({
      outcome: 'cancelled',
      toastType: 'warning',
      message: 'Bulk apply was cancelled',
      clearSelection: false,
    });

    expect(resolveAiMutationOutcome('apply', { status: 'failed' })).toEqual({
      outcome: 'failed',
      toastType: 'error',
      message: 'Bulk apply failed',
      clearSelection: false,
    });
  });
});

describe('cancellation OK check and revert wording (AC3)', () => {
  it('cancelJobRequest reports success only after an OK HTTP response', async () => {
    const okFetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ data: { jobId: 'job-1', status: 'cancelled' } }, 200));
    await expect(cancelJobRequest('job-1', okFetcher)).resolves.toEqual({ ok: true });
    expect(okFetcher).toHaveBeenCalledWith('/api/v1/jobs/job-1/cancel', { method: 'POST' });

    const conflictFetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse({ error: { code: 'CONFLICT', message: 'Job is already terminal' } }, 409),
      );
    await expect(cancelJobRequest('job-1', conflictFetcher)).resolves.toEqual({
      ok: false,
      message: 'Job is already terminal',
    });

    const serverErrorFetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('Internal Server Error', { status: 500 }));
    await expect(cancelJobRequest('job-1', serverErrorFetcher)).resolves.toEqual({
      ok: false,
      message: 'Failed to cancel job',
    });

    const networkErrorFetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(cancelJobRequest('job-1', networkErrorFetcher)).resolves.toEqual({
      ok: false,
      message: 'Failed to cancel job',
    });
  });

  it.each(['pause', 'resume', 'retry', 'dismiss'] as const)(
    'runJobControlRequest(%s) reports success only on OK and surfaces safe errors on failure',
    async (action) => {
      const okFetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          jsonResponse({ data: { jobId: 'key-1' } }, action === 'retry' ? 202 : 200),
        );
      await expect(runJobControlRequest('key-1', action, okFetcher)).resolves.toEqual({ ok: true });
      expect(okFetcher).toHaveBeenCalledWith(`/api/v1/jobs/key-1/${action}`, { method: 'POST' });

      const conflictFetcher = vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse(
          {
            error: {
              code: 'CONFLICT',
              message: 'The request conflicts with the current state',
            },
          },
          409,
        ),
      );
      await expect(runJobControlRequest('key-1', action, conflictFetcher)).resolves.toEqual({
        ok: false,
        message: 'The request conflicts with the current state',
      });

      const plainErrorFetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response('Bad Gateway', { status: 502 }));
      await expect(runJobControlRequest('key-1', action, plainErrorFetcher)).resolves.toEqual({
        ok: false,
        message: `Failed to ${action} job`,
      });
    },
  );

  it('uses revert wording across progress, completion, cancellation, failure, and disconnect', () => {
    const copy = aiMutationCopy('revert');
    expect(copy.heading).toBe('Reverting changes...');
    expect(copy.initialMessage).toBe('Reverting changes...');
    expect(copy.fallbackMessage).toBe('Reverting...');
    expect(copy.disconnectedMessage.toLowerCase()).toContain('reverting');
    expect(copy.disconnectedMessage.toLowerCase()).not.toContain('apply');

    const completed = resolveAiMutationOutcome('revert', {
      status: 'completed',
      applied: 1,
      failed: 0,
      conflicts: 0,
    });
    expect(completed).toEqual({
      outcome: 'completed',
      toastType: 'success',
      message: 'Reverted 1 result',
      clearSelection: false,
    });

    const partial = resolveAiMutationOutcome('revert', {
      status: 'completed',
      applied: 1,
      conflicts: 1,
      failed: 0,
    });
    expect(partial).toEqual({
      outcome: 'completed',
      toastType: 'warning',
      message: 'Revert: 1 reverted, 1 conflicts',
      clearSelection: false,
    });

    const cancelled = resolveAiMutationOutcome('revert', { status: 'cancelled' });
    expect(cancelled).toEqual({
      outcome: 'cancelled',
      toastType: 'warning',
      message: 'Revert was cancelled',
      clearSelection: false,
    });

    const failed = resolveAiMutationOutcome('revert', { status: 'failed' });
    expect(failed).toEqual({
      outcome: 'failed',
      toastType: 'error',
      message: 'Revert failed',
      clearSelection: false,
    });
  });
});
