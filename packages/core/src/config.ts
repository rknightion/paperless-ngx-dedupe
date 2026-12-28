import { z } from 'zod';
import { isCloudflareOpenAiGateway } from './ai/providers/openai-capabilities.js';
import { isIP } from 'node:net';

function validProxyCidrs(value: string | undefined): boolean {
  return Boolean(
    value?.split(',').every((entry) => {
      const parts = entry.trim().split('/');
      const [address, prefix] = parts;
      const family = isIP(address);
      return (
        parts.length === 2 &&
        family !== 0 &&
        /^\d+$/.test(prefix ?? '') &&
        Number(prefix) <= (family === 4 ? 32 : 128)
      );
    }),
  );
}

const configSchema = z
  .object({
    DATABASE_URL: z.string().default('./data/paperless-ngx-dedupe.db'),
    PAPERLESS_URL: z.url({ error: 'PAPERLESS_URL must be a valid URL' }),
    // Only for links opened in the browser; API calls always use PAPERLESS_URL.
    PAPERLESS_PUBLIC_URL: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z
        .url({
          protocol: /^https?$/,
          error: 'PAPERLESS_PUBLIC_URL must be an absolute http or https URL',
        })
        .optional(),
    ),
    PAPERLESS_API_TOKEN: z.string().optional(),
    PAPERLESS_READ_ONLY: z
      .string()
      .default('false')
      .transform((value) => value === 'true'),
    PAPERLESS_USERNAME: z.string().optional(),
    PAPERLESS_PASSWORD: z.string().optional(),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    CORS_ALLOW_ORIGIN: z.string().default(''),
    ORIGIN: z.string().optional(),
    APP_AUTH_MODE: z.enum(['none', 'basic', 'proxy']).default('none'),
    APP_AUTH_USERNAME: z.string().optional(),
    APP_AUTH_PASSWORD: z.string().optional(),
    APP_API_TOKEN: z.string().optional(),
    APP_AUTH_PROXY_HEADER: z
      .string()
      .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, {
        error: 'APP_AUTH_PROXY_HEADER must be a valid HTTP header name',
      })
      .default('Remote-User'),
    APP_AUTH_TRUSTED_PROXIES: z.string().optional(),
    NOTIFY_URL: z.preprocess((value) => (value === '' ? undefined : value), z.url().optional()),
    NOTIFY_FORMAT: z.enum(['json', 'ntfy', 'apprise']).default('json'),
    NOTIFY_AUTH_HEADER: z.string().optional(),
    AUTO_MIGRATE: z
      .string()
      .default('true')
      .transform((v) => v === 'true'),
    PAPERLESS_METRICS_ENABLED: z
      .string()
      .default('false')
      .transform((v) => v === 'true'),
    PAPERLESS_METRICS_COLLECTORS: z.string().optional(),
    ALLOWED_HOSTS: z.string().optional(),
    AI_ENABLED: z
      .string()
      .default('false')
      .transform((v) => v === 'true'),
    AI_OPENAI_API_KEY: z.string().optional(),
    AI_OPENAI_GATEWAY_TOKEN: z.string().optional(),
    AI_OPENAI_API_STYLE: z.enum(['responses', 'chat']).default('responses'),
    AI_OPENAI_BASE_URL: z
      .url({
        protocol: /^https?$/,
        error: 'AI_OPENAI_BASE_URL must be an absolute http or https URL',
      })
      .optional(),
    AI_OPENAI_TIMEOUT_MS: z
      .string()
      .regex(/^[1-9]\d*$/, {
        error: 'AI_OPENAI_TIMEOUT_MS must be a positive integer (milliseconds)',
      })
      .transform((v) => Number(v))
      .optional(),
    AI_BULK_ALL_ENABLED: z
      .string()
      .default('false')
      .transform((v) => v === 'true'),
    FARO_ENABLED: z
      .string()
      .default('false')
      .transform((v) => v === 'true'),
    FARO_COLLECTOR_URL: z.string().optional(),
    PYROSCOPE_ENABLED: z
      .string()
      .default('false')
      .transform((v) => v === 'true'),
    PYROSCOPE_SERVER_ADDRESS: z.string().optional(),
    PYROSCOPE_BASIC_AUTH_USER: z.string().optional(),
    PYROSCOPE_BASIC_AUTH_PASSWORD: z.string().optional(),
    OTEL_SERVICE_NAMESPACE: z.string().default('paperless-dedupe'),
  })
  .refine(
    (data) => data.PAPERLESS_API_TOKEN || (data.PAPERLESS_USERNAME && data.PAPERLESS_PASSWORD),
    {
      error:
        'At least one authentication method is required: PAPERLESS_API_TOKEN or both PAPERLESS_USERNAME and PAPERLESS_PASSWORD',
      path: ['PAPERLESS_API_TOKEN'],
    },
  )
  .refine((data) => !data.AI_ENABLED || data.AI_OPENAI_API_KEY || data.AI_OPENAI_BASE_URL, {
    error: 'When AI_ENABLED=true, AI_OPENAI_API_KEY or AI_OPENAI_BASE_URL is required',
    path: ['AI_ENABLED'],
  })
  .refine(
    (data) =>
      !data.AI_OPENAI_GATEWAY_TOKEN ||
      isCloudflareOpenAiGateway(data.AI_OPENAI_BASE_URL, data.AI_OPENAI_GATEWAY_TOKEN),
    {
      error:
        'AI_OPENAI_GATEWAY_TOKEN requires AI_OPENAI_BASE_URL to be an https Cloudflare AI Gateway OpenAI route',
      path: ['AI_OPENAI_GATEWAY_TOKEN'],
    },
  )
  .refine(
    (data) => data.APP_AUTH_MODE !== 'basic' || (data.APP_AUTH_USERNAME && data.APP_AUTH_PASSWORD),
    {
      error: 'APP_AUTH_MODE=basic requires APP_AUTH_USERNAME and APP_AUTH_PASSWORD',
      path: ['APP_AUTH_MODE'],
    },
  )
  .refine(
    (data) => data.APP_AUTH_MODE !== 'proxy' || validProxyCidrs(data.APP_AUTH_TRUSTED_PROXIES),
    {
      error: 'APP_AUTH_MODE=proxy requires valid APP_AUTH_TRUSTED_PROXIES CIDRs',
      path: ['APP_AUTH_TRUSTED_PROXIES'],
    },
  )
  .refine((data) => !data.FARO_ENABLED || data.FARO_COLLECTOR_URL, {
    error: 'When FARO_ENABLED=true, FARO_COLLECTOR_URL is required',
    path: ['FARO_ENABLED'],
  })
  .refine((data) => !data.PYROSCOPE_ENABLED || data.PYROSCOPE_SERVER_ADDRESS, {
    error: 'When PYROSCOPE_ENABLED=true, PYROSCOPE_SERVER_ADDRESS is required',
    path: ['PYROSCOPE_ENABLED'],
  });

export type AppConfig = z.infer<typeof configSchema>;

/** Base URL for links to Paperless-NGX that the browser follows, without a trailing slash. */
export function paperlessLinkUrl(
  config: Pick<AppConfig, 'PAPERLESS_URL' | 'PAPERLESS_PUBLIC_URL'>,
): string {
  return (config.PAPERLESS_PUBLIC_URL ?? config.PAPERLESS_URL).replace(/\/+$/, '');
}

export function parseConfig(env: Record<string, string | undefined>): AppConfig {
  const result = configSchema.safeParse(env);

  if (!result.success) {
    const errors = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Configuration validation failed:\n${errors}`);
  }

  return result.data;
}
