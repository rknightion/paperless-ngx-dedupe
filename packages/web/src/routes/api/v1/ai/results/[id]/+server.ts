import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { createPaperlessMediaUrl, withThumbnailUrl } from '$lib/server/paperless-auth';
import { getAiInboxResult, getAiResult } from '@paperless-dedupe/core';
import { projectAiHistoryResult } from '@paperless-dedupe/core/ai/queries';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals, url, request }) => {
  const inbox = url.searchParams.get('mode') === 'inbox';
  const history = !inbox && request.headers.get('X-Paperless-AI-View') === 'history';
  const result = inbox ? getAiInboxResult(locals.db, params.id) : getAiResult(locals.db, params.id);
  if (!result) {
    return apiError(ErrorCode.NOT_FOUND, { operation: 'get_ai_result', retryable: false });
  }
  const data = history ? projectAiHistoryResult(result) : result;
  const response =
    url.searchParams.get('includeMedia') === 'true'
      ? apiSuccess({
          ...withThumbnailUrl(data),
          previewUrl: createPaperlessMediaUrl(data.paperlessId, 'preview'),
        })
      : apiSuccess(data);
  response.headers.append('Vary', 'X-Paperless-AI-View');
  return response;
};
