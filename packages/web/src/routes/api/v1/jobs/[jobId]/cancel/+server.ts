import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { resolveJobForControl } from '$lib/server/job-control';
import { cancelJob } from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, locals }) => {
  const job = resolveJobForControl(locals.db, params.jobId);

  if (!job) {
    return apiError(ErrorCode.NOT_FOUND, { operation: 'job_cancel', retryable: false });
  }

  const cancelled = cancelJob(locals.db, job.id);

  if (!cancelled) {
    return apiError(ErrorCode.CONFLICT, { operation: 'job_cancel', retryable: false });
  }

  return apiSuccess({ jobId: params.jobId, status: 'cancelled' });
};
