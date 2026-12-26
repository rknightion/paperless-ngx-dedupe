import { apiError, apiSuccess, ErrorCode } from '$lib/server/api';
import { parseUniqueJson } from '$lib/server/unique-json';
import {
  CustomFieldPolicyError,
  getAiConfig,
  getAutomationSettings,
  getExactModelPricing,
  PaperlessApiError,
  PaperlessClient,
  PaperlessConnectionError,
  refreshPricingIfStale,
  toPaperlessConfig,
  validateTagAliasYaml,
} from '@paperless-dedupe/core';
import {
  previewAiPrompt,
  PromptPreviewDocumentNotFoundError,
  promptPreviewInputSchema,
  PromptPreviewNoContentError,
  PromptPreviewValidationError,
} from '@paperless-dedupe/core/ai/prompt-preview';
import { AiDocumentOutOfScopeError } from '@paperless-dedupe/core/ai/tag-scope';
import { usesOpenAiApi } from '@paperless-dedupe/core/ai/providers/openai-capabilities';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals }) => {
  const correlationId =
    request.headers.get('x-correlation-id') ?? request.headers.get('x-request-id') ?? undefined;
  const secrets = [
    locals.config.AI_OPENAI_API_KEY ?? '',
    locals.config.AI_OPENAI_GATEWAY_TOKEN ?? '',
    locals.config.PAPERLESS_API_TOKEN ?? '',
  ].filter(Boolean);

  if (!locals.config.AI_ENABLED) {
    return apiError(
      ErrorCode.BAD_REQUEST,
      { operation: 'preview_ai_prompt', retryable: false, correlationId },
      400,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = parseUniqueJson(await request.text());
  } catch {
    return apiError(
      ErrorCode.VALIDATION_FAILED,
      {
        operation: 'preview_ai_prompt',
        retryable: false,
        correlationId,
        validationIssues: [{ path: [], message: 'Invalid JSON body' }],
        secrets,
      },
      400,
    );
  }

  const parsedBody = promptPreviewInputSchema.safeParse(parsedJson);
  if (!parsedBody.success) {
    return apiError(
      ErrorCode.VALIDATION_FAILED,
      {
        operation: 'preview_ai_prompt',
        retryable: false,
        correlationId,
        validationIssues: parsedBody.error.issues,
        secrets,
      },
      400,
    );
  }

  if (typeof parsedBody.data.tagAliasMap === 'string') {
    const aliasValidation = validateTagAliasYaml(parsedBody.data.tagAliasMap);
    if (!aliasValidation.valid) {
      return apiError(
        ErrorCode.VALIDATION_FAILED,
        {
          operation: 'preview_ai_prompt',
          retryable: false,
          correlationId,
          validationIssues: [
            { path: ['tagAliasMap'], message: aliasValidation.error ?? 'Invalid tag alias map' },
          ],
          secrets,
        },
        400,
      );
    }
  }

  try {
    const automation = getAutomationSettings(locals.sqlite);
    const enforceBudget =
      automation.ai.monthlyBudgetUsd > 0 || automation.schedules.ai_processing.enabled;
    if (
      enforceBudget &&
      usesOpenAiApi(locals.config.AI_OPENAI_BASE_URL, locals.config.AI_OPENAI_GATEWAY_TOKEN)
    ) {
      const targetModel = parsedBody.data.model ?? getAiConfig(locals.db).model;
      if (!getExactModelPricing(locals.db, targetModel)) {
        await refreshPricingIfStale(locals.db);
      }
    }

    const client = new PaperlessClient(toPaperlessConfig(locals.config));
    const result = await previewAiPrompt({
      ...parsedBody.data,
      db: locals.db,
      sqlite: locals.sqlite,
      client,
      apiKey: locals.config.AI_OPENAI_API_KEY,
      baseURL: locals.config.AI_OPENAI_BASE_URL,
      gatewayToken: locals.config.AI_OPENAI_GATEWAY_TOKEN,
      apiStyle: locals.config.AI_OPENAI_API_STYLE,
      timeoutMs: locals.config.AI_OPENAI_TIMEOUT_MS,
    });

    return apiSuccess(result);
  } catch (error) {
    if (error instanceof PromptPreviewDocumentNotFoundError) {
      return apiError(
        ErrorCode.NOT_FOUND,
        { operation: 'preview_ai_prompt', retryable: false, correlationId },
        404,
      );
    }
    if (error instanceof AiDocumentOutOfScopeError) {
      return apiError(
        ErrorCode.CONFLICT,
        {
          operation: 'preview_ai_prompt',
          retryable: false,
          correlationId,
          validationIssues: [{ path: ['documentId'], message: error.message }],
        },
        409,
      );
    }
    if (error instanceof PromptPreviewNoContentError) {
      return apiError(
        ErrorCode.VALIDATION_FAILED,
        {
          operation: 'preview_ai_prompt',
          retryable: false,
          correlationId,
          validationIssues: [{ path: ['documentId'], message: 'Document has no OCR text content' }],
        },
        400,
      );
    }
    if (error instanceof PromptPreviewValidationError) {
      return apiError(
        ErrorCode.VALIDATION_FAILED,
        {
          operation: 'preview_ai_prompt',
          retryable: false,
          correlationId,
          validationIssues: error.issues,
          secrets,
        },
        400,
      );
    }
    if (error instanceof CustomFieldPolicyError) {
      return apiError(
        ErrorCode.CONFLICT,
        {
          operation: 'preview_ai_prompt',
          retryable: false,
          correlationId,
          validationIssues: [
            { path: ['customFields', error.fieldId ?? 'policy'], message: error.code },
          ],
        },
        409,
      );
    }
    if (error instanceof PaperlessApiError || error instanceof PaperlessConnectionError) {
      return apiError(
        ErrorCode.BAD_GATEWAY,
        { operation: 'preview_ai_prompt', retryable: true, correlationId },
        502,
      );
    }
    return apiError(
      ErrorCode.INTERNAL_ERROR,
      { operation: 'preview_ai_prompt', retryable: false, correlationId },
      500,
    );
  }
};
