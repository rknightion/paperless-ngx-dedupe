import { z } from 'zod';
import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import {
  aiFieldSelectionSchema,
  AiOverrideValidationError,
  aiResultOverridesMapSchema,
  createAiApplyPlan,
  getAiConfig,
  PaperlessClient,
  toPaperlessConfig,
} from '@paperless-dedupe/core';
import type { ApplyScope } from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

const applyScopeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('selected_result_ids'),
    resultIds: z.array(z.string().min(1)).min(1).max(50_000),
  }),
  z.object({ type: z.literal('all_pending') }),
  z.object({ type: z.literal('current_filter'), filters: z.object({}).passthrough() }),
]);

export const POST: RequestHandler = async ({ request, locals }) => {
  if (!locals.config.AI_ENABLED) {
    return apiError(ErrorCode.BAD_REQUEST, { operation: 'ai_preflight', retryable: false });
  }

  const body = await request.json();

  const parsedScope = applyScopeSchema.safeParse(body?.scope);
  if (!parsedScope.success) {
    return apiError(ErrorCode.BAD_REQUEST, { operation: 'ai_preflight', retryable: false });
  }
  const scope = parsedScope.data as ApplyScope;
  // A plan token is all batch-apply needs, so the bulk switch has to hold here.
  if (scope.type !== 'selected_result_ids' && !locals.config.AI_BULK_ALL_ENABLED) {
    return apiError(ErrorCode.UNAUTHORIZED, { operation: 'ai_preflight', retryable: false });
  }

  const selection = aiFieldSelectionSchema.safeParse(body.selection);
  if (!selection.success) {
    return apiError(ErrorCode.BAD_REQUEST, { operation: 'ai_preflight', retryable: false });
  }

  const parsedOverrides =
    body?.overrides !== undefined ? aiResultOverridesMapSchema.safeParse(body.overrides) : null;
  if (parsedOverrides && !parsedOverrides.success) {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'ai_preflight',
      retryable: false,
      validationIssues: parsedOverrides.error.issues.map((issue) => ({
        path: ['overrides', ...issue.path.map(String)],
        message: issue.message,
      })),
    });
  }

  const allowClearing = body.allowClearing === true;
  const createMissingEntities =
    typeof body.createMissingEntities === 'boolean' ? body.createMissingEntities : undefined;

  const paperlessConfig = toPaperlessConfig(locals.config);
  const client = new PaperlessClient(paperlessConfig);
  const aiConfig = getAiConfig(locals.db);

  try {
    const preflight = await createAiApplyPlan(locals.db, client, scope, selection.data, {
      allowClearing,
      createMissingEntities,
      processedTagName: aiConfig.processedTagName,
      ...(parsedOverrides?.data ? { overrides: parsedOverrides.data } : {}),
    });

    return apiSuccess(preflight);
  } catch (error) {
    if (error instanceof AiOverrideValidationError) {
      return apiError(ErrorCode.VALIDATION_FAILED, {
        operation: 'ai_preflight',
        retryable: false,
        validationIssues: error.issues,
      });
    }
    if (
      error instanceof Error &&
      /not pending review|matched the reviewed scope|no longer exist/i.test(error.message)
    ) {
      return apiError(ErrorCode.CONFLICT, { operation: 'ai_preflight', retryable: true }, 409);
    }
    throw error;
  }
};
