export type JobFailureCategory =
  | 'read_only'
  | 'auth'
  | 'rate_limit'
  | 'connection'
  | 'configuration'
  | 'conflict'
  | 'worker_crash'
  | 'retries_exhausted'
  | 'unknown';

export interface JobFailureSummary {
  category: JobFailureCategory;
  summary: string;
}

export interface JobControlPolicy {
  readOnly?: boolean;
  aiEnabled?: boolean;
}

export type JobRetryPolicyRejection = 'read_only' | 'ai_disabled';

export interface JobControls {
  canCancel: boolean;
  canPause: boolean;
  canResume: boolean;
  canRetry: boolean;
  canDismiss: boolean;
}

export interface JobControlCandidate {
  type: string;
  status: string | null;
  terminalReason: string | null;
  dispatchIntentStatus: string | null;
}

export const PAPERLESS_WRITING_JOB_TYPES: ReadonlySet<string> = new Set([
  'batch_operation',
  'duplicate_restore',
  'ai_apply',
  'ai_revert',
]);

export const AI_JOB_TYPES: ReadonlySet<string> = new Set([
  'ai_processing',
  'ai_apply',
  'ai_revert',
  'custom_field_discovery',
]);

export const RETRYABLE_JOB_TYPES: ReadonlySet<string> = new Set([
  'sync',
  'analysis',
  'batch_operation',
  'duplicate_restore',
  'ai_processing',
  'ai_apply',
  'ai_revert',
  'custom_field_discovery',
]);

const PUBLIC_HISTORY_KEY_PATTERN = /^[A-Za-z0-9_-]{32}$/;

const SAFE_FAILURE_SUMMARIES: Record<JobFailureCategory, string> = {
  read_only: 'Blocked because Paperless read-only mode is enabled.',
  auth: 'Authentication or credentials error.',
  rate_limit: 'Rate limit, quota, or budget exceeded.',
  connection: 'Connection or upstream service error.',
  configuration: 'Configuration error.',
  conflict: 'Job precondition or review plan is no longer valid.',
  worker_crash: 'Background worker stopped unexpectedly.',
  retries_exhausted: 'Failed after automatic retries were exhausted.',
  unknown: 'Job failed. Check server logs for details.',
};

const CONNECTION_RETRIES_EXHAUSTED_SUMMARY =
  'Connection or upstream service error; automatic retries exhausted.';

export function isPublicHistoryKey(value: string): boolean {
  return PUBLIC_HISTORY_KEY_PATTERN.test(value);
}

/**
 * Map a failed job's stored error metadata into a closed, safe summary.
 * Never copies raw worker error text, stack traces, paths, URLs, or secrets.
 */
export function summarizeJobFailure(
  status: string | null | undefined,
  errorMessage: string | null | undefined,
  terminalReason?: string | null,
): JobFailureSummary | null {
  if (status !== 'failed') return null;

  const message = errorMessage ?? '';
  const reason = terminalReason ?? '';

  if (/read[- ]?only/i.test(message)) {
    return { category: 'read_only', summary: SAFE_FAILURE_SUMMARIES.read_only };
  }
  if (
    /(?:\b401\b|\b403\b|unauthori[sz]ed|forbidden|authentication|invalid api key|no openai api key|\bapi[_ ]?key\b|credentials?)/i.test(
      message,
    )
  ) {
    return { category: 'auth', summary: SAFE_FAILURE_SUMMARIES.auth };
  }
  if (/(?:\b429\b|rate[- ]?limit|too many requests|quota|budget)/i.test(message)) {
    return { category: 'rate_limit', summary: SAFE_FAILURE_SUMMARIES.rate_limit };
  }
  if (
    reason === 'restart_interrupted' ||
    /(?:worker crashed|worker exited|worker aborted|worker script not found|interrupted by application restart)/i.test(
      message,
    )
  ) {
    return { category: 'worker_crash', summary: SAFE_FAILURE_SUMMARIES.worker_crash };
  }
  if (
    /(?:\b5\d\d\b|timeout|timed out|network|econn|enotfound|ehostunreach|socket|fetch failed|connection|provider_unavailable|service unavailable|bad gateway)/i.test(
      message,
    )
  ) {
    return {
      category: 'connection',
      summary:
        reason === 'automated_retry_exhausted'
          ? CONNECTION_RETRIES_EXHAUSTED_SUMMARY
          : SAFE_FAILURE_SUMMARIES.connection,
    };
  }
  if (
    /(?:not configured|not enabled|pricing|configuration|sdk not installed|unknown.*model|invalid.*config)/i.test(
      message,
    )
  ) {
    return { category: 'configuration', summary: SAFE_FAILURE_SUMMARIES.configuration };
  }
  if (
    /(?:expired|consumed|claimed|operation_mismatch|\blease\b|conflict|reviewed plan|deletion plan|task data)/i.test(
      message,
    )
  ) {
    return { category: 'conflict', summary: SAFE_FAILURE_SUMMARIES.conflict };
  }
  if (reason === 'automated_retry_exhausted') {
    return {
      category: 'retries_exhausted',
      summary: SAFE_FAILURE_SUMMARIES.retries_exhausted,
    };
  }
  return { category: 'unknown', summary: SAFE_FAILURE_SUMMARIES.unknown };
}

export function getJobRetryPolicyRejection(
  type: string,
  policy: JobControlPolicy = {},
): JobRetryPolicyRejection | null {
  if (policy.readOnly && PAPERLESS_WRITING_JOB_TYPES.has(type)) {
    return 'read_only';
  }
  if (policy.aiEnabled === false && AI_JOB_TYPES.has(type)) {
    return 'ai_disabled';
  }
  return null;
}

/**
 * Determine which job control actions the server endpoints accept for a job row.
 * Mirrors cancel, pause, resume, retry, and dismiss server preconditions.
 */
export function getJobControls(
  candidate: JobControlCandidate,
  policy: JobControlPolicy = {},
): JobControls {
  const { status, type, terminalReason, dispatchIntentStatus } = candidate;
  const canCancel = status === 'pending' || status === 'running' || status === 'paused';
  const canPause = status === 'running';
  const canResume = status === 'paused';
  const retryAllowedByIntent =
    dispatchIntentStatus === null || dispatchIntentStatus === 'dead_letter';
  const canRetry =
    status === 'failed' &&
    Boolean(terminalReason) &&
    RETRYABLE_JOB_TYPES.has(type) &&
    retryAllowedByIntent &&
    getJobRetryPolicyRejection(type, policy) === null;
  const canDismiss = dispatchIntentStatus === 'dead_letter';

  return {
    canCancel,
    canPause,
    canResume,
    canRetry,
    canDismiss,
  };
}
