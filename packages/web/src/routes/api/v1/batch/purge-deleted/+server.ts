import { z } from 'zod';
import { apiError, apiSuccess, ErrorCode } from '$lib/server/api';
import { parseUniqueJson } from '$lib/server/unique-json';
import {
  OperationConflictError,
  purgeDeletedGroups,
  withDuplicateMutationLease,
} from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

const operation = 'purge_deleted_groups';
const purgeSchema = z.object({ expectedCount: z.number().int().min(0).optional() });

export const POST: RequestHandler = async ({ request, locals }) => {
  let body: unknown;
  try {
    const raw = await request.text();
    body = raw === '' ? {} : parseUniqueJson(raw);
  } catch {
    return apiError(ErrorCode.VALIDATION_FAILED, { operation, retryable: false });
  }
  const parsed = purgeSchema.safeParse(body);
  if (!parsed.success) {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation,
      retryable: false,
      validationIssues: parsed.error.issues,
    });
  }

  try {
    const { expectedCount } = parsed.data;
    const { purged, currentCount } = withDuplicateMutationLease(locals.db, () =>
      purgeDeletedGroups(locals.db, expectedCount),
    );
    if (currentCount !== undefined) {
      return apiError(ErrorCode.CONFLICT, {
        operation,
        retryable: true,
        validationIssues: [
          {
            path: ['expectedCount'],
            message: `There are now ${currentCount} deleted ${currentCount === 1 ? 'group' : 'groups'} (expected ${expectedCount}). Review the current count before purging.`,
          },
        ],
      });
    }
    return apiSuccess({ purged });
  } catch (error) {
    if (error instanceof OperationConflictError) {
      return apiError(ErrorCode.CONFLICT, {
        operation,
        retryable: true,
      });
    }
    throw error;
  }
};
