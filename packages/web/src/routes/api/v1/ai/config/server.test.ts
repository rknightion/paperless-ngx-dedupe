import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  PolicyError: class extends Error {
    code = 'empty_policy' as const;
  },
  getAiConfig: vi.fn(),
  setAiConfig: vi.fn(),
  validateTagAliasYaml: vi.fn(() => ({ valid: true })),
}));

vi.mock('@paperless-dedupe/core', () => ({
  CustomFieldPolicyError: mocks.PolicyError,
  getAiConfig: mocks.getAiConfig,
  setAiConfig: mocks.setAiConfig,
  validateTagAliasYaml: mocks.validateTagAliasYaml,
}));

vi.mock('$lib/server/api', () => ({
  ErrorCode: { BAD_REQUEST: 'BAD_REQUEST', VALIDATION_FAILED: 'VALIDATION_FAILED' },
  apiSuccess: (data: unknown) => Response.json({ data }),
  apiError: (code: string) => Response.json({ error: { code } }, { status: 400 }),
}));

import { PUT } from './+server';

function jsonRequest(body: string): Request {
  return new Request('http://localhost/api/v1/ai/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

describe('AI config API JSON boundary', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['plain', '{"model":"a","model":"b"}'],
    ['nested', '{"model":"a","metadata":{"x":1,"x":2}}'],
    ['escape-equivalent', '{"model":"a","m\\u006fdel":"b"}'],
  ])('rejects %s duplicate JSON names before mutation', async (_kind, body) => {
    const response = await PUT({
      request: jsonRequest(body),
      locals: { config: { AI_ENABLED: true }, db: {} },
    } as never);

    expect(response.status).toBe(400);
    expect(mocks.setAiConfig).not.toHaveBeenCalled();
  });

  it('maps custom-field policy failures to a typed safe validation response', async () => {
    mocks.setAiConfig.mockImplementation(() => {
      throw new mocks.PolicyError('private policy detail');
    });

    const response = await PUT({
      request: jsonRequest('{"model":"gpt-5.4"}'),
      locals: { config: { AI_ENABLED: true }, db: {} },
    } as never);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: 'VALIDATION_FAILED' } });
  });

  it.each(['{"model":"gpt-6.2-sol","flexProcessing":true}', '{"flexProcessing":false}'])(
    'accepts and ignores retired flexProcessing in %s',
    async (body) => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      const expectedSent = 'model' in parsed ? { model: parsed.model } : {};
      mocks.setAiConfig.mockReturnValue({ model: 'gpt-6.2-sol' });

      const response = await PUT({
        request: jsonRequest(body),
        locals: { config: { AI_ENABLED: true }, db: {} },
      } as never);

      expect(response.status).toBe(200);
      expect(mocks.setAiConfig).toHaveBeenCalledWith({}, expectedSent);
    },
  );

  it.each([
    ['promptTemplate', '{"promptTemplate":null}', { promptTemplate: null }],
    ['tagAliasMap', '{"tagAliasMap":null}', { tagAliasMap: null }],
  ])(
    'passes explicit null for %s reset without filling omitted keys',
    async (_field, body, sent) => {
      mocks.setAiConfig.mockReturnValue({ model: 'gpt-6-luna', ...sent });

      const response = await PUT({
        request: jsonRequest(body),
        locals: { config: { AI_ENABLED: true }, db: {} },
      } as never);

      expect(response.status).toBe(200);
      expect(mocks.setAiConfig).toHaveBeenCalledWith({}, sent);
      expect(mocks.validateTagAliasYaml).not.toHaveBeenCalled();
    },
  );

  it('rejects null for non-resettable fields', async () => {
    const response = await PUT({
      request: jsonRequest('{"model":null}'),
      locals: { config: { AI_ENABLED: true }, db: {} },
    } as never);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: 'VALIDATION_FAILED' } });
    expect(mocks.setAiConfig).not.toHaveBeenCalled();
  });
});
