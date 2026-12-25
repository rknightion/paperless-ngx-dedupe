import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { resolveJobForControl } from '$lib/server/job-control';
import { pauseJob } from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, locals }) => {
  const job = resolveJobForControl(locals.db, params.jobId);

  if (!job) {
    return apiError(ErrorCode.NOT_FOUND, { operation: 'job_pause', retryable: false });
  }

  const paused = pauseJob(locals.db, job.id);

  if (!paused) {
    return apiError(ErrorCode.CONFLICT, { operation: 'job_pause', retryable: false });
  }

  return apiSuccess({ jobId: params.jobId, status: 'paused' });
};
