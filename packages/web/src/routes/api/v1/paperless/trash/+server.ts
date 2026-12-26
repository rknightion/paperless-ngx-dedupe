import { z } from 'zod';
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
});

export const POST: RequestHandler = async ({ request, locals }) => {
  if (locals.config.PAPERLESS_READ_ONLY) {
    return apiError(ErrorCode.READ_ONLY, { operation: 'update_trash', retryable: false });
  }

  const body = await request.json().catch(() => null);
  const result = bodySchema.safeParse(body);
  if (!result.success) {
    return apiError(ErrorCode.VALIDATION_FAILED, { operation: 'update_trash', retryable: false });
  }

  const config = locals.config;
  const baseUrl = config.PAPERLESS_URL.replace(/\/+$/, '');
  const url = `${baseUrl}/api/trash/`;

  try {
    const upstream = await fetch(url, {
      method: 'POST',
      headers: {
        ...buildPaperlessAuthHeaders(config),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'empty' }),
      signal: AbortSignal.timeout(30000),
    });

    if (!upstream.ok) {
      return apiError(ErrorCode.BAD_GATEWAY, { operation: 'update_trash', retryable: true });
    }

    return apiSuccess({ emptied: true });
  } catch {
    return apiError(ErrorCode.BAD_GATEWAY, { operation: 'update_trash', retryable: true });
  }
};
