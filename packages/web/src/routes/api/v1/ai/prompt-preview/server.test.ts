import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const mocks = vi.hoisted(() => {
  class MockDocumentNotFoundError extends Error {}
  class MockNoContentError extends Error {}
  class MockValidationError extends Error {
    constructor(
      public readonly issues: ReadonlyArray<{ path: readonly string[]; message: string }>,
    ) {
      super('Validation error');
    }
  }
  class MockCustomFieldPolicyError extends Error {
    constructor(
      public readonly code: string,
      public readonly fieldId?: number,
    ) {
      super(code);
    }
  }
  class MockPaperlessApiError extends Error {}
  class MockPaperlessConnectionError extends Error {}

  return {
    MockDocumentNotFoundError,
    MockNoContentError,
    MockValidationError,
    MockCustomFieldPolicyError,
    MockPaperlessApiError,
    MockPaperlessConnectionError,
    previewAiPrompt: vi.fn(),
    getAiConfig: vi.fn(() => ({ model: 'gpt-6-luna' })),
    getAutomationSettings: vi.fn(() => ({
      schedules: { ai_processing: { enabled: false } },
      ai: { monthlyBudgetUsd: 0 },
    })),
    getExactModelPricing: vi.fn(() => null),
    refreshPricingIfStale: vi.fn(),
    validateTagAliasYaml: vi.fn<() => { valid: boolean; error?: string }>(() => ({ valid: true })),
    usesOpenAiApi: vi.fn(() => true),
  };
});

vi.mock('@paperless-dedupe/core', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, unknown>),
    CustomFieldPolicyError: mocks.MockCustomFieldPolicyError,
    PaperlessApiError: mocks.MockPaperlessApiError,
    PaperlessConnectionError: mocks.MockPaperlessConnectionError,
    PaperlessClient: class MockPaperlessClient {},
    toPaperlessConfig: vi.fn(() => ({ url: 'http://paperless.internal' })),
    getAiConfig: mocks.getAiConfig,
    getAutomationSettings: mocks.getAutomationSettings,
    getExactModelPricing: mocks.getExactModelPricing,
    refreshPricingIfStale: mocks.refreshPricingIfStale,
    validateTagAliasYaml: mocks.validateTagAliasYaml,
  };
});

vi.mock('@paperless-dedupe/core/ai/prompt-preview', () => ({
  previewAiPrompt: mocks.previewAiPrompt,
  PromptPreviewDocumentNotFoundError: mocks.MockDocumentNotFoundError,
  PromptPreviewNoContentError: mocks.MockNoContentError,
  PromptPreviewValidationError: mocks.MockValidationError,
  promptPreviewInputSchema: z
    .object({
      documentId: z.string().trim().min(1).max(128),
      promptTemplate: z
        .string()
        .max(50_000)
        .refine((v) => v.trim().length > 0, 'Prompt template is required'),
      model: z.string().trim().min(1).max(200).optional(),
      tagAliasMap: z.string().max(50_000).optional(),
    })
    .strict(),
}));

vi.mock('@paperless-dedupe/core/ai/providers/openai-capabilities', () => ({
  usesOpenAiApi: mocks.usesOpenAiApi,
}));

import { POST } from './+server';

function postRequest(body: string): Request {
  return new Request('http://localhost/api/v1/ai/prompt-preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
}

const baseConfig = {
  AI_ENABLED: true,
  AI_OPENAI_API_KEY: 'sk-server-secret',
  AI_OPENAI_BASE_URL: 'https://ai.internal.test/v1',
  AI_OPENAI_GATEWAY_TOKEN: 'gw-secret',
  AI_OPENAI_API_STYLE: 'responses' as const,
  AI_OPENAI_TIMEOUT_MS: 30_000,
  PAPERLESS_API_TOKEN: 'paperless-secret',
};

describe('POST /api/v1/ai/prompt-preview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.validateTagAliasYaml.mockReturnValue({ valid: true });
    mocks.getAutomationSettings.mockReturnValue({
      schedules: { ai_processing: { enabled: false } },
      ai: { monthlyBudgetUsd: 0 },
    });
  });

  it('rejects requests when AI processing is disabled', async () => {
    const response = await POST({
      request: postRequest(JSON.stringify({ documentId: 'doc-1', promptTemplate: 'Test' })),
      locals: { config: { ...baseConfig, AI_ENABLED: false }, db: {}, sqlite: {} },
    } as never);

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatchObject({
      code: 'BAD_REQUEST',
      operation: 'preview_ai_prompt',
      retryable: false,
    });
    expect(mocks.previewAiPrompt).not.toHaveBeenCalled();
  });

  it('rejects invalid JSON, duplicate keys, unknown fields, and invalid tagAliasMap', async () => {
    for (const body of [
      '{bad json',
      '{"documentId":"doc-1","promptTemplate":"Test","model":"a","m\\u006fdel":"b"}',
      '{"documentId":"doc-1","promptTemplate":"Test","apiKey":"sk-client"}',
      '{"documentId":"doc-1","promptTemplate":"   "}',
      '{"documentId":"","promptTemplate":"Test"}',
    ]) {
      const response = await POST({
        request: postRequest(body),
        locals: { config: baseConfig, db: {}, sqlite: {} },
      } as never);
      expect(response.status).toBe(400);
      const parsed = await response.json();
      expect(parsed.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        operation: 'preview_ai_prompt',
        retryable: false,
      });
    }

    mocks.validateTagAliasYaml.mockReturnValue({ valid: false, error: 'Bad YAML' });
    const badYamlRes = await POST({
      request: postRequest(
        JSON.stringify({ documentId: 'doc-1', promptTemplate: 'Test', tagAliasMap: 'bad: true' }),
      ),
      locals: { config: baseConfig, db: {}, sqlite: {} },
    } as never);
    expect(badYamlRes.status).toBe(400);
    expect(mocks.previewAiPrompt).not.toHaveBeenCalled();
  });

  it('passes server-owned config to previewAiPrompt and never leaks secrets', async () => {
    mocks.previewAiPrompt.mockResolvedValue({
      ok: true,
      document: {
        id: 'doc-1',
        paperlessId: 42,
        title: 'Invoice',
        correspondent: null,
        documentType: null,
        tags: [],
      },
      model: 'custom-model',
      apiStyle: 'responses',
      suggestions: {
        title: 'Clean Invoice',
        correspondent: 'Acme Corp',
        documentType: 'Invoice',
        tags: ['finance'],
        customFields: [],
      },
      confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.8 },
      gates: { passes: true, fieldsPassing: ['title'], fieldsFailing: [], reasons: [] },
      usage: { promptTokens: 120, completionTokens: 30 },
      estimatedCostUsd: 0.001,
      durationMs: 250,
    });

    const response = await POST({
      request: postRequest(
        JSON.stringify({
          documentId: 'doc-1',
          promptTemplate: 'Unsaved prompt',
          model: 'custom-model',
        }),
      ),
      locals: { config: baseConfig, db: { tag: 'db' }, sqlite: { tag: 'sqlite' } },
    } as never);

    expect(response.status).toBe(200);
    expect(mocks.previewAiPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 'doc-1',
        promptTemplate: 'Unsaved prompt',
        model: 'custom-model',
        db: { tag: 'db' },
        sqlite: { tag: 'sqlite' },
        apiKey: 'sk-server-secret',
        baseURL: 'https://ai.internal.test/v1',
        gatewayToken: 'gw-secret',
        apiStyle: 'responses',
        timeoutMs: 30_000,
      }),
    );

    const jsonText = JSON.stringify(await response.json());
    expect(jsonText).not.toContain('sk-server-secret');
    expect(jsonText).not.toContain('gw-secret');
    expect(jsonText).not.toContain('paperless-secret');
    expect(jsonText).not.toContain('ai.internal.test');
  });

  it('maps missing document, missing OCR, policy conflict, upstream Paperless error, and unexpected error safely', async () => {
    const cases = [
      {
        error: new mocks.MockDocumentNotFoundError('missing'),
        status: 404,
        code: 'NOT_FOUND',
      },
      {
        error: new mocks.MockNoContentError('no-ocr'),
        status: 400,
        code: 'VALIDATION_FAILED',
      },
      {
        error: new mocks.MockCustomFieldPolicyError('stale_field', 7),
        status: 409,
        code: 'CONFLICT',
      },
      {
        error: new mocks.MockPaperlessApiError('Paperless secret detail sk-server-secret'),
        status: 502,
        code: 'BAD_GATEWAY',
      },
      {
        error: new Error('Unexpected raw stack with sk-server-secret'),
        status: 500,
        code: 'INTERNAL_ERROR',
      },
    ];

    for (const entry of cases) {
      mocks.previewAiPrompt.mockRejectedValueOnce(entry.error);
      const response = await POST({
        request: postRequest(JSON.stringify({ documentId: 'doc-1', promptTemplate: 'Test' })),
        locals: { config: baseConfig, db: {}, sqlite: {} },
      } as never);
      expect(response.status).toBe(entry.status);
      const text = await response.text();
      expect(JSON.parse(text).error).toMatchObject({
        code: entry.code,
        operation: 'preview_ai_prompt',
      });
      expect(text).not.toContain('sk-server-secret');
      expect(text).not.toContain('Unexpected raw stack');
    }
  });
});
