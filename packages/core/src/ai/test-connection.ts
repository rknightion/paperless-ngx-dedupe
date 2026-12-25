import type Database from 'better-sqlite3';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { type AppDatabase } from '../db/client.js';
import { createLogger } from '../logger.js';
import { getAutomationSettings } from '../scheduler/settings.js';
import {
  AiBudgetExceededError,
  AiBudgetInvariantError,
  UnknownAiModelPricingError,
  UnsupportedAiModelEncodingError,
  countAiPromptTokens,
  reconcileAiBudgetReservation,
  reserveAiBudget,
} from './budget.js';
import { getAiConfig } from './config.js';
import { getExactModelPricing, type ModelPricing } from './costs.js';
import { createAiProvider } from './providers/factory.js';
import { type OpenAiProviderOptions } from './providers/openai.js';
import { usesOpenAiApi } from './providers/openai-capabilities.js';
import {
  AiExtractionError,
  type AiExtractionRequest,
  type AiProviderInterface,
} from './providers/types.js';

const logger = createLogger('ai-test-connection');

export const AI_CONNECTION_TEST_SCHEDULE_ID = 'automation-ai_processing';
export const AI_CONNECTION_TEST_TIMEOUT_MS = 15_000;

export const AI_CONNECTION_FAILURE_CATEGORIES = [
  'authentication',
  'timeout',
  'tls',
  'unreachable',
  'rate_limit',
  'quota_exceeded',
  'budget_exceeded',
  'api_style_mismatch',
  'invalid_response',
  'http_error',
  'configuration',
] as const;

export type AiConnectionFailureCategory = (typeof AI_CONNECTION_FAILURE_CATEGORIES)[number];

export interface AiConnectionTestSuccess {
  connected: true;
  model: string;
  apiStyle: 'responses' | 'chat';
  usage: {
    promptTokens: number;
    completionTokens: number;
  };
}

export interface AiConnectionTestFailure {
  connected: false;
  category: AiConnectionFailureCategory;
  message: string;
  hint: string;
}

export type AiConnectionTestResult = AiConnectionTestSuccess | AiConnectionTestFailure;

export interface TestAiConnectionOptions {
  db: AppDatabase;
  sqlite: Database.Database;
  apiKey?: string;
  baseURL?: string;
  gatewayToken?: string;
  apiStyle?: 'responses' | 'chat';
  timeoutMs?: number;
  model?: string;
  providerFactory?: (
    apiKey: string | undefined,
    model: string,
    options: OpenAiProviderOptions,
  ) => Promise<AiProviderInterface>;
}

const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const TLS_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const AI_FAILURE_DETAILS: Record<AiConnectionFailureCategory, { message: string; hint: string }> = {
  authentication: {
    message: 'AI provider authentication failed (authentication)',
    hint: 'Check AI_OPENAI_API_KEY and AI_OPENAI_GATEWAY_TOKEN in your environment.',
  },
  timeout: {
    message: 'AI provider request timed out (timeout)',
    hint: 'Verify the AI endpoint is responsive and increase AI_OPENAI_TIMEOUT_MS if needed.',
  },
  tls: {
    message: 'AI provider TLS verification failed (tls)',
    hint: 'Check the HTTPS certificate and trusted CA certificates for AI_OPENAI_BASE_URL.',
  },
  unreachable: {
    message: 'AI provider is unreachable (unreachable)',
    hint: 'Verify network connectivity and AI_OPENAI_BASE_URL.',
  },
  rate_limit: {
    message: 'AI provider rate limit reached (rate_limit)',
    hint: 'Wait briefly and retry, or check provider rate limits.',
  },
  quota_exceeded: {
    message: 'AI provider quota exceeded (quota_exceeded)',
    hint: 'Check billing and quota limits with your AI provider.',
  },
  budget_exceeded: {
    message: 'Monthly AI budget exhausted (budget_exceeded)',
    hint: 'Increase the AI monthly budget under Settings > Automation to run further AI requests.',
  },
  api_style_mismatch: {
    message: 'AI endpoint rejected the configured API style (api_style_mismatch)',
    hint: 'This endpoint may not support the Responses API. Try setting AI_OPENAI_API_STYLE=chat or verify the model ID.',
  },
  invalid_response: {
    message: 'AI provider returned invalid structured output (invalid_response)',
    hint: 'Verify the selected model supports JSON-schema structured outputs on the configured API style.',
  },
  http_error: {
    message: 'AI provider returned an HTTP error (http_error)',
    hint: 'Verify the model ID, AI_OPENAI_BASE_URL, and AI_OPENAI_API_STYLE.',
  },
  configuration: {
    message: 'AI provider configuration is incomplete (configuration)',
    hint: 'Verify AI_OPENAI_API_KEY or AI_OPENAI_BASE_URL, model ID, and pricing configuration.',
  },
};

export function buildAiConnectionTestRequest(useOpenAiDefaults: boolean): AiExtractionRequest {
  return {
    systemPrompt:
      'Return a valid JSON classification object matching the required schema for this synthetic connectivity check.',
    userPrompt:
      'Synthetic connectivity check. Title: "Sample Invoice 2026-01". Content: "Invoice #0001 from Example Utility Co for Jan 2026."',
    ...(useOpenAiDefaults ? { reasoningEffort: 'none' as const } : {}),
    maxOutputTokens: 300,
  };
}

function collectErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current !== undefined && current !== null && !seen.has(current) && chain.length < 8) {
    seen.add(current);
    chain.push(current);
    current =
      typeof current === 'object' && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }

  return chain;
}

function errorStatusOf(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null || !('status' in value)) {
    return undefined;
  }
  const status = (value as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

function errorCodeOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !('code' in value)) {
    return undefined;
  }
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function isTimeoutError(chain: unknown[]): boolean {
  return chain.some((entry) => {
    if (
      entry instanceof Error &&
      (entry.name === 'APIConnectionTimeoutError' ||
        entry.name === 'TimeoutError' ||
        entry.name === 'AbortError')
    ) {
      return true;
    }
    const code = errorCodeOf(entry);
    return code !== undefined && TIMEOUT_ERROR_CODES.has(code);
  });
}

function isTlsError(chain: unknown[]): boolean {
  return chain.some((entry) => {
    const code = errorCodeOf(entry);
    if (
      code &&
      (TLS_ERROR_CODES.has(code) || code.startsWith('ERR_TLS_') || code.startsWith('ERR_SSL_'))
    ) {
      return true;
    }
    if (entry instanceof Error) {
      return /\b(?:certificate|ssl|tls|self[- ]signed|unable to verify)\b/i.test(entry.message);
    }
    return false;
  });
}

export function classifyAiConnectionError(
  error: unknown,
  context: { apiStyle: 'responses' | 'chat'; hasBaseUrl: boolean },
): AiConnectionFailureCategory {
  const chain = collectErrorChain(error);

  if (chain.some((entry) => entry instanceof AiBudgetExceededError)) {
    return 'budget_exceeded';
  }
  if (
    chain.some(
      (entry) =>
        entry instanceof UnknownAiModelPricingError ||
        entry instanceof UnsupportedAiModelEncodingError,
    )
  ) {
    return 'configuration';
  }

  for (const entry of chain) {
    const status = errorStatusOf(entry);
    if (status === 401 || status === 403) return 'authentication';
    if (status === 429) {
      if (errorCodeOf(entry) === 'insufficient_quota') return 'quota_exceeded';
      if (entry instanceof AiExtractionError && entry.failureType === 'quota_exceeded') {
        return 'quota_exceeded';
      }
      return 'rate_limit';
    }
    if (status === 405 || status === 501) {
      return context.apiStyle === 'responses' ? 'api_style_mismatch' : 'http_error';
    }
    if (status === 404 && context.apiStyle === 'responses' && context.hasBaseUrl) {
      return 'api_style_mismatch';
    }
    if (status === 408) return 'timeout';
  }

  for (const entry of chain) {
    if (entry instanceof AiExtractionError) {
      switch (entry.failureType) {
        case 'quota_exceeded':
          return 'quota_exceeded';
        case 'rate_limit':
          return 'rate_limit';
        case 'timeout':
          return 'timeout';
        case 'refusal':
        case 'schema_mismatch':
        case 'max_tokens':
          return 'invalid_response';
        case 'provider_unavailable':
          break;
        default:
          return 'invalid_response';
      }
    }
  }

  if (isTimeoutError(chain)) {
    return 'timeout';
  }
  if (isTlsError(chain)) {
    return 'tls';
  }
  if (chain.some((entry) => entry instanceof SyntaxError || entry instanceof z.ZodError)) {
    return 'invalid_response';
  }

  for (const entry of chain) {
    const status = errorStatusOf(entry);
    if (status !== undefined) {
      return 'http_error';
    }
  }

  if (
    chain.some(
      (entry) =>
        entry instanceof Error &&
        (entry.name === 'APIConnectionError' ||
          entry instanceof TypeError ||
          entry instanceof AiExtractionError),
    )
  ) {
    return 'unreachable';
  }

  return 'http_error';
}

export function describeAiFailure(category: AiConnectionFailureCategory): {
  category: AiConnectionFailureCategory;
  message: string;
  hint: string;
} {
  const details = AI_FAILURE_DETAILS[category];
  return {
    category,
    message: details.message,
    hint: details.hint,
  };
}

export function describeAiConnectionFailure(
  category: AiConnectionFailureCategory,
  options?: { configuredTimeoutMs?: number },
): AiConnectionTestFailure {
  const details = describeAiFailure(category);
  if (category === 'timeout') {
    const capSeconds = Math.round(AI_CONNECTION_TEST_TIMEOUT_MS / 1_000);
    const belowCap =
      options?.configuredTimeoutMs !== undefined &&
      options.configuredTimeoutMs < AI_CONNECTION_TEST_TIMEOUT_MS;
    return {
      connected: false,
      ...details,
      hint: belowCap
        ? `Verify the AI endpoint is responsive, or increase AI_OPENAI_TIMEOUT_MS (connection tests are capped at ${capSeconds} seconds).`
        : `Connection tests time out after ${capSeconds} seconds. Verify the AI endpoint and model respond quickly, or check network latency.`,
    };
  }
  return {
    connected: false,
    ...details,
  };
}

export function resolveBudgetModelPricing(
  db: AppDatabase,
  model: string,
  baseURL: string | undefined,
  gatewayToken: string | undefined,
): ModelPricing | null {
  const cachedOrEnvPricing = getExactModelPricing(db, model);
  if (cachedOrEnvPricing) {
    return cachedOrEnvPricing;
  }
  if (!usesOpenAiApi(baseURL, gatewayToken)) {
    const { customInputPricePerMTok, customOutputPricePerMTok } = getAiConfig(db);
    return {
      inputPerToken: customInputPricePerMTok / 1_000_000,
      outputPerToken: customOutputPricePerMTok / 1_000_000,
      cacheReadPerToken: null,
      cacheCreationPerToken: null,
    };
  }
  return null;
}

export function shouldReconcileZeroOnFailure(
  category: AiConnectionFailureCategory,
  error: unknown,
): boolean {
  if (
    category === 'authentication' ||
    category === 'tls' ||
    category === 'unreachable' ||
    category === 'rate_limit' ||
    category === 'quota_exceeded' ||
    category === 'api_style_mismatch'
  ) {
    return true;
  }
  const chain = collectErrorChain(error);
  return chain.some((entry) => {
    const status = errorStatusOf(entry);
    return status !== undefined && [400, 401, 403, 404, 405, 422, 501].includes(status);
  });
}

export async function testAiConnection(
  options: TestAiConnectionOptions,
): Promise<AiConnectionTestResult> {
  const aiConfig = getAiConfig(options.db);
  const model = (options.model ?? aiConfig.model).trim();
  const apiStyle = options.apiStyle ?? 'responses';

  if (!model || model.length > 200) {
    return describeAiConnectionFailure('configuration');
  }

  if (!options.apiKey && !options.baseURL) {
    return describeAiConnectionFailure('configuration');
  }

  const useOpenAiDefaults = usesOpenAiApi(options.baseURL, options.gatewayToken);
  const request = buildAiConnectionTestRequest(useOpenAiDefaults);
  const automation = getAutomationSettings(options.sqlite);
  const monthlyBudgetUsd = automation.ai.monthlyBudgetUsd;
  const enforceBudget = monthlyBudgetUsd > 0 || automation.schedules.ai_processing.enabled;

  let reservationId: string | undefined;
  if (enforceBudget) {
    if (monthlyBudgetUsd <= 0) {
      return describeAiConnectionFailure('budget_exceeded');
    }
    const pricing = resolveBudgetModelPricing(
      options.db,
      model,
      options.baseURL,
      options.gatewayToken,
    );
    if (!pricing) {
      return describeAiConnectionFailure('configuration');
    }
    try {
      const promptTokens = await countAiPromptTokens(request, model, {
        apiStyle,
        baseURL: options.baseURL,
        gatewayToken: options.gatewayToken,
      });
      const testId = nanoid();
      const reservation = reserveAiBudget(options.sqlite, {
        dispatchIntentId: `ai-connection-test:${testId}`,
        scheduleId: AI_CONNECTION_TEST_SCHEDULE_ID,
        requestKey: `ai-connection-test:${testId}`,
        ownerToken: `ai-connection-test:${testId}`,
        model,
        pricing,
        promptTokens,
        maxOutputTokens: request.maxOutputTokens ?? 300,
        monthlyBudgetUsd,
      });
      reservationId = reservation.id;
    } catch (error) {
      const category = classifyAiConnectionError(error, {
        apiStyle,
        hasBaseUrl: Boolean(options.baseURL),
      });
      return describeAiConnectionFailure(category);
    }
  }

  try {
    const provider = await (options.providerFactory ?? createAiProvider)(options.apiKey, model, {
      apiStyle,
      baseURL: options.baseURL,
      gatewayToken: options.gatewayToken,
      maxRetries: 0,
      timeoutMs: Math.min(
        options.timeoutMs ?? AI_CONNECTION_TEST_TIMEOUT_MS,
        AI_CONNECTION_TEST_TIMEOUT_MS,
      ),
    });
    const result = await provider.extract(request);

    if (reservationId) {
      try {
        reconcileAiBudgetReservation(options.sqlite, reservationId, result.usage);
      } catch (error) {
        if (!(error instanceof AiBudgetInvariantError)) throw error;
        logger.warn(
          { err: error },
          'AI connection test usage exceeded the reserved budget upper bound',
        );
      }
    }

    return {
      connected: true,
      model,
      apiStyle,
      usage: {
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
      },
    };
  } catch (error) {
    const category = classifyAiConnectionError(error, {
      apiStyle,
      hasBaseUrl: Boolean(options.baseURL),
    });

    if (reservationId) {
      try {
        if (error instanceof AiExtractionError && error.usage) {
          reconcileAiBudgetReservation(options.sqlite, reservationId, error.usage);
        } else if (shouldReconcileZeroOnFailure(category, error)) {
          reconcileAiBudgetReservation(options.sqlite, reservationId, {
            promptTokens: 0,
            completionTokens: 0,
          });
        }
      } catch (settlementError) {
        logger.warn({ err: settlementError }, 'Failed to settle AI connection test reservation');
      }
    }

    return describeAiConnectionFailure(category, { configuredTimeoutMs: options.timeoutMs });
  }
}
