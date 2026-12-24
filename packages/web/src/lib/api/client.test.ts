import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError, requestJson } from './client.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockFetch(response: Response): void {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
}

async function requestFailure(response: Response): Promise<ApiRequestError> {
  mockFetch(response);

  try {
    await requestJson('/api/test', undefined, 'sync_documents');
  } catch (error) {
    if (error instanceof ApiRequestError) {
      return error;
    }
  }

  throw new Error('Expected requestJson to throw ApiRequestError');
}

describe('requestJson', () => {
  it('reconstructs a safe local error from an unsafe response payload', async () => {
    const error = await requestFailure(
      new Response(
        JSON.stringify({
          error: {
            code: 'VALIDATION_FAILED',
            operation: 'forged_remote_operation',
            message: 'databasePassword=super-secret',
            retryable: false,
            occurredAt: 'forged-time',
            correlationId: 'forged-correlation',
            safeDetails: 'accessToken=also-secret',
            validationIssues: [
              {
                path: ['clientSecret'],
                message: 'clientSecret must not be x7Qp4M2z',
                arbitrary: { databasePassword: 'x7Qp4M2z' },
              },
            ],
          },
        }),
        {
          status: 400,
          headers: { 'x-correlation-id': 'local-correlation' },
        },
      ),
    );

    expect(error.safeError).toEqual({
      code: 'VALIDATION_FAILED',
      operation: 'sync_documents',
      message: 'Validation failed',
      retryable: false,
      occurredAt: expect.any(String),
      correlationId: 'local-correlation',
      validationIssues: [
        {
          path: ['[redacted]'],
          message: 'Invalid value',
        },
      ],
    });
    expect(JSON.stringify(error.safeError)).not.toContain('x7Qp4M2z');
  });

  it('returns safe malformed-response errors with the response correlation ID', async () => {
    const error = await requestFailure(
      new Response('<html>upstream failure</html>', {
        status: 502,
        headers: { 'x-correlation-id': 'request-123' },
      }),
    );

    expect(error.safeError).toMatchObject({
      code: 'BAD_GATEWAY',
      operation: 'sync_documents',
      message: 'The upstream service is unavailable',
      retryable: true,
      correlationId: 'request-123',
    });
  });

  it('returns only the data member from successful envelopes', async () => {
    mockFetch(new Response(JSON.stringify({ data: { id: 'safe' }, unexpected: 'discarded' })));

    await expect(
      requestJson<{ id: string }>('/api/test', undefined, 'sync_documents'),
    ).resolves.toEqual({
      id: 'safe',
    });
  });

  it('preserves status-consistent safe error codes like JOB_ALREADY_RUNNING and READ_ONLY without trusting message text', async () => {
    const alreadyRunning = await requestFailure(
      new Response(
        JSON.stringify({
          error: {
            code: 'JOB_ALREADY_RUNNING',
            message: 'secret internal detail',
          },
        }),
        { status: 409 },
      ),
    );
    expect(alreadyRunning.safeError).toMatchObject({
      code: 'JOB_ALREADY_RUNNING',
      message: 'The operation is already running',
      retryable: false,
    });
    expect(JSON.stringify(alreadyRunning.safeError)).not.toContain('secret internal detail');

    const readOnly = await requestFailure(
      new Response(
        JSON.stringify({
          error: {
            code: 'READ_ONLY',
            message: 'secret internal detail',
          },
        }),
        { status: 403 },
      ),
    );
    expect(readOnly.safeError).toMatchObject({
      code: 'READ_ONLY',
      message: 'Paperless mutations are disabled in read-only mode',
      retryable: false,
    });
  });

  it('preserves VALIDATION_FAILED on HTTP 403 and reserves READ_ONLY strictly for explicit READ_ONLY responses', async () => {
    const validation403 = await requestFailure(
      new Response(
        JSON.stringify({
          error: {
            code: 'VALIDATION_FAILED',
            message: 'secret internal detail',
          },
        }),
        { status: 403 },
      ),
    );
    expect(validation403.safeError).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'Validation failed',
      retryable: false,
    });
    expect(JSON.stringify(validation403.safeError)).not.toContain('secret internal detail');

    const unknownCode403 = await requestFailure(
      new Response(
        JSON.stringify({
          error: {
            code: 'FORBIDDEN_UNKNOWN',
            message: 'secret proxy detail',
          },
        }),
        { status: 403 },
      ),
    );
    expect(unknownCode403.safeError).toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'The request was rejected',
      retryable: false,
    });
    expect(unknownCode403.safeError.code).not.toBe('READ_ONLY');
    expect(unknownCode403.safeError.message).not.toContain('read-only');
    expect(JSON.stringify(unknownCode403.safeError)).not.toContain('secret proxy detail');

    const noCode403 = await requestFailure(new Response('Forbidden', { status: 403 }));
    expect(noCode403.safeError).toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'The request was rejected',
      retryable: false,
    });
    expect(noCode403.safeError.code).not.toBe('READ_ONLY');
    expect(noCode403.safeError.message).not.toContain('read-only');
  });
});
