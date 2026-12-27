import { browser } from '$app/env';

export type JobTerminalStatus = 'completed' | 'failed' | 'cancelled';
export type JobActiveStatus = 'pending' | 'running' | 'paused';
export type SSEConnectionState = 'live' | 'reconnecting' | 'disconnected';

const TERMINAL_STATUSES = new Set<string>(['completed', 'failed', 'cancelled']);
const ACTIVE_STATUSES = new Set<string>(['pending', 'running', 'paused']);

const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_RETRY_CAP_MS = 8_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

export interface JobCompletion {
  status: string;
  progress?: number;
  phaseProgress?: number;
  message?: string;
  errorMessage?: string | null;
  result?: unknown;
  planId?: string;
  deletedDocuments?: number;
  alreadyMissingDocuments?: number;
  deletedGroups?: number;
  restored?: number;
  alreadyRestored?: number;
  notRestorable?: number;
  applied?: number;
  failed?: number;
  conflicts?: number | ReadonlyArray<{ groupId: string; reason: 'missing' | 'changed' }>;
  errors?: ReadonlyArray<{ groupId: string; code: string; retryable: boolean }>;
}

export interface SSEDisconnectDetail {
  attempts: number;
  lastError?: Event;
}

export interface SSECallbacks {
  onProgress?: (data: {
    progress: number;
    phaseProgress?: number;
    message?: string;
    status?: string;
  }) => void;
  onComplete?: (data: JobCompletion) => void;
  /**
   * Called when stream recovery exhausts retries without the job reaching a terminal state.
   * Connection loss is distinct from server job failure.
   */
  onDisconnect?: (detail: SSEDisconnectDetail) => void;
  /**
   * Raw error hook used when `reconnect: false`, or as a fallback when `onDisconnect` is omitted
   * and connection recovery is exhausted.
   */
  onError?: (error: Event) => void;
  onConnectionStateChange?: (state: SSEConnectionState) => void;
  onDiagnostic?: (diagnostic: {
    code: 'malformed_event';
    message: 'Received an invalid activity update.';
  }) => void;
}

export interface ConnectJobSSEOptions {
  /**
   * When true (default), transient stream errors probe `GET /api/v1/jobs/<jobId>` and reconnect
   * with bounded exponential backoff while the job remains active. Set to false when a caller
   * (such as ActivityStore) manages its own recovery loop.
   */
  reconnect?: boolean;
  maxReconnectAttempts?: number;
  retryBaseMs?: number;
  retryCapMs?: number;
  /** Per-attempt timeout in ms covering status probe fetch and JSON body parsing. Defaults to 10s. */
  probeTimeoutMs?: number;
}

export interface JobStatusSnapshot {
  status: string;
  progress?: number | null;
  phaseProgress?: number | null;
  progressMessage?: string | null;
  errorMessage?: string | null;
  resultJson?: string | null;
}

export function isTerminalJobStatus(status: unknown): status is JobTerminalStatus {
  return typeof status === 'string' && TERMINAL_STATUSES.has(status);
}

function isActiveJobStatus(status: unknown): status is JobActiveStatus {
  return typeof status === 'string' && ACTIVE_STATUSES.has(status);
}

function parseResultJson(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function completionFromJobSnapshot(snapshot: JobStatusSnapshot): JobCompletion {
  return {
    ...parseResultJson(snapshot.resultJson),
    status: snapshot.status,
    ...(snapshot.progress != null ? { progress: snapshot.progress } : {}),
    ...(snapshot.phaseProgress != null ? { phaseProgress: snapshot.phaseProgress } : {}),
    ...(snapshot.progressMessage != null ? { message: snapshot.progressMessage } : {}),
    ...(snapshot.errorMessage !== undefined ? { errorMessage: snapshot.errorMessage } : {}),
  };
}

function retryDelay(attempt: number, baseMs: number, capMs: number): number {
  const capped = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.round(capped * (0.8 + Math.random() * 0.4));
}

function extractSnapshot(payload: unknown): JobStatusSnapshot | null {
  if (payload === null || typeof payload !== 'object') return null;
  const data = (payload as { data?: unknown }).data;
  if (data === null || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  if (typeof record.status !== 'string') return null;
  return {
    status: record.status,
    progress: typeof record.progress === 'number' ? record.progress : null,
    phaseProgress: typeof record.phaseProgress === 'number' ? record.phaseProgress : null,
    progressMessage: typeof record.progressMessage === 'string' ? record.progressMessage : null,
    errorMessage:
      typeof record.errorMessage === 'string' || record.errorMessage === null
        ? record.errorMessage
        : undefined,
    resultJson: typeof record.resultJson === 'string' ? record.resultJson : null,
  };
}

export function connectJobSSE(
  jobId: string,
  callbacks: SSECallbacks,
  options: ConnectJobSSEOptions = {},
): { close: () => void } {
  if (!browser) {
    return { close: () => {} };
  }

  const reconnect = options.reconnect ?? true;
  const maxReconnectAttempts = Math.max(
    0,
    options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS,
  );
  const retryBaseMs = Math.max(1, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
  const retryCapMs = Math.max(retryBaseMs, options.retryCapMs ?? DEFAULT_RETRY_CAP_MS);
  const probeTimeoutMs = Math.max(1, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const encodedJobId = encodeURIComponent(jobId);

  let closed = false;
  let settled = false;
  let recovering = false;
  let attempts = 0;
  let connectionState: SSEConnectionState = 'live';
  let activeSource: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let probeController: AbortController | null = null;

  function setConnectionState(next: SSEConnectionState): void {
    if (connectionState === next) return;
    connectionState = next;
    callbacks.onConnectionStateChange?.(next);
  }

  function clearRetryTimer(): void {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  function abortProbe(): void {
    if (probeController) {
      probeController.abort();
      probeController = null;
    }
  }

  function closeActiveSource(): void {
    if (activeSource) {
      activeSource.close();
      activeSource = null;
    }
  }

  function cleanup(): void {
    clearRetryTimer();
    abortProbe();
    closeActiveSource();
  }

  function finishWithCompletion(data: JobCompletion): void {
    if (closed || settled) return;
    settled = true;
    cleanup();
    callbacks.onComplete?.(data);
  }

  function finishWithDisconnect(lastError?: Event): void {
    if (closed || settled) return;
    settled = true;
    cleanup();
    setConnectionState('disconnected');
    if (callbacks.onDisconnect) {
      callbacks.onDisconnect({ attempts, lastError });
    } else if (lastError) {
      callbacks.onError?.(lastError);
    }
  }

  async function probeJobStatus(): Promise<JobStatusSnapshot | null> {
    abortProbe();
    const controller = new AbortController();
    probeController = controller;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const cancelPromise = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      controller.signal.addEventListener('abort', onAbort, { once: true });
      timeoutId = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, probeTimeoutMs);
    });

    const requestPromise = (async (): Promise<JobStatusSnapshot | null> => {
      try {
        const response = await fetch(`/api/v1/jobs/${encodedJobId}`, {
          signal: controller.signal,
        });
        if (!response.ok || controller.signal.aborted) return null;
        const payload: unknown = await response.json();
        if (controller.signal.aborted) return null;
        return extractSnapshot(payload);
      } catch {
        return null;
      }
    })();

    try {
      return await Promise.race([requestPromise, cancelPromise]);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      if (onAbort) {
        controller.signal.removeEventListener('abort', onAbort);
      }
      if (probeController === controller) {
        probeController = null;
      }
    }
  }

  async function recover(errorEvent?: Event): Promise<void> {
    if (closed || settled || recovering) return;
    recovering = true;
    closeActiveSource();

    const snapshot = await probeJobStatus();
    if (closed || settled) {
      recovering = false;
      return;
    }

    if (snapshot && isTerminalJobStatus(snapshot.status)) {
      recovering = false;
      finishWithCompletion(completionFromJobSnapshot(snapshot));
      return;
    }

    if (snapshot && isActiveJobStatus(snapshot.status) && typeof snapshot.progress === 'number') {
      callbacks.onProgress?.({
        progress: snapshot.progress,
        ...(snapshot.phaseProgress != null ? { phaseProgress: snapshot.phaseProgress } : {}),
        ...(snapshot.progressMessage != null ? { message: snapshot.progressMessage } : {}),
        status: snapshot.status,
      });
    }

    if (attempts >= maxReconnectAttempts) {
      recovering = false;
      finishWithDisconnect(errorEvent);
      return;
    }

    const delay = retryDelay(attempts, retryBaseMs, retryCapMs);
    attempts += 1;
    setConnectionState('reconnecting');
    recovering = false;

    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!closed && !settled) {
        openStream();
      }
    }, delay);
  }

  function openStream(): void {
    if (closed || settled) return;
    closeActiveSource();

    const source = new EventSource(`/api/v1/jobs/${encodedJobId}/progress`);
    activeSource = source;

    source.addEventListener('progress', (event) => {
      if (closed || settled || activeSource !== source) return;
      try {
        const data = JSON.parse(event.data);
        attempts = 0;
        setConnectionState('live');
        if (isTerminalJobStatus(data?.status)) {
          if (reconnect) {
            void recover();
          } else {
            finishWithCompletion(data as JobCompletion);
          }
          return;
        }
        callbacks.onProgress?.(data);
      } catch {
        callbacks.onDiagnostic?.({
          code: 'malformed_event',
          message: 'Received an invalid activity update.',
        });
      }
    });

    source.addEventListener('complete', (event) => {
      if (closed || settled || activeSource !== source) return;
      try {
        const data = JSON.parse(event.data) as JobCompletion;
        finishWithCompletion(data);
      } catch {
        callbacks.onDiagnostic?.({
          code: 'malformed_event',
          message: 'Received an invalid activity update.',
        });
        if (reconnect) {
          void recover();
        } else {
          closeActiveSource();
        }
      }
    });

    source.onerror = (event) => {
      if (closed || settled || activeSource !== source) return;
      if (!reconnect) {
        settled = true;
        closeActiveSource();
        callbacks.onError?.(event);
        return;
      }
      void recover(event);
    };
  }

  openStream();

  return {
    close: () => {
      closed = true;
      settled = true;
      cleanup();
    },
  };
}
