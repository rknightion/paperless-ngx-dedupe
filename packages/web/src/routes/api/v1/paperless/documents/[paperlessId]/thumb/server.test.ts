import { createPaperlessMediaUrl } from '$lib/server/paperless-auth';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './+server';

const config = {
  PAPERLESS_URL: 'https://paperless.example.invalid/',
  PAPERLESS_API_TOKEN: 'paperless-secret',
  PAPERLESS_USERNAME: '',
  PAPERLESS_PASSWORD: '',
} as App.Locals['config'];

describe('Paperless thumbnail proxy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('serves a thumbnail to a browser request with a matching signed capability', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('thumbnail', {
          headers: { 'Content-Type': 'image/webp' },
        }),
      ),
    );
    const url = createPaperlessMediaUrl(42, 'thumb');

    const response = await GET({
      params: { paperlessId: '42' },
      locals: { config },
      request: new Request(new URL(url, 'http://localhost')),
    } as never);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(response.headers.get('content-security-policy')).toBe("sandbox; frame-ancestors 'self'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('private, max-age=3600');
    await expect(response.text()).resolves.toBe('thumbnail');
  });

  it('serves a non-image thumbnail response as an attachment', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(new Response('pdf', { headers: { 'Content-Type': 'application/pdf' } })),
    );
    const url = createPaperlessMediaUrl(42, 'thumb');

    const response = await GET({
      params: { paperlessId: '42' },
      locals: { config },
      request: new Request(new URL(url, 'http://localhost')),
    } as never);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('content-disposition')).toBe('attachment');
    await expect(response.text()).resolves.toBe('pdf');
  });

  it('does not accept a preview capability for the thumbnail endpoint', async () => {
    const upstreamFetch = vi.fn();
    vi.stubGlobal('fetch', upstreamFetch);
    const url = createPaperlessMediaUrl(42, 'preview');

    const response = await GET({
      params: { paperlessId: '42' },
      locals: { config },
      request: new Request(new URL(url, 'http://localhost')),
    } as never);

    expect(response.status).toBe(401);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });
});
