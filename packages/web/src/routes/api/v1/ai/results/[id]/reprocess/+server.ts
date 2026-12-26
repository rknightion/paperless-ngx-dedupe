import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import {
  reprocessSingleResult,
  createInteractiveAiProvider,
  getAiConfig,
  PaperlessClient,
  refreshPricingIfStale,
  toPaperlessConfig,
  CustomFieldPolicyError,
} from '@paperless-dedupe/core';
import { AiDocumentOutOfScopeError } from '@paperless-dedupe/core/ai/tag-scope';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, locals, url }) => {
  if (!locals.config.AI_ENABLED) {
    return apiError(ErrorCode.BAD_REQUEST, { operation: 'ai_reprocess', retryable: false });
  }

  if (!locals.config.AI_OPENAI_API_KEY && !locals.config.AI_OPENAI_BASE_URL) {
    return apiError(ErrorCode.BAD_REQUEST, { operation: 'ai_reprocess', retryable: false });
  }

  await refreshPricingIfStale(locals.db);
  const aiConfig = getAiConfig(locals.db);
  const paperlessConfig = toPaperlessConfig(locals.config);
  const client = new PaperlessClient(paperlessConfig);

  try {
    const provider = await createInteractiveAiProvider(
      locals.config.AI_OPENAI_API_KEY,
      aiConfig.model,
      {
        maxRetries: aiConfig.maxRetries,
        baseURL: locals.config.AI_OPENAI_BASE_URL,
        gatewayToken: locals.config.AI_OPENAI_GATEWAY_TOKEN,
        apiStyle: locals.config.AI_OPENAI_API_STYLE,
        timeoutMs: locals.config.AI_OPENAI_TIMEOUT_MS,
      },
    );

    const result = await reprocessSingleResult(locals.db, params.id, {
      provider,
      client,
      config: aiConfig,
    });

    return apiSuccess({ reprocessed: true, resultId: result.resultId });
  } catch (error) {
    if (error instanceof Error && error.name === 'AiResultNotReprocessableError') {
      return apiError(ErrorCode.CONFLICT, { operation: 'ai_reprocess', retryable: false });
    }
    if (error instanceof AiDocumentOutOfScopeError) {
      return apiError(
        ErrorCode.CONFLICT,
        {
          operation: 'ai_reprocess',
          retryable: false,
          validationIssues: [{ path: ['documentId'], message: error.message }],
        },
        409,
      );
    }
    if (error instanceof CustomFieldPolicyError) {
      return apiError(
        ErrorCode.CONFLICT,
        {
          operation: 'ai_reprocess',
          retryable: false,
          validationIssues: [
            {
              path: ['customFields', error.fieldId ?? 'policy'],
              message: error.code,
            },
          ],
        },
        409,
      );
    }
    const errMsg = (error as Error).message;
    const isNotFound = errMsg.includes('not found');
    if (url.searchParams.get('mode') === 'inbox') {
      return apiError(
        isNotFound ? ErrorCode.NOT_FOUND : ErrorCode.INTERNAL_ERROR,
        {
          operation: 'ai_reprocess',
          retryable: !isNotFound,
        },
        isNotFound ? 404 : 500,
      );
    }
    if (isNotFound) {
      return apiError(ErrorCode.NOT_FOUND, { operation: 'ai_reprocess', retryable: false });
    }
    return apiError(ErrorCode.INTERNAL_ERROR, { operation: 'ai_reprocess', retryable: true });
  }
};
