import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  diagnoseConnection: vi.fn(),
  PaperlessClient: vi.fn(),
  toPaperlessConfig: vi.fn(),
}));

vi.mock('@paperless-dedupe/core', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    PaperlessClient: mocks.PaperlessClient,
    toPaperlessConfig: mocks.toPaperlessConfig,
  };
});

import { POST } from './+server';

describe('POST /api/v1/config/test-connection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.toPaperlessConfig.mockReturnValue({
      url: 'https://paperless.internal.test',
      token: 'secret-token-value',
    });
    mocks.PaperlessClient.mockImplementation(function () {
      return { diagnoseConnection: mocks.diagnoseConnection };
    });
  });

  it('uses bounded timeout/retries and returns version and documentCount on success', async () => {
    mocks.diagnoseConnection.mockResolvedValue({
      connected: true,
      version: '2.14.0',
      documentCount: 42,
    });

    const response = await POST({ locals: { config: {} } } as never);
    expect(response.status).toBe(200);
    expect(mocks.PaperlessClient).toHaveBeenCalledWith({
      url: 'https://paperless.internal.test',
      token: 'secret-token-value',
      timeout: 5_000,
      maxRetries: 0,
    });
    await expect(response.json()).resolves.toEqual({
      data: { connected: true, version: '2.14.0', documentCount: 42 },
    });
  });

  it('returns redacted failure category without raw error text or credentials', async () => {
    mocks.diagnoseConnection.mockResolvedValue({
      connected: false,
      category: 'authentication',
      message: 'Paperless-NGX authentication failed (authentication)',
      hint: 'Check PAPERLESS_API_TOKEN or PAPERLESS_USERNAME and PAPERLESS_PASSWORD.',
    });

    const response = await POST({ locals: { config: {} } } as never);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      data: {
        connected: false,
        category: 'authentication',
        message: 'Paperless-NGX authentication failed (authentication)',
        hint: 'Check PAPERLESS_API_TOKEN or PAPERLESS_USERNAME and PAPERLESS_PASSWORD.',
      },
    });
    expect(JSON.stringify(body)).not.toContain('secret-token-value');
    expect(JSON.stringify(body)).not.toContain('paperless.internal.test');
  });

  it('returns context-form BAD_GATEWAY error if client setup throws unexpectedly', async () => {
    mocks.toPaperlessConfig.mockImplementation(() => {
      throw new Error('raw-secret-error-text');
    });

    const response = await POST({ locals: { config: {} } } as never);
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.error).toMatchObject({
      code: 'BAD_GATEWAY',
      operation: 'test_paperless_connection',
      retryable: true,
    });
    expect(JSON.stringify(body)).not.toContain('raw-secret-error-text');
  });
});
