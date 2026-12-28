import { describe, expect, it } from 'vitest';
import { paperlessLinkUrl, parseConfig } from '../config.js';

const environment = {
  PAPERLESS_URL: 'http://paperless:8000/',
  PAPERLESS_API_TOKEN: 'synthetic-token',
};

describe('PAPERLESS_PUBLIC_URL', () => {
  it.each([undefined, ''])('links to PAPERLESS_URL when it is %j', (value) => {
    const config = parseConfig({ ...environment, PAPERLESS_PUBLIC_URL: value });
    expect(paperlessLinkUrl(config)).toBe('http://paperless:8000');
  });

  it('takes over links, keeps a subpath and leaves the API address alone', () => {
    const config = parseConfig({
      ...environment,
      PAPERLESS_PUBLIC_URL: 'https://example.test/paperless/',
    });
    expect(paperlessLinkUrl(config)).toBe('https://example.test/paperless');
    expect(config.PAPERLESS_URL).toBe('http://paperless:8000/');
  });

  it.each(['paperless.example.test', 'javascript:alert(1)'])('rejects %s', (value) => {
    expect(() => parseConfig({ ...environment, PAPERLESS_PUBLIC_URL: value })).toThrow(
      'PAPERLESS_PUBLIC_URL',
    );
  });
});
