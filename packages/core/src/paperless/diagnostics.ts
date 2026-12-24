import { z } from 'zod';
import { PaperlessApiError, PaperlessAuthError, PaperlessConnectionError } from './errors.js';

export const PAPERLESS_CONNECTION_FAILURE_CATEGORIES = [
  'authentication',
  'timeout',
  'tls',
  'unreachable',
  'http_error',
  'invalid_response',
] as const;

export type PaperlessConnectionFailureCategory =
  (typeof PAPERLESS_CONNECTION_FAILURE_CATEGORIES)[number];

export interface PaperlessConnectionFailure {
  connected: false;
  category: PaperlessConnectionFailureCategory;
  message: string;
  hint: string;
}

export interface PaperlessConnectionSuccess {
  connected: true;
  version: string;
  documentCount: number;
}

export type PaperlessConnectionDiagnostic = PaperlessConnectionSuccess | PaperlessConnectionFailure;

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const TLS_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const PAPERLESS_FAILURE_DETAILS: Record<
  PaperlessConnectionFailureCategory,
  { message: string; hint: string }
> = {
  authentication: {
    message: 'Paperless-NGX authentication failed (authentication)',
    hint: 'Check PAPERLESS_API_TOKEN or PAPERLESS_USERNAME and PAPERLESS_PASSWORD.',
  },
  timeout: {
    message: 'Paperless-NGX connection timed out (timeout)',
    hint: 'Verify Paperless-NGX is running and responds within the timeout window.',
  },
  tls: {
    message: 'Paperless-NGX TLS verification failed (tls)',
    hint: 'Check the HTTPS certificate and trusted CA certificates for PAPERLESS_URL.',
  },
  unreachable: {
    message: 'Paperless-NGX is unreachable (unreachable)',
    hint: 'Verify PAPERLESS_URL and network connectivity to your Paperless-NGX server.',
  },
  http_error: {
    message: 'Paperless-NGX returned an HTTP error (http_error)',
    hint: 'Check that PAPERLESS_URL points to the Paperless-NGX root URL and the server is healthy.',
  },
  invalid_response: {
    message: 'Paperless-NGX returned an unexpected response (invalid_response)',
    hint: 'Verify PAPERLESS_URL points to a compatible Paperless-NGX API instance.',
  },
};

function collectErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current !== undefined && current !== null && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    chain.push(current);
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }

  return chain;
}

function errorCodeOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !('code' in value)) {
    return undefined;
  }
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isTimeoutError(chain: unknown[]): boolean {
  return chain.some((entry) => {
    if (entry instanceof Error && (entry.name === 'TimeoutError' || entry.name === 'AbortError')) {
      return true;
    }
    const code = errorCodeOf(entry);
    return code !== undefined && TIMEOUT_ERROR_CODES.has(code);
  });
}

function isTlsError(chain: unknown[]): boolean {
  return chain.some((entry) => {
    const code = errorCodeOf(entry);
    if (
      code &&
      (TLS_ERROR_CODES.has(code) || code.startsWith('ERR_TLS_') || code.startsWith('ERR_SSL_'))
    ) {
      return true;
    }
    if (entry instanceof Error) {
      return /\b(?:certificate|ssl|tls|self[- ]signed|unable to verify)\b/i.test(entry.message);
    }
    return false;
  });
}

export function classifyPaperlessConnectionError(
  error: unknown,
): PaperlessConnectionFailureCategory {
  const chain = collectErrorChain(error);

  if (chain.some((entry) => entry instanceof PaperlessAuthError)) {
    return 'authentication';
  }
  if (isTimeoutError(chain)) {
    return 'timeout';
  }
  if (isTlsError(chain)) {
    return 'tls';
  }
  if (chain.some((entry) => entry instanceof PaperlessApiError)) {
    return 'http_error';
  }
  if (chain.some((entry) => entry instanceof SyntaxError || entry instanceof z.ZodError)) {
    return 'invalid_response';
  }
  if (
    chain.some((entry) => entry instanceof PaperlessConnectionError || entry instanceof TypeError)
  ) {
    return 'unreachable';
  }

  return 'invalid_response';
}

export function describePaperlessConnectionFailure(
  category: PaperlessConnectionFailureCategory,
): PaperlessConnectionFailure {
  const details = PAPERLESS_FAILURE_DETAILS[category];
  return {
    connected: false,
    category,
    message: details.message,
    hint: details.hint,
  };
}
