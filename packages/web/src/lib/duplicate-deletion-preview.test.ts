import { describe, expect, it } from 'vitest';
import {
  formatPlanConflictMessage,
  formatPreviewDate,
  formatRetryableJobConflictMessage,
  getDeletionPreviewRemainingMs,
  isDeletionPreviewExpired,
  isRetryableJobConflict,
} from './duplicate-deletion-preview';

describe('duplicate-deletion-preview helpers', () => {
  it('formats ISO and date strings into stable YYYY-MM-DD labels with null fallbacks', () => {
    expect(formatPreviewDate('2026-07-01T00:00:00Z')).toBe('2026-07-01');
    expect(formatPreviewDate('2026-07-01')).toBe('2026-07-01');
    expect(formatPreviewDate('')).toBeNull();
    expect(formatPreviewDate(null)).toBeNull();
    expect(formatPreviewDate(undefined)).toBeNull();
  });

  it('detects plan expiry cleanly relative to the current clock', () => {
    const nowMs = Date.parse('2026-07-24T12:00:00.000Z');
    expect(getDeletionPreviewRemainingMs('2026-07-24T12:15:00.000Z', nowMs)).toBe(15 * 60 * 1000);
    expect(isDeletionPreviewExpired('2026-07-24T12:15:00.000Z', nowMs)).toBe(false);
    expect(isDeletionPreviewExpired('2026-07-24T12:00:00.000Z', nowMs)).toBe(true);
    expect(isDeletionPreviewExpired('2026-07-24T11:59:59.000Z', nowMs)).toBe(true);
    expect(isDeletionPreviewExpired('not-a-timestamp', nowMs)).toBe(false);
  });

  it('returns clear messages for plan expiry and generic 409 conflicts', () => {
    expect(formatPlanConflictMessage(409, 'Conflict')).toContain('expired or conflicts');
    expect(formatPlanConflictMessage(409, undefined)).toContain('expired or conflicts');
    expect(formatPlanConflictMessage(409, 'Reviewed plan expired')).toBe('Reviewed plan expired');
    expect(formatPlanConflictMessage(500, null)).toContain('Review the selection again');
  });

  it('distinguishes retryable active-job 409 conflicts from stale preview conflicts', () => {
    expect(
      isRetryableJobConflict(409, {
        code: 'JOB_ALREADY_RUNNING',
        message: 'The operation is already running',
        retryable: true,
      }),
    ).toBe(true);
    expect(isRetryableJobConflict(409, { code: 'JOB_ALREADY_RUNNING' })).toBe(true);
    expect(isRetryableJobConflict(409, { code: 'CONFLICT', retryable: true })).toBe(true);
    expect(
      isRetryableJobConflict(409, {
        code: 'CONFLICT',
        message: 'Conflict',
        retryable: false,
      }),
    ).toBe(false);
    expect(isRetryableJobConflict(500, { code: 'JOB_ALREADY_RUNNING', retryable: true })).toBe(
      false,
    );

    expect(formatRetryableJobConflictMessage('The operation is already running')).toContain(
      'already running',
    );
    expect(formatRetryableJobConflictMessage('The operation is already running')).toContain(
      'preview is still valid',
    );
    expect(formatRetryableJobConflictMessage('Restore job active')).toBe('Restore job active');
  });
});
