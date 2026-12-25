import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { PaperlessClient, toPaperlessConfig } from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals }) => {
  try {
    // Runtime connection settings are environment-owned. Never accept or
    // deserialize browser-supplied credentials on this endpoint.
    const config = toPaperlessConfig(locals.config);

    const client = new PaperlessClient({
      ...config,
      timeout: 5_000,
      maxRetries: 0,
    });
    const connectionResult = await client.diagnoseConnection();

    if (connectionResult.connected) {
      return apiSuccess({
        connected: true,
        version: connectionResult.version,
        documentCount: connectionResult.documentCount,
      });
    }

    return apiSuccess({
      connected: false,
      category: connectionResult.category,
      message: connectionResult.message,
      hint: connectionResult.hint,
    });
  } catch {
    return apiError(
      ErrorCode.BAD_GATEWAY,
      { operation: 'test_paperless_connection', retryable: true },
      502,
    );
  }
};
