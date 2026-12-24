import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { resolveJobForControl } from '$lib/server/job-control';
import { dismissDeadLetterJob } from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, locals }) => {
  const job = resolveJobForControl(locals.db, params.jobId);
  if (!job) {
    return apiError(ErrorCode.NOT_FOUND, { operation: 'job_dismiss', retryable: false });
  }
  if (!dismissDeadLetterJob(locals.db, job.id)) {
    return apiError(ErrorCode.CONFLICT, { operation: 'job_dismiss', retryable: false });
  }
  return apiSuccess({ jobId: params.jobId, dismissed: true });
};
