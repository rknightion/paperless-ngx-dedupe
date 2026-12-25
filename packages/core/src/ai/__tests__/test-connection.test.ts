import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabaseWithHandle, type AppDatabase } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { document, documentContent } from '../../schema/sqlite/documents.js';
import { updateAutomationSchedule } from '../../scheduler/settings.js';
import { setAiConfig } from '../config.js';
import { reserveAiBudget } from '../budget.js';
import { AiExtractionError, type AiProviderInterface } from '../providers/types.js';
import { classifyAiConnectionError, testAiConnection } from '../test-connection.js';

const syntheticOutput = {
  title: 'Sample Invoice 2026-01',
  correspondent: 'Example Utility Co',
  documentType: 'Invoice',
  tags: ['utilities'],
  customFields: [],
  confidence: { title: 0.9, correspondent: 0.9, documentType: 0.9, tags: 0.8 },
  evidence: 'Sample Invoice 2026-01',
};

describe('testAiConnection', () => {
  let db: AppDatabase;
  let sqlite: Database.Database;

  beforeEach(async () => {
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    sqlite = handle.sqlite;
    await migrateDatabase(sqlite);
  });

  it('sends only synthetic input (never stored document content) on the configured API style', async () => {
    const secretDocumentText = 'CONFIDENTIAL_REAL_DOCUMENT_CONTENT_DO_NOT_SEND';
    db.insert(document)
      .values({
        id: 'doc-secret',
        paperlessId: 99,
        title: 'Secret Real Title',
        syncedAt: '2026-01-01T00:00:00Z',
      })
      .run();
    db.insert(documentContent)
      .values({
        documentId: 'doc-secret',
        contentHash: 'hash',
        normalizedText: secretDocumentText,
        wordCount: 5,
      })
      .run();

    setAiConfig(db, { model: 'custom-gateway-model' });

    const calls: Array<{
      apiKey: string | undefined;
      model: string;
      apiStyle: string | undefined;
      systemPrompt: string;
      userPrompt: string;
    }> = [];

    const providerFactory = vi.fn(async (apiKey, model, opts): Promise<AiProviderInterface> => ({
      provider: 'openai',
      async extract(request) {
        calls.push({
          apiKey,
          model,
          apiStyle: opts.apiStyle,
          systemPrompt: request.systemPrompt,
          userPrompt: request.userPrompt,
        });
        return {
          response: syntheticOutput,
          usage: { promptTokens: 42, completionTokens: 28 },
        };
      },
    }));

    const result = await testAiConnection({
      db,
      sqlite,
      apiKey: 'sk-test-secret',
      baseURL: 'https://gateway.example.test/v1',
      apiStyle: 'chat',
      providerFactory,
    });

    expect(result).toEqual({
      connected: true,
      model: 'custom-gateway-model',
      apiStyle: 'chat',
      usage: { promptTokens: 42, completionTokens: 28 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].model).toBe('custom-gateway-model');
    expect(calls[0].apiStyle).toBe('chat');
    expect(calls[0].systemPrompt).not.toContain(secretDocumentText);
    expect(calls[0].userPrompt).not.toContain(secretDocumentText);
    expect(calls[0].userPrompt).not.toContain('Secret Real Title');
  });

  it('uses responses API style by default and exercises responses.parse via OpenAiProvider', async () => {
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      expect(String(input)).toBe('https://api.openai.com/v1/responses');
      return new Response(
        JSON.stringify({
          id: 'resp-test',
          object: 'response',
          status: 'completed',
          model: 'gpt-6-luna',
          service_tier: 'default',
          output: [
            {
              id: 'msg-test',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [
                { type: 'output_text', text: JSON.stringify(syntheticOutput), annotations: [] },
              ],
            },
          ],
          usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await testAiConnection({
        db,
        sqlite,
        apiKey: 'sk-test-secret',
        apiStyle: 'responses',
      });
      expect(result).toEqual({
        connected: true,
        model: 'gpt-6-luna',
        apiStyle: 'responses',
        usage: { promptTokens: 40, completionTokens: 20 },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('counts usage against the configured AI monthly budget and refuses cleanly when exhausted', async () => {
    setAiConfig(db, {
      model: 'custom-local-model',
      customInputPricePerMTok: 10,
      customOutputPricePerMTok: 20,
    });
    updateAutomationSchedule(sqlite, {
      task: 'ai_processing',
      enabled: true,
      cadence: { kind: 'daily', hour: 3, minute: 0 },
      timezone: 'UTC',
      ai: { monthlyBudgetUsd: 0.05, maxDocumentsPerRun: 25 },
    });

    const extract = vi.fn(async () => ({
      response: syntheticOutput,
      usage: { promptTokens: 50, completionTokens: 25 },
    }));

    const first = await testAiConnection({
      db,
      sqlite,
      baseURL: 'http://localhost:11434/v1',
      apiStyle: 'chat',
      providerFactory: async () => ({ provider: 'openai', extract }),
    });
    expect(first.connected).toBe(true);
    expect(extract).toHaveBeenCalledTimes(1);

    const rows = sqlite
      .prepare('SELECT status, actual_cost_usd AS actualCostUsd FROM ai_budget_reservation')
      .all() as Array<{ status: string; actualCostUsd: number }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('reconciled');
    expect(rows[0].actualCostUsd).toBeGreaterThan(0);

    // Exhaust the remaining monthly budget
    reserveAiBudget(sqlite, {
      dispatchIntentId: 'exhaust-intent',
      scheduleId: 'automation-ai_processing',
      requestKey: 'exhaust-key',
      ownerToken: 'exhaust-owner',
      model: 'custom-local-model',
      pricing: {
        inputPerToken: 0.0005,
        outputPerToken: 0.0005,
        cacheReadPerToken: null,
        cacheCreationPerToken: null,
      },
      promptTokens: 80,
      maxOutputTokens: 10,
      monthlyBudgetUsd: 0.05,
    });

    const refused = await testAiConnection({
      db,
      sqlite,
      baseURL: 'http://localhost:11434/v1',
      apiStyle: 'chat',
      providerFactory: async () => ({ provider: 'openai', extract }),
    });
    expect(refused).toMatchObject({
      connected: false,
      category: 'budget_exceeded',
    });
    // Provider must NOT be called when budget is exhausted
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('redacts provider failures into structured categories without raw error text or secrets', async () => {
    const secretKey = 'sk-must-not-leak';
    const privateHost = 'https://ai.private.internal/v1';

    const authFailure = await testAiConnection({
      db,
      sqlite,
      apiKey: secretKey,
      baseURL: privateHost,
      apiStyle: 'responses',
      providerFactory: async () => ({
        provider: 'openai',
        async extract() {
          throw Object.assign(new Error(`401 Invalid API key ${secretKey} at ${privateHost}`), {
            status: 401,
          });
        },
      }),
    });
    expect(authFailure).toMatchObject({ connected: false, category: 'authentication' });
    expect(JSON.stringify(authFailure)).not.toContain(secretKey);
    expect(JSON.stringify(authFailure)).not.toContain('ai.private.internal');

    const styleMismatch = await testAiConnection({
      db,
      sqlite,
      apiKey: secretKey,
      baseURL: privateHost,
      apiStyle: 'responses',
      providerFactory: async () => ({
        provider: 'openai',
        async extract() {
          throw Object.assign(new Error(`404 Not Found: /responses on ${privateHost}`), {
            status: 404,
          });
        },
      }),
    });
    expect(styleMismatch).toMatchObject({ connected: false, category: 'api_style_mismatch' });
    expect(JSON.stringify(styleMismatch)).not.toContain('ai.private.internal');
  });

  it('classifies timeout, tls, rate_limit, quota_exceeded, invalid_response, unreachable, and http_error', () => {
    const timeoutCause = Object.assign(new Error('Request timed out'), {
      name: 'APIConnectionTimeoutError',
    });
    const tlsCause = Object.assign(new Error('self-signed certificate'), {
      code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    });

    expect(
      classifyAiConnectionError(
        new AiExtractionError(
          'provider_unavailable',
          'timed out',
          undefined,
          undefined,
          undefined,
          {
            cause: timeoutCause,
          },
        ),
        { apiStyle: 'responses', hasBaseUrl: false },
      ),
    ).toBe('timeout');

    expect(
      classifyAiConnectionError(
        new AiExtractionError(
          'provider_unavailable',
          'tls error',
          undefined,
          undefined,
          undefined,
          {
            cause: tlsCause,
          },
        ),
        { apiStyle: 'chat', hasBaseUrl: true },
      ),
    ).toBe('tls');

    expect(
      classifyAiConnectionError(new AiExtractionError('rate_limit', '429'), {
        apiStyle: 'responses',
        hasBaseUrl: false,
      }),
    ).toBe('rate_limit');

    expect(
      classifyAiConnectionError(new AiExtractionError('quota_exceeded', 'quota'), {
        apiStyle: 'responses',
        hasBaseUrl: false,
      }),
    ).toBe('quota_exceeded');

    expect(
      classifyAiConnectionError(new AiExtractionError('schema_mismatch', 'bad schema'), {
        apiStyle: 'chat',
        hasBaseUrl: true,
      }),
    ).toBe('invalid_response');

    expect(
      classifyAiConnectionError(
        new AiExtractionError('provider_unavailable', 'connect ECONNREFUSED'),
        { apiStyle: 'chat', hasBaseUrl: true },
      ),
    ).toBe('unreachable');

    expect(
      classifyAiConnectionError(Object.assign(new Error('Bad request'), { status: 400 }), {
        apiStyle: 'chat',
        hasBaseUrl: true,
      }),
    ).toBe('http_error');
  });

  it('does not recommend raising AI_OPENAI_TIMEOUT_MS above the 15s connection test cap', async () => {
    const timeoutProvider = async () => ({
      provider: 'openai' as const,
      async extract() {
        throw Object.assign(new Error('Request timed out'), {
          name: 'APIConnectionTimeoutError',
        });
      },
    });

    const atCapOrHigher = await testAiConnection({
      db,
      sqlite,
      apiKey: 'sk-test-key',
      timeoutMs: 900_000,
      providerFactory: timeoutProvider,
    });
    expect(atCapOrHigher).toMatchObject({ connected: false, category: 'timeout' });
    if (!atCapOrHigher.connected) {
      expect(atCapOrHigher.hint).toContain('15 seconds');
      expect(atCapOrHigher.hint).not.toContain('AI_OPENAI_TIMEOUT_MS');
    }

    const defaultTimeout = await testAiConnection({
      db,
      sqlite,
      apiKey: 'sk-test-key',
      providerFactory: timeoutProvider,
    });
    expect(defaultTimeout).toMatchObject({ connected: false, category: 'timeout' });
    if (!defaultTimeout.connected) {
      expect(defaultTimeout.hint).toContain('15 seconds');
      expect(defaultTimeout.hint).not.toContain('AI_OPENAI_TIMEOUT_MS');
    }

    const belowCap = await testAiConnection({
      db,
      sqlite,
      apiKey: 'sk-test-key',
      timeoutMs: 5_000,
      providerFactory: timeoutProvider,
    });
    expect(belowCap).toMatchObject({ connected: false, category: 'timeout' });
    if (!belowCap.connected) {
      expect(belowCap.hint).toContain('AI_OPENAI_TIMEOUT_MS');
      expect(belowCap.hint).toContain('15 seconds');
    }
  });
});
