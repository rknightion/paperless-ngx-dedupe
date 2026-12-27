import { createPaperlessMediaUrl } from '$lib/server/paperless-auth';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './+server';

const config = {
  PAPERLESS_URL: 'https://paperless.example.invalid/',
  PAPERLESS_API_TOKEN: 'paperless-secret',
  PAPERLESS_USERNAME: '',
  PAPERLESS_PASSWORD: '',
} as App.Locals['config'];

describe('Paperless preview proxy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('serves a PDF to a browser request with a matching signed capability', async () => {
    const upstreamFetch = vi
      .fn()
      .mockResolvedValue(new Response('pdf', { headers: { 'Content-Type': 'application/pdf' } }));
    vi.stubGlobal('fetch', upstreamFetch);
    const url = createPaperlessMediaUrl(42, 'preview');

    const response = await GET({
      params: { paperlessId: '42' },
      locals: { config },
      request: new Request(new URL(url, 'http://localhost')),
    } as never);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(response.headers.get('content-security-policy')).toBe("sandbox; frame-ancestors 'self'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('private, max-age=3600');
    await expect(response.text()).resolves.toBe('pdf');
    expect(upstreamFetch).toHaveBeenCalledExactlyOnceWith(
      'https://paperless.example.invalid/api/documents/42/preview/',
      expect.objectContaining({
        headers: { Authorization: `Token ${config.PAPERLESS_API_TOKEN}` },
      }),
    );
  });
});
