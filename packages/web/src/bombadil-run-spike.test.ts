import { describe, expect, it } from 'vitest';
import {
  buildIsolatedWebEnv,
  createServer5xxLineCounter,
  isServer5xxLogLine,
  MOCK_AI_EXTRACTION_RESPONSE,
} from '../e2e/bombadil/run-spike.ts';
import { aiExtractionResponseSchema } from '@paperless-dedupe/core';

describe('bombadil spike harness helpers', () => {
  it('sets LOG_LEVEL=info and strips inherited notification, telemetry, and auth vars', () => {
    const clean = buildIsolatedWebEnv(
      {
        PATH: '/usr/bin',
        HOME: '/tmp/home',
        NOTIFY_URL: 'https://example.invalid/hook',
        NOTIFY_AUTH_HEADER: 'Bearer secret',
        NOTIFY_FORMAT: 'ntfy',
        FARO_ENABLED: 'true',
        FARO_COLLECTOR_URL: 'https://faro.invalid',
        PYROSCOPE_ENABLED: 'true',
        PYROSCOPE_SERVER_ADDRESS: 'https://pyro.invalid',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.invalid',
        APP_API_TOKEN: 'secret-token',
      },
      {
        webPort: 4199,
        baseUrl: 'http://127.0.0.1:4199',
        paperlessProxyPort: 18999,
        openAiPort: 19000,
        dbPath: '/tmp/spike.db',
      },
    );

    expect(clean.LOG_LEVEL).toBe('info');
    expect(clean.FARO_ENABLED).toBe('false');
    expect(clean.PYROSCOPE_ENABLED).toBe('false');
    expect(clean.PAPERLESS_METRICS_ENABLED).toBe('false');
    for (const blocked of [
      'NOTIFY_URL',
      'NOTIFY_AUTH_HEADER',
      'NOTIFY_FORMAT',
      'FARO_COLLECTOR_URL',
      'PYROSCOPE_SERVER_ADDRESS',
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'APP_API_TOKEN',
    ]) {
      expect(clean).not.toHaveProperty(blocked);
    }
  });

  it('counts Pino HTTP 5xx records from hooks.server.ts and ignores 2xx/4xx/non-http logs', () => {
    const http200 = JSON.stringify({
      level: 30,
      module: 'http',
      method: 'GET',
      path: '/api/v1/health',
      status: 200,
      duration: 2,
      msg: 'GET /api/v1/health 200 2ms',
    });
    const http400 = JSON.stringify({
      level: 30,
      module: 'http',
      method: 'GET',
      path: '/duplicates?minConfidence=80.81',
      status: 400,
      duration: 5,
      msg: 'GET /duplicates 400 5ms',
    });
    const http500 = JSON.stringify({
      level: 30,
      module: 'http',
      method: 'GET',
      path: '/duplicates/graph',
      status: 500,
      duration: 8,
      msg: 'GET /duplicates/graph 500 8ms',
    });
    const http502 = JSON.stringify({
      level: 30,
      module: 'http',
      method: 'GET',
      path: '/api/v1/ai/custom-fields/policy',
      status: 502,
      duration: 11,
      msg: 'GET /api/v1/ai/custom-fields/policy 502 11ms',
    });
    const nonHttpLog = JSON.stringify({
      level: 50,
      module: 'worker',
      status: 500,
      msg: 'unrelated worker status field',
    });

    expect(isServer5xxLogLine(http200)).toBe(false);
    expect(isServer5xxLogLine(http400)).toBe(false);
    expect(isServer5xxLogLine(http500)).toBe(true);
    expect(isServer5xxLogLine(http502)).toBe(true);
    expect(isServer5xxLogLine(nonHttpLog)).toBe(false);

    const counter = createServer5xxLineCounter();
    const half = Math.floor(http500.length / 2);
    counter.pushChunk(`${http200}\n${http400}\n${http500.slice(0, half)}`);
    expect(counter.count()).toBe(0);
    counter.pushChunk(`${http500.slice(half)}\n${nonHttpLog}\n${http502}`);
    expect(counter.count()).toBe(1);
    expect(counter.flush()).toBe(2);
  });

  it('produces an OpenAI stub payload matching aiExtractionResponseSchema', () => {
    expect(() => aiExtractionResponseSchema.parse(MOCK_AI_EXTRACTION_RESPONSE)).not.toThrow();
  });
});
