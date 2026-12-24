import { apiError, apiSuccess, ErrorCode } from '$lib/server/api';
import { parseUniqueJson } from '$lib/server/unique-json';
import { testAiConnection } from '@paperless-dedupe/core/ai/test-connection';
import { z } from 'zod';
import type { RequestHandler } from './$types';

const testAiConnectionBodySchema = z
  .object({
    model: z.string().trim().min(1, 'Model ID is required').max(200).optional(),
  })
  .strict();

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.config.AI_ENABLED) {
    return apiError(
      ErrorCode.BAD_REQUEST,
      { operation: 'test_ai_connection', retryable: false },
      400,
    );
  }

  let requestedModel: string | undefined;
  const rawBody = await request.text();
  if (rawBody.trim().length > 0) {
    let parsedJson: unknown;
    try {
      parsedJson = parseUniqueJson(rawBody);
    } catch {
      return apiError(
        ErrorCode.VALIDATION_FAILED,
        {
          operation: 'test_ai_connection',
          retryable: false,
          validationIssues: [{ path: [], message: 'Invalid JSON body' }],
        },
        400,
      );
    }

    const parsedBody = testAiConnectionBodySchema.safeParse(parsedJson);
    if (!parsedBody.success) {
      return apiError(
        ErrorCode.VALIDATION_FAILED,
        {
          operation: 'test_ai_connection',
          retryable: false,
          validationIssues: parsedBody.error.issues,
        },
        400,
      );
    }
    requestedModel = parsedBody.data.model;
  }

  try {
    const result = await testAiConnection({
      db: locals.db,
      sqlite: locals.sqlite,
      apiKey: locals.config.AI_OPENAI_API_KEY,
      baseURL: locals.config.AI_OPENAI_BASE_URL,
      gatewayToken: locals.config.AI_OPENAI_GATEWAY_TOKEN,
      apiStyle: locals.config.AI_OPENAI_API_STYLE,
      timeoutMs: locals.config.AI_OPENAI_TIMEOUT_MS,
      model: requestedModel,
    });

    return apiSuccess(result);
  } catch {
    return apiError(
      ErrorCode.INTERNAL_ERROR,
      { operation: 'test_ai_connection', retryable: false },
      500,
    );
  }
};
