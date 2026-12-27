import { apiError, ErrorCode } from '$lib/server/api';
import {
  buildPaperlessAuthHeaders,
  requirePaperlessAuthorization,
} from '$lib/server/paperless-auth';
import { safeProxyContentType } from '$lib/server/security-headers';

export function createPaperlessMediaProxy(assetKind: 'preview' | 'thumb', timeoutMs: number) {
  const operation = `get_paperless_document_${assetKind}`;

  return async ({
    params,
    locals,
    request,
  }: {
    params: { paperlessId: string };
    locals: App.Locals;
    request: Request;
  }): Promise<Response> => {
    const paperlessId = Number(params.paperlessId);
    if (isNaN(paperlessId) || paperlessId <= 0) {
      return apiError(ErrorCode.BAD_REQUEST, { operation, retryable: false });
    }

    const config = locals.config;
    const unauthorized = requirePaperlessAuthorization(request, config, { paperlessId, assetKind });
    if (unauthorized) {
      return unauthorized;
    }
    const baseUrl = config.PAPERLESS_URL.replace(/\/+$/, '');
    const url = `${baseUrl}/api/documents/${paperlessId}/${assetKind}/`;

    try {
      const upstream = await fetch(url, {
        headers: buildPaperlessAuthHeaders(config),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!upstream.ok) {
        return apiError(ErrorCode.BAD_GATEWAY, { operation, retryable: true });
      }

      const contentType = safeProxyContentType(upstream.headers.get('Content-Type'), assetKind);
      return new Response(upstream.body, {
        headers: {
          'Content-Type': contentType,
          'Content-Security-Policy': "sandbox; frame-ancestors 'self'",
          'X-Content-Type-Options': 'nosniff',
          ...(contentType === 'application/octet-stream'
            ? { 'Content-Disposition': 'attachment' }
            : {}),
          'Cache-Control': 'private, max-age=3600',
        },
      });
    } catch {
      return apiError(ErrorCode.BAD_GATEWAY, { operation, retryable: true });
    }
  };
}
