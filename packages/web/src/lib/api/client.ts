import {
  isSafeErrorCode,
  safeMessageForCode,
  sanitizeValidationIssues,
  toSafeError,
} from '@paperless-dedupe/core/contracts/api';
import type { SafeError, SafeErrorCode } from '@paperless-dedupe/core/contracts/api';

export class ApiRequestError extends Error {
  constructor(public readonly safeError: SafeError) {
    super(safeError.message);
    this.name = 'ApiRequestError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function errorPayload(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value) || !isRecord(value.error)) {
    return undefined;
  }

  return value.error;
}

function isValidationFailure(value: Record<string, unknown> | undefined, status: number): boolean {
  return (status === 400 || status === 403) && value?.code === 'VALIDATION_FAILED';
}

function remoteValidationIssues(value: unknown) {
  const issues = sanitizeValidationIssues(value);

  return issues?.map((issue) => ({ path: issue.path, message: 'Invalid value' }));
}

const STATUS_ALLOWED_CODES: Record<number, readonly SafeErrorCode[]> = {
  400: ['BAD_REQUEST', 'VALIDATION_FAILED'],
  401: ['UNAUTHORIZED'],
  403: ['READ_ONLY', 'VALIDATION_FAILED'],
  404: ['NOT_FOUND'],
  409: ['CONFLICT', 'JOB_ALREADY_RUNNING'],
  502: ['BAD_GATEWAY'],
  503: ['SERVICE_UNAVAILABLE', 'NOT_READY'],
};

function statusConsistentCode(
  payloadError: Record<string, unknown> | undefined,
  status: number,
  fallbackCode: string,
): SafeErrorCode {
  const payloadCode = payloadError?.code;
  const allowedForStatus = STATUS_ALLOWED_CODES[status];
  if (isSafeErrorCode(payloadCode) && allowedForStatus && allowedForStatus.includes(payloadCode)) {
    return payloadCode;
  }

  return isSafeErrorCode(fallbackCode) ? fallbackCode : 'INTERNAL_ERROR';
}

function safeErrorFromPayload(
  payload: unknown,
  operation: string,
  status: number,
  correlationId: string | undefined,
): SafeError {
  const fallback = toSafeError(undefined, { operation, status, correlationId });
  const payloadError = errorPayload(payload);
  const validationIssues =
    payloadError && isValidationFailure(payloadError, status)
      ? remoteValidationIssues(payloadError.validationIssues)
      : undefined;
  const code: SafeErrorCode = validationIssues
    ? 'VALIDATION_FAILED'
    : statusConsistentCode(payloadError, status, fallback.code);
  const message =
    status === 403 && code !== 'READ_ONLY' && code !== 'VALIDATION_FAILED'
      ? 'The request was rejected'
      : safeMessageForCode(code);

  return {
    code,
    operation,
    message,
    retryable:
      validationIssues ||
      code === 'VALIDATION_FAILED' ||
      code === 'JOB_ALREADY_RUNNING' ||
      code === 'READ_ONLY' ||
      status === 403
        ? false
        : fallback.retryable,
    occurredAt: fallback.occurredAt,
    ...(fallback.correlationId ? { correlationId: fallback.correlationId } : {}),
    ...(validationIssues ? { validationIssues } : {}),
  };
}

function hasData(value: unknown): value is { data: unknown } {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  return 'data' in value;
}

function correlationId(response: Response): string | undefined {
  return (
    response.headers.get('x-correlation-id') ?? response.headers.get('x-request-id') ?? undefined
  );
}

export async function requestJson<T>(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  operation: string,
): Promise<T> {
  let response: Response;

  try {
    response = await fetch(input, init);
  } catch (error) {
    throw new ApiRequestError(toSafeError(error, { operation }));
  }

  const requestCorrelationId = correlationId(response);
  let payload: unknown;

  try {
    payload = await response.json();
  } catch (error) {
    const safeError = toSafeError(error, {
      operation,
      status: response.status,
      correlationId: requestCorrelationId,
    });
    throw new ApiRequestError(
      response.status === 403 ? { ...safeError, message: 'The request was rejected' } : safeError,
    );
  }

  if (!response.ok) {
    throw new ApiRequestError(
      safeErrorFromPayload(payload, operation, response.status, requestCorrelationId),
    );
  }

  if (hasData(payload)) {
    return payload.data as T;
  }

  throw new ApiRequestError(
    toSafeError(undefined, {
      operation,
      status: response.status,
      correlationId: requestCorrelationId,
    }),
  );
}
