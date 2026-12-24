import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { parseUniqueJson } from '$lib/server/unique-json';
import {
  getAiConfig,
  setAiConfig,
  validateTagAliasYaml,
  CustomFieldPolicyError,
} from '@paperless-dedupe/core';
import { aiConfigUpdateSchema } from '@paperless-dedupe/core/ai/types';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
  if (!locals.config.AI_ENABLED) {
    return apiError(ErrorCode.BAD_REQUEST, { operation: 'get_ai_config', retryable: false });
  }
  const config = getAiConfig(locals.db);
  return apiSuccess(config);
};

export const PUT: RequestHandler = async ({ request, locals }) => {
  if (!locals.config.AI_ENABLED) {
    return apiError(ErrorCode.BAD_REQUEST, { operation: 'update_ai_config', retryable: false });
  }

  let body: unknown;
  try {
    body = parseUniqueJson(await request.text());
  } catch {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'update_ai_config',
      retryable: false,
    });
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'update_ai_config',
      retryable: false,
    });
  }
  const bodyObject: Record<string, unknown> = { ...body };
  // Accept and ignore the retired flexProcessing key from older clients.
  delete bodyObject.flexProcessing;
  const result = aiConfigUpdateSchema.safeParse(bodyObject);

  if (!result.success) {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'update_ai_config',
      retryable: false,
      validationIssues: result.error.issues,
    });
  }

  const sent = Object.fromEntries(Object.entries(result.data).filter(([key]) => key in bodyObject));

  // Validate tag alias YAML if provided
  if (typeof sent.tagAliasMap === 'string') {
    const aliasValidation = validateTagAliasYaml(sent.tagAliasMap);
    if (!aliasValidation.valid) {
      return apiError(ErrorCode.VALIDATION_FAILED, {
        operation: 'update_ai_config',
        retryable: false,
      });
    }
  }

  try {
    const updated = setAiConfig(locals.db, sent);
    return apiSuccess(updated);
  } catch (error) {
    if (error instanceof CustomFieldPolicyError) {
      return apiError(ErrorCode.VALIDATION_FAILED, {
        operation: 'update_ai_config',
        validationIssues: [
          {
            path: ['extractCustomFields'],
            message: error.code,
          },
        ],
      });
    }
    throw error;
  }
};
