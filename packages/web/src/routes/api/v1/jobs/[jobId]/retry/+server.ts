import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { resolveJobForControl } from '$lib/server/job-control';
import { RuntimeUnavailableError } from '$lib/server/scheduler';
import { getJobRetryPolicyRejection, retryDeadLetterJob } from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';
import { getServerRuntime } from '../../../../../../runtime.server';

export const POST: RequestHandler = async ({ params, locals }) => {
  const job = resolveJobForControl(locals.db, params.jobId);
  if (!job) return apiError(ErrorCode.NOT_FOUND, { operation: 'job_retry', retryable: false });

  const rejection = getJobRetryPolicyRejection(job.type, {
    readOnly: locals.config.PAPERLESS_READ_ONLY,
    aiEnabled: locals.config.AI_ENABLED,
  });
  if (rejection === 'read_only') {
    return apiError(ErrorCode.READ_ONLY, { operation: 'job_retry', retryable: false });
  }

  // The workers do not check this switch, and a retry would send document text to the provider.
  if (rejection === 'ai_disabled') {
    return apiError(ErrorCode.BAD_REQUEST, { operation: 'job_retry', retryable: false });
  }

  const runtime = await getServerRuntime();
  try {
    runtime.acceptingGate.assertAccepting();
    return await runtime.acceptingGate.run(async () => {
      if (!retryDeadLetterJob(locals.db, job.id)) {
        return apiError(ErrorCode.CONFLICT, { operation: 'job_retry', retryable: false });
      }
      await runtime.dispatchPending();
      return apiSuccess({ jobId: params.jobId, status: 'pending' }, undefined, 202);
    });
  } catch (error) {
    if (error instanceof RuntimeUnavailableError) {
      return apiError(
        ErrorCode.SERVICE_UNAVAILABLE,
        { operation: 'job_retry', retryable: true },
        503,
      );
    }
    throw error;
  }
};
