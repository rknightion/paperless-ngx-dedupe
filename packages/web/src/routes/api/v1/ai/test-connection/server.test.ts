import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  testAiConnection: vi.fn(),
}));

vi.mock('@paperless-dedupe/core/ai/test-connection', () => ({
  testAiConnection: mocks.testAiConnection,
}));

import { POST } from './+server';

function postRequest(body?: string): Request {
  return new Request('http://localhost/api/v1/ai/test-connection', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body } : {}),
  });
}

const baseConfig = {
  AI_ENABLED: true,
  AI_OPENAI_API_KEY: 'sk-server-secret',
  AI_OPENAI_BASE_URL: 'https://ai.internal.test/v1',
  AI_OPENAI_GATEWAY_TOKEN: 'gw-secret',
  AI_OPENAI_API_STYLE: 'chat' as const,
  AI_OPENAI_TIMEOUT_MS: 30_000,
};

describe('POST /api/v1/ai/test-connection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects requests when AI processing is disabled', async () => {
    const response = await POST({
      request: postRequest(),
      locals: { config: { ...baseConfig, AI_ENABLED: false }, db: {}, sqlite: {} },
    } as never);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatchObject({
      code: 'BAD_REQUEST',
      operation: 'test_ai_connection',
      retryable: false,
    });
    expect(mocks.testAiConnection).not.toHaveBeenCalled();
  });

  it('rejects browser-supplied credentials, baseURLs, or duplicate keys', async () => {
    for (const body of [
      '{"apiKey":"sk-client-supplied","baseURL":"https://attacker.test"}',
      '{"model":"gpt-5.4","m\\u006fdel":"gpt-6-luna"}',
      '{"model":"   "}',
    ]) {
      const response = await POST({
        request: postRequest(body),
        locals: { config: baseConfig, db: {}, sqlite: {} },
      } as never);
      expect(response.status).toBe(400);
      const parsed = await response.json();
      expect(parsed.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        operation: 'test_ai_connection',
        retryable: false,
      });
    }
    expect(mocks.testAiConnection).not.toHaveBeenCalled();
  });

  it('passes server-owned config and optional model to testAiConnection', async () => {
    mocks.testAiConnection.mockResolvedValue({
      connected: true,
      model: 'custom-model',
      apiStyle: 'chat',
      usage: { promptTokens: 25, completionTokens: 15 },
    });

    const response = await POST({
      request: postRequest(JSON.stringify({ model: 'custom-model' })),
      locals: { config: baseConfig, db: { tag: 'db' }, sqlite: { tag: 'sqlite' } },
    } as never);

    expect(response.status).toBe(200);
    expect(mocks.testAiConnection).toHaveBeenCalledWith({
      db: { tag: 'db' },
      sqlite: { tag: 'sqlite' },
      apiKey: 'sk-server-secret',
      baseURL: 'https://ai.internal.test/v1',
      gatewayToken: 'gw-secret',
      apiStyle: 'chat',
      timeoutMs: 30_000,
      model: 'custom-model',
    });
    const body = await response.json();
    expect(body).toEqual({
      data: {
        connected: true,
        model: 'custom-model',
        apiStyle: 'chat',
        usage: { promptTokens: 25, completionTokens: 15 },
      },
    });
    expect(JSON.stringify(body)).not.toContain('sk-server-secret');
    expect(JSON.stringify(body)).not.toContain('ai.internal.test');
    expect(JSON.stringify(body)).not.toContain('gw-secret');
  });
});
