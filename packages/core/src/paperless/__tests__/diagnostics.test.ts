import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parseConfig } from '../../config.js';
import { PaperlessClient } from '../client.js';
import {
  type PaperlessConnectionFailureCategory,
  classifyPaperlessConnectionError,
  describePaperlessConnectionFailure,
} from '../diagnostics.js';
import { PaperlessApiError, PaperlessAuthError, PaperlessConnectionError } from '../errors.js';
import { checkPaperlessReadiness } from '../readiness.js';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn().mockReturnThis(),
  }),
}));

describe('classifyPaperlessConnectionError', () => {
  it('classifies auth, timeout, tls, http_error, invalid_response, and unreachable without leaking raw text', () => {
    const secret = 'super-secret-paperless-token';
    const rawHost = 'https://paperless.example.test/api/statistics/';

    const tlsCause = Object.assign(new Error(`TLS fail for ${rawHost} token=${secret}`), {
      code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    });
    const timeoutCause = new DOMException(`Timed out calling ${rawHost}`, 'TimeoutError');

    const cases: Array<[unknown, PaperlessConnectionFailureCategory]> = [
      [new PaperlessAuthError(`401 for ${secret}`, 401, secret), 'authentication'],
      [new PaperlessConnectionError(`Failed: ${rawHost} ${secret}`, timeoutCause), 'timeout'],
      [
        new PaperlessConnectionError(
          `fetch failed: ${rawHost}`,
          Object.assign(new TypeError('fetch failed'), { cause: tlsCause }),
        ),
        'tls',
      ],
      [new PaperlessApiError(`502 from ${rawHost}`, 502, `body=${secret}`), 'http_error'],
      [new SyntaxError(`Unexpected token in ${secret}`), 'invalid_response'],
      [
        z.object({ documents_total: z.number() }).safeParse({ bad: secret }).error,
        'invalid_response',
      ],
      [
        new PaperlessConnectionError(
          `connect ECONNREFUSED ${rawHost}`,
          new TypeError(`fetch failed ${secret}`),
        ),
        'unreachable',
      ],
    ];

    for (const [error, expected] of cases) {
      const category = classifyPaperlessConnectionError(error);
      expect(category).toBe(expected);
      const failure = describePaperlessConnectionFailure(category);
      expect(failure.connected).toBe(false);
      expect(failure.category).toBe(expected);
      expect(JSON.stringify(failure)).not.toContain(secret);
      expect(JSON.stringify(failure)).not.toContain('paperless.example.test');
    }
  });
});

describe('PaperlessClient.diagnoseConnection and checkPaperlessReadiness', () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    { headers: new Headers({ 'X-Api-Version': '7', 'X-Version': '2.15.0' }), version: '2.15.0' },
    { headers: new Headers({ 'X-Api-Version': '7' }), version: '7' },
    { headers: new Headers(), version: 'unknown' },
  ])('returns connected details with version $version', async ({ headers, version }) => {
    mockFetch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            documents_total: 12,
            documents_inbox: 1,
            inbox_tag: null,
            document_file_type_count: [],
            character_count: 1000,
          }),
          { status: 200, headers },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            count: 12,
            next: null,
            previous: null,
            results: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

    const client = new PaperlessClient({
      url: 'https://paperless.example.test',
      token: 'secret-token-value',
      maxRetries: 0,
    });

    await expect(client.diagnoseConnection()).resolves.toEqual({
      connected: true,
      version,
      documentCount: 12,
    });
  });

  it('returns redacted failure categories and zero raw details on failure', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Invalid token secret-token-value' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const client = new PaperlessClient({
      url: 'https://paperless.example.test',
      token: 'secret-token-value',
      maxRetries: 0,
    });

    const diagnostic = await client.diagnoseConnection();
    expect(diagnostic).toMatchObject({
      connected: false,
      category: 'authentication',
    });
    expect(JSON.stringify(diagnostic)).not.toContain('secret-token-value');
    expect(JSON.stringify(diagnostic)).not.toContain('paperless.example.test');
  });

  it('checks readiness with bounded timeout and redacted failure category', async () => {
    mockFetch.mockRejectedValueOnce(
      new DOMException('Timed out at https://paperless.example.test', 'TimeoutError'),
    );

    const appConfig = parseConfig({
      PAPERLESS_URL: 'https://paperless.example.test',
      PAPERLESS_API_TOKEN: 'secret-token-value',
    });

    const readiness = await checkPaperlessReadiness(appConfig);
    expect(readiness).toMatchObject({
      status: 'unavailable',
      apiVersion: null,
      category: 'timeout',
    });
    expect(JSON.stringify(readiness)).not.toContain('secret-token-value');
    expect(JSON.stringify(readiness)).not.toContain('paperless.example.test');
  });
});
