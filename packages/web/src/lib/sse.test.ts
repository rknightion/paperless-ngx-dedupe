import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ browser: true }));

import { connectJobSSE, type JobCompletion } from './sse';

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

describe('connectJobSSE stream recovery', () => {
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

  it('recovers from a transient drop by checking job status and reconnecting until completion', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          id: 'job-recover',
          status: 'running',
          progress: 0.4,
          progressMessage: 'Still running on server',
        },
      }),
    );

    const progressUpdates: Array<{ progress: number; message?: string }> = [];
    const completions: JobCompletion[] = [];
    const errors: Event[] = [];

    connectJobSSE('job-recover', {
      onProgress: (data) => progressUpdates.push(data),
      onComplete: (data) => completions.push(data),
      onError: (event) => errors.push(event),
    });

    expect(FakeEventSource.instances).toHaveLength(1);
    FakeEventSource.instances[0].triggerError();

    // Wait for status probe and scheduled reconnect
    await vi.advanceTimersByTimeAsync(15_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/v1/jobs/job-recover');
    expect(errors).toHaveLength(0);
    expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(2);

    const reconnected = FakeEventSource.instances.at(-1)!;
    reconnected.emit('complete', {
      status: 'completed',
      progress: 1,
      planId: 'plan-1',
      deletedDocuments: 2,
      deletedGroups: 1,
    });

    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({
      status: 'completed',
      planId: 'plan-1',
      deletedDocuments: 2,
      deletedGroups: 1,
    });
    expect(errors).toHaveLength(0);
    expect(progressUpdates.some((update) => update.progress === 0.4)).toBe(true);
  });

  it.each([
    {
      label: 'completed with resultJson payload',
      snapshot: {
        id: 'job-done',
        status: 'completed',
        progress: 1,
        progressMessage: 'Deleted 3 documents',
        resultJson: JSON.stringify({
          planId: 'plan-done',
          deletedDocuments: 3,
          alreadyMissingDocuments: 1,
          deletedGroups: 2,
        }),
      },
      expected: {
        status: 'completed',
        progress: 1,
        message: 'Deleted 3 documents',
        planId: 'plan-done',
        deletedDocuments: 3,
        alreadyMissingDocuments: 1,
        deletedGroups: 2,
      },
    },
    {
      label: 'failed terminal status',
      snapshot: {
        id: 'job-failed',
        status: 'failed',
        progress: 0.5,
        progressMessage: 'Batch failed',
        errorMessage: 'Upstream error',
      },
      expected: {
        status: 'failed',
        progress: 0.5,
        message: 'Batch failed',
      },
    },
    {
      label: 'cancelled terminal status',
      snapshot: {
        id: 'job-cancelled',
        status: 'cancelled',
        progress: 0.25,
        progressMessage: 'Cancelled by user',
      },
      expected: {
        status: 'cancelled',
        progress: 0.25,
        message: 'Cancelled by user',
      },
    },
  ])(
    'delivers real terminal state from status probe after drop ($label)',
    async ({ snapshot, expected }) => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: snapshot }));

      const completions: JobCompletion[] = [];
      const errors: Event[] = [];

      connectJobSSE(snapshot.id, {
        onComplete: (data) => completions.push(data),
        onError: (event) => errors.push(event),
      });

      FakeEventSource.instances[0].triggerError();
      await vi.advanceTimersByTimeAsync(0);

      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject(expected);
      expect(errors).toHaveLength(0);
      // Should not reopen another EventSource once terminal state is delivered
      await vi.advanceTimersByTimeAsync(15_000);
      expect(FakeEventSource.instances).toHaveLength(1);
    },
  );

  it('exhausts bounded retries before reporting connection loss and stops retrying', async () => {
    fetchMock.mockRejectedValue(new TypeError('network down'));

    const completions: JobCompletion[] = [];
    const errors: Event[] = [];

    connectJobSSE('job-offline', {
      onComplete: (data) => completions.push(data),
      onError: (event) => errors.push(event),
    });

    // First drop must not immediately report failure/disconnect
    FakeEventSource.instances[0].triggerError();
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(0);

    // Trigger repeated drops on every reconnect until retry budget is exhausted
    for (let step = 0; step < 12; step += 1) {
      await vi.advanceTimersByTimeAsync(15_000);
      const latest = FakeEventSource.instances.at(-1);
      if (latest && !latest.closed) {
        latest.triggerError();
        await vi.advanceTimersByTimeAsync(0);
      }
    }

    expect(completions).toHaveLength(0);
    expect(errors).toHaveLength(1);
    const totalAttempts = FakeEventSource.instances.length;
    expect(totalAttempts).toBeGreaterThan(1);
    expect(totalAttempts).toBeLessThanOrEqual(8);

    // No further retries after exhaustion
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeEventSource.instances).toHaveLength(totalAttempts);
  });

  it('cancels pending reconnect timers when close() is called', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        data: { id: 'job-close', status: 'running', progress: 0.2 },
      }),
    );

    const errors: Event[] = [];
    const handle = connectJobSSE('job-close', {
      onError: (event) => errors.push(event),
    });

    FakeEventSource.instances[0].triggerError();
    await vi.advanceTimersByTimeAsync(0);
    handle.close();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].closed).toBe(true);
    expect(errors).toHaveLength(0);
  });

  it('times out a stalled status probe fetch and advances recovery to reconnect and complete', async () => {
    let observedSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_input, init) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });

    const completions: JobCompletion[] = [];
    const disconnects: Array<{ attempts: number }> = [];

    connectJobSSE(
      'job-stalled-fetch',
      {
        onComplete: (data) => completions.push(data),
        onDisconnect: (detail) => disconnects.push(detail),
      },
      { maxReconnectAttempts: 2, retryBaseMs: 100, retryCapMs: 200, probeTimeoutMs: 500 },
    );

    FakeEventSource.instances[0].triggerError();
    await vi.advanceTimersByTimeAsync(400);
    expect(observedSignal?.aborted).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);

    // Probe timeout fires at 500ms, aborts fetch, and schedules reconnect (~100ms)
    await vi.advanceTimersByTimeAsync(300);
    expect(observedSignal?.aborted).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(disconnects).toHaveLength(0);

    FakeEventSource.instances[1].emit('complete', { status: 'completed', progress: 1 });
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({ status: 'completed', progress: 1 });
  });

  it('times out a stalled probe JSON body and exhausts retries to onDisconnect', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    fetchMock.mockImplementation((_input, init) => {
      signals.push(init?.signal ?? undefined);
      return Promise.resolve({
        ok: true,
        json: () => new Promise<unknown>(() => {}),
      } as unknown as Response);
    });

    const disconnects: Array<{ attempts: number }> = [];
    const completions: JobCompletion[] = [];

    connectJobSSE(
      'job-stalled-body',
      {
        onComplete: (data) => completions.push(data),
        onDisconnect: (detail) => disconnects.push(detail),
      },
      { maxReconnectAttempts: 1, retryBaseMs: 100, retryCapMs: 100, probeTimeoutMs: 500 },
    );

    // First drop -> stalled json() times out at 500ms -> reconnects after ~100ms
    FakeEventSource.instances[0].triggerError();
    await vi.advanceTimersByTimeAsync(700);
    expect(signals[0]?.aborted).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(disconnects).toHaveLength(0);

    // Second drop -> stalled json() times out at 500ms -> retry budget exhausted -> onDisconnect
    FakeEventSource.instances[1].triggerError();
    await vi.advanceTimersByTimeAsync(600);
    expect(signals[1]?.aborted).toBe(true);
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]?.attempts).toBe(1);
    expect(completions).toHaveLength(0);
  });

  it('aborts a stalled status probe cleanly when close() is called', async () => {
    let observedSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_input, init) => {
      observedSignal = init?.signal ?? undefined;
      return Promise.resolve({
        ok: true,
        json: () => new Promise<unknown>(() => {}),
      } as unknown as Response);
    });

    const disconnects: Array<{ attempts: number }> = [];
    const handle = connectJobSSE(
      'job-close-stalled',
      {
        onDisconnect: (detail) => disconnects.push(detail),
      },
      { maxReconnectAttempts: 2, retryBaseMs: 100, retryCapMs: 100, probeTimeoutMs: 500 },
    );

    FakeEventSource.instances[0].triggerError();
    await vi.advanceTimersByTimeAsync(50);
    handle.close();

    expect(observedSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(disconnects).toHaveLength(0);
  });
});
