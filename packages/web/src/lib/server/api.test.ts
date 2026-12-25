import { describe, expect, it } from 'vitest';
import { apiError, ErrorCode } from './api.js';

describe('apiError', () => {
  it('returns a non-retryable read-only refusal with a clear safe message', async () => {
    const response = apiError(ErrorCode.READ_ONLY, {
      operation: 'update_paperless',
      retryable: false,
    });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: 'READ_ONLY',
        message: 'Paperless mutations are disabled in read-only mode',
        operation: 'update_paperless',
        retryable: false,
      },
    });
  });

  it('returns a typed retryable unavailable envelope during shutdown', async () => {
    const response = apiError(
      ErrorCode.SERVICE_UNAVAILABLE,
      { operation: 'manual_sync', retryable: true },
      503,
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        operation: 'manual_sync',
        message: 'The upstream service is unavailable',
        retryable: true,
      },
    });
  });

  it('emits only a safe envelope and sanitized validation issues', async () => {
    const response = apiError(
      ErrorCode.VALIDATION_FAILED,
      {
        validationIssues: [
          {
            path: ['databasePassword'],
            message: 'clientSecret must not equal super-secret',
            technical: { accessToken: 'also-secret' },
          },
        ],
        secrets: ['super-secret', 'also-secret'],
        correlationId: 'unsafe correlation id',
      },
      400,
    );

    const payload = await response.json();

    expect(payload).toEqual({
      error: {
        code: ErrorCode.VALIDATION_FAILED,
        operation: 'api_request',
        message: 'Validation failed',
        retryable: false,
        occurredAt: expect.any(String),
        validationIssues: [
          {
            path: ['[redacted]'],
            message: 'client[redacted] must not equal [redacted]',
          },
        ],
      },
    });
  });

  it.each([
    [ErrorCode.BAD_REQUEST, 400, 'The request is invalid', false],
    [ErrorCode.VALIDATION_FAILED, 400, 'Validation failed', false],
    [ErrorCode.UNAUTHORIZED, 401, 'Unauthorized', false],
    [ErrorCode.NOT_FOUND, 404, 'The requested resource was not found', false],
    [ErrorCode.CONFLICT, 409, 'The request conflicts with the current state', false],
    [ErrorCode.JOB_ALREADY_RUNNING, 409, 'The operation is already running', false],
    [ErrorCode.INTERNAL_ERROR, 500, 'An unexpected error occurred', true],
    [ErrorCode.BAD_GATEWAY, 502, 'The upstream service is unavailable', true],
    [ErrorCode.NOT_READY, 503, 'The service is not ready', true],
  ])(
    'preserves status, fixed safe message, and retryable default for %s',
    async (code, expectedStatus, expectedMessage, expectedRetryable) => {
      const response = apiError(code, { operation: 'contract_check' });

      expect(response.status).toBe(expectedStatus);
      await expect(response.json()).resolves.toEqual({
        error: {
          code,
          operation: 'contract_check',
          message: expectedMessage,
          retryable: expectedRetryable,
          occurredAt: expect.any(String),
        },
      });
    },
  );
});
