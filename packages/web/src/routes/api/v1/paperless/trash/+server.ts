import { z } from 'zod';
import { OperationConflictError, withDuplicateMutationLeaseAsync } from '@paperless-dedupe/core';
import { apiError, apiSuccess, ErrorCode } from '$lib/server/api';
import { buildPaperlessAuthHeaders } from '$lib/server/paperless-auth';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
  const config = locals.config;
  const baseUrl = config.PAPERLESS_URL.replace(/\/+$/, '');
  const url = `${baseUrl}/api/trash/?page_size=1`;

  try {
    const upstream = await fetch(url, {
      headers: buildPaperlessAuthHeaders(config),
      signal: AbortSignal.timeout(15000),
    });

    if (!upstream.ok) {
      return apiError(ErrorCode.BAD_GATEWAY, { operation: 'get_trash', retryable: true });
    }

    const json = await upstream.json();
    return apiSuccess({ count: json.count ?? 0 });
  } catch {
    return apiError(ErrorCode.BAD_GATEWAY, { operation: 'get_trash', retryable: true });
  }
};

const bodySchema = z.object({
  action: z.literal('empty'),
  expectedCount: z.number().int().min(0),
});

export const POST: RequestHandler = async ({ request, locals }) => {
  if (locals.config.PAPERLESS_READ_ONLY) {
    return apiError(ErrorCode.READ_ONLY, { operation: 'update_trash', retryable: false });
  }

  const body = await request.json().catch(() => null);
  const result = bodySchema.safeParse(body);
  if (!result.success) {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'update_trash',
      retryable: false,
      validationIssues: result.error.issues,
    });
  }

  const config = locals.config;
  const baseUrl = config.PAPERLESS_URL.replace(/\/+$/, '');
  const authHeaders = buildPaperlessAuthHeaders(config);
  const countUrl = `${baseUrl}/api/trash/?page_size=1`;
  const emptyUrl = `${baseUrl}/api/trash/`;

  try {
    return await withDuplicateMutationLeaseAsync(locals.db, async () => {
      const countUpstream = await fetch(countUrl, {
        headers: authHeaders,
        signal: AbortSignal.timeout(15000),
      });

      if (!countUpstream.ok) {
        return apiError(ErrorCode.BAD_GATEWAY, { operation: 'update_trash', retryable: true });
      }

      const countJson = await countUpstream.json();
      const currentCount =
        typeof countJson?.count === 'number' && Number.isFinite(countJson.count)
          ? countJson.count
          : 0;
      if (currentCount !== result.data.expectedCount) {
        return apiError(
          ErrorCode.CONFLICT,
          {
            operation: 'update_trash',
            retryable: true,
            validationIssues: [
              {
                path: ['expectedCount'],
                message: `Recycle bin currently contains ${currentCount} ${currentCount === 1 ? 'document' : 'documents'} (expected ${result.data.expectedCount}). Refresh and try again.`,
              },
            ],
          },
          409,
        );
      }

      const upstream = await fetch(emptyUrl, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'empty' }),
        signal: AbortSignal.timeout(30000),
      });

      if (!upstream.ok) {
        return apiError(ErrorCode.BAD_GATEWAY, { operation: 'update_trash', retryable: true });
      }

      return apiSuccess({ emptied: true });
    });
  } catch (error) {
    if (error instanceof OperationConflictError) {
      return apiError(
        ErrorCode.CONFLICT,
        {
          operation: 'update_trash',
          retryable: true,
          validationIssues: [
            {
              path: ['lease'],
              message:
                'A duplicate deletion or restore operation is already running. Try again after it finishes.',
            },
          ],
        },
        409,
      );
    }
    return apiError(ErrorCode.BAD_GATEWAY, { operation: 'update_trash', retryable: true });
  }
};
