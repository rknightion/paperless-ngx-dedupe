import { describe, expect, it } from 'vitest';
import {
  getJobControls,
  getJobRetryPolicyRejection,
  isPublicHistoryKey,
  summarizeJobFailure,
} from '../controls.js';

describe('summarizeJobFailure', () => {
  it.each(['pending', 'running', 'paused', 'completed', 'cancelled', null, undefined])(
    'returns null for non-failed status %s',
    (status) => {
      expect(
        summarizeJobFailure(status, 'Paperless API error 503', 'automated_retry_exhausted'),
      ).toBeNull();
    },
  );

  it.each([
    [
      'Paperless mutations are disabled in read-only mode',
      'automated_retry_not_allowed',
      'read_only',
      'Blocked because Paperless read-only mode is enabled.',
    ],
    [
      'OpenAI 401 Unauthorized: Bearer sk-live-secret-12345 at https://api.example.invalid/v1',
      'automated_retry_not_allowed',
      'auth',
      'Authentication or credentials error.',
    ],
    [
      'No OpenAI API key configured (AI_OPENAI_API_KEY)',
      'automated_retry_not_allowed',
      'auth',
      'Authentication or credentials error.',
    ],
    [
      'HTTP 429 Too Many Requests: monthly budget cap exceeded',
      'automated_retry_exhausted',
      'rate_limit',
      'Rate limit, quota, or budget exceeded.',
    ],
    [
      'Worker crashed: RangeError at /app/dist/jobs/workers/sync.js:42:9',
      'automated_retry_not_allowed',
      'worker_crash',
      'Background worker stopped unexpectedly.',
    ],
    [
      'Paperless network timeout connecting to http://upstream.example.invalid:8000/api/documents/',
      'automated_retry_exhausted',
      'connection',
      'Connection or upstream service error; automatic retries exhausted.',
    ],
    [
      'HTTP 502 Bad Gateway from upstream host internal.example.invalid',
      null,
      'connection',
      'Connection or upstream service error.',
    ],
    [
      'Scheduled AI processing is not enabled',
      'automated_retry_not_allowed',
      'configuration',
      'Configuration error.',
    ],
    [
      'Duplicate deletion worker does not own the required operation lease',
      'automated_retry_not_allowed',
      'conflict',
      'Job precondition or review plan is no longer valid.',
    ],
    [
      'opaque-failure-sentinel-without-keywords',
      'automated_retry_exhausted',
      'retries_exhausted',
      'Failed after automatic retries were exhausted.',
    ],
    [
      'private-error-SENTINEL /var/lib/paperless/doc.pdf\n    at worker (/app/src/worker.ts:99:3)',
      null,
      'unknown',
      'Job failed. Check server logs for details.',
    ],
    [null, null, 'unknown', 'Job failed. Check server logs for details.'],
  ] as const)(
    'classifies %s safely as %s without leaking raw worker text',
    (rawError, terminalReason, expectedCategory, expectedSummary) => {
      const result = summarizeJobFailure('failed', rawError, terminalReason);
      expect(result).toEqual({ category: expectedCategory, summary: expectedSummary });
      for (const secret of [
        'sk-live-secret-12345',
        'api.example.invalid',
        'upstream.example.invalid',
        'internal.example.invalid',
        '/app/dist/jobs',
        '/var/lib/paperless',
        'private-error-SENTINEL',
        'opaque-failure-sentinel',
        'RangeError',
      ]) {
        expect(result?.summary).not.toContain(secret);
      }
    },
  );
});

describe('getJobControls', () => {
  it('returns status-valid controls for active and finished non-failed jobs', () => {
    expect(
      getJobControls({
        type: 'sync',
        status: 'pending',
        terminalReason: null,
        dispatchIntentStatus: 'pending',
      }),
    ).toEqual({
      canCancel: true,
      canPause: false,
      canResume: false,
      canRetry: false,
      canDismiss: false,
    });

    expect(
      getJobControls({
        type: 'sync',
        status: 'running',
        terminalReason: null,
        dispatchIntentStatus: 'dispatched',
      }),
    ).toEqual({
      canCancel: true,
      canPause: true,
      canResume: false,
      canRetry: false,
      canDismiss: false,
    });

    expect(
      getJobControls({
        type: 'sync',
        status: 'paused',
        terminalReason: null,
        dispatchIntentStatus: 'dispatched',
      }),
    ).toEqual({
      canCancel: true,
      canPause: false,
      canResume: true,
      canRetry: false,
      canDismiss: false,
    });

    for (const status of ['completed', 'cancelled']) {
      expect(
        getJobControls({
          type: 'sync',
          status,
          terminalReason: null,
          dispatchIntentStatus: null,
        }),
      ).toEqual({
        canCancel: false,
        canPause: false,
        canResume: false,
        canRetry: false,
        canDismiss: false,
      });
    }
  });

  it('enables retry and dismiss only when server dead-letter preconditions hold', () => {
    // Non-dead-letter failed job (no terminalReason)
    expect(
      getJobControls({
        type: 'sync',
        status: 'failed',
        terminalReason: null,
        dispatchIntentStatus: null,
      }),
    ).toEqual({
      canCancel: false,
      canPause: false,
      canResume: false,
      canRetry: false,
      canDismiss: false,
    });

    // Dead-letter failed job
    expect(
      getJobControls({
        type: 'sync',
        status: 'failed',
        terminalReason: 'automated_retry_exhausted',
        dispatchIntentStatus: 'dead_letter',
      }),
    ).toEqual({
      canCancel: false,
      canPause: false,
      canResume: false,
      canRetry: true,
      canDismiss: true,
    });

    // Dismissed dead-letter job (intent cancelled)
    expect(
      getJobControls({
        type: 'sync',
        status: 'failed',
        terminalReason: 'automated_retry_exhausted',
        dispatchIntentStatus: 'cancelled',
      }),
    ).toEqual({
      canCancel: false,
      canPause: false,
      canResume: false,
      canRetry: false,
      canDismiss: false,
    });

    // Legacy uppercase/unknown job type is not retryable
    expect(
      getJobControls({
        type: 'SYNC',
        status: 'failed',
        terminalReason: 'automated_retry_exhausted',
        dispatchIntentStatus: 'dead_letter',
      }),
    ).toEqual({
      canCancel: false,
      canPause: false,
      canResume: false,
      canRetry: false,
      canDismiss: true,
    });
  });

  it('respects readOnly and aiEnabled policy guards for retry', () => {
    for (const type of ['batch_operation', 'duplicate_restore', 'ai_apply', 'ai_revert']) {
      expect(getJobRetryPolicyRejection(type, { readOnly: true, aiEnabled: true })).toBe(
        'read_only',
      );
      expect(
        getJobControls(
          {
            type,
            status: 'failed',
            terminalReason: 'automated_retry_not_allowed',
            dispatchIntentStatus: 'dead_letter',
          },
          { readOnly: true, aiEnabled: true },
        ),
      ).toMatchObject({ canRetry: false, canDismiss: true });
    }

    for (const type of ['ai_processing', 'ai_apply', 'ai_revert', 'custom_field_discovery']) {
      expect(getJobRetryPolicyRejection(type, { readOnly: false, aiEnabled: false })).toBe(
        'ai_disabled',
      );
      expect(
        getJobControls(
          {
            type,
            status: 'failed',
            terminalReason: 'automated_retry_not_allowed',
            dispatchIntentStatus: 'dead_letter',
          },
          { readOnly: false, aiEnabled: false },
        ),
      ).toMatchObject({ canRetry: false, canDismiss: true });
    }

    // Read-only mode still allows retrying read-only sync/analysis jobs
    expect(
      getJobControls(
        {
          type: 'analysis',
          status: 'failed',
          terminalReason: 'automated_retry_exhausted',
          dispatchIntentStatus: 'dead_letter',
        },
        { readOnly: true, aiEnabled: false },
      ),
    ).toMatchObject({ canRetry: true, canDismiss: true });
  });
});

describe('isPublicHistoryKey', () => {
  it('accepts 32-character base64url keys and rejects other identifiers', () => {
    expect(isPublicHistoryKey('0123456789abcdef0123456789ABCDEF')).toBe(true);
    expect(isPublicHistoryKey('abc_-0123456789abcdef01234567890')).toBe(true);
    expect(isPublicHistoryKey('job-1')).toBe(false);
    expect(isPublicHistoryKey('short')).toBe(false);
    expect(isPublicHistoryKey('a'.repeat(33))).toBe(false);
    expect(isPublicHistoryKey('invalid key with spaces 12345678')).toBe(false);
  });
});
