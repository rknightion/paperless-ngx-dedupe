import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { resolveJobForControl } from '$lib/server/job-control';
import { resumeJob } from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, locals }) => {
  const job = resolveJobForControl(locals.db, params.jobId);

  if (!job) {
    return apiError(ErrorCode.NOT_FOUND, { operation: 'job_resume', retryable: false });
  }

  const resumed = resumeJob(locals.db, job.id);

  if (!resumed) {
    return apiError(ErrorCode.CONFLICT, { operation: 'job_resume', retryable: false });
  }

  return apiSuccess({ jobId: params.jobId, status: 'running' });
};
