import { apiError, apiSuccess, ErrorCode } from '$lib/server/api';
import { getDashboard, getFirstRunChecklist } from '@paperless-dedupe/core';
import { checkPaperlessReadiness } from '@paperless-dedupe/core/paperless/readiness';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
  try {
    const dashboard = getDashboard(locals.db);
    const paperless = await checkPaperlessReadiness(locals.config);
    const firstRunChecklist = getFirstRunChecklist(locals.db, {
      paperlessConnected: paperless.status === 'connected',
      synced: dashboard.readiness.lastSyncAt !== null,
      analysed: dashboard.readiness.lastAnalysisAt !== null,
    });

    return apiSuccess({ paperless, firstRunChecklist });
  } catch {
    return apiError(
      ErrorCode.INTERNAL_ERROR,
      { operation: 'check_dashboard_readiness', retryable: true },
      500,
    );
  }
};
