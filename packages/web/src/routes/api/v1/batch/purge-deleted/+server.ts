import { apiError, apiSuccess, ErrorCode } from '$lib/server/api';
import {
  OperationConflictError,
  purgeDeletedGroups,
  withDuplicateMutationLease,
} from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals }) => {
  try {
    const result = withDuplicateMutationLease(locals.db, () => purgeDeletedGroups(locals.db));
    return apiSuccess(result);
  } catch (error) {
    if (error instanceof OperationConflictError) {
      return apiError(ErrorCode.CONFLICT, {
        operation: 'purge_deleted_groups',
        retryable: true,
      });
    }
    throw error;
  }
};
