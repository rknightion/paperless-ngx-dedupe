import { z } from 'zod';
import type { PaperlessCustomFieldValue } from '../../paperless/types.js';

export interface AiCustomFieldRecommendation {
  fieldId: number;
  fieldName?: string;
  value: PaperlessCustomFieldValue;
  confidence: number;
  evidence: string;
}

export interface AiExtractionRequest {
  systemPrompt: string;
  userPrompt: string;
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
  maxOutputTokens?: number;
}

export interface AiExtractionResponse {
  title: string | null;
  correspondent: string | null;
  documentType: string | null;
  tags: string[];
  created?: string | null;
  customFields?: AiCustomFieldRecommendation[];
  confidence: {
    title: number;
    correspondent: number;
    documentType: number;
    tags: number;
    created?: number;
  };
  evidence: string;
}

export interface AiProviderUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  serviceTier?: string;
}

export interface RateLimitInfo {
  limitTokens: number;
  remainingTokens: number;
  resetTokensMs: number;
}

export interface AiExtractionResult {
  response: AiExtractionResponse;
  usage: AiProviderUsage;
  rateLimit?: RateLimitInfo;
}

export interface AiProviderInterface {
  readonly provider: 'openai';
  extract(request: AiExtractionRequest): Promise<AiExtractionResult>;
}

export type AiFailureType =
  | 'refusal'
  | 'schema_mismatch'
  | 'timeout'
  | 'max_tokens'
  | 'provider_unavailable'
  | 'rate_limit'
  | 'quota_exceeded'
  | 'no_content'
  | 'no_suggestions';

export class AiExtractionError extends Error {
  constructor(
    public readonly failureType: AiFailureType,
    message: string,
    public readonly requestId?: string,
    public readonly retryAfterMs?: number,
    public readonly usage?: AiProviderUsage,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AiExtractionError';
  }
}

/**
 * Strict structured-output schema sent to OpenAI Responses and Chat APIs.
 * Every property is required (with nullable types where absent values are allowed)
 * so strict JSON Schema validation never emits unsupported `default` keywords.
 */
export const aiExtractionResponseSchema = z.object({
  title: z.string().nullable(),
  correspondent: z.string().nullable(),
  documentType: z.string().nullable(),
  tags: z.array(z.string()).max(5),
  created: z.string().nullable(),
  customFields: z.array(
    z.object({
      fieldId: z.number().int(),
      value: z.union([z.string(), z.number(), z.boolean(), z.array(z.number()), z.null()]),
      confidence: z.number().min(0).max(1),
      evidence: z.string().max(500),
    }),
  ),
  confidence: z.object({
    title: z.number().min(0).max(1),
    correspondent: z.number().min(0).max(1),
    documentType: z.number().min(0).max(1),
    tags: z.number().min(0).max(1),
    created: z.number().min(0).max(1),
  }),
  evidence: z.string(),
});

/**
 * Response parser tolerant of saved custom prompts or non-strict OpenAI-compatible
 * endpoints that omit `created` or `confidence.created`.
 * Keeps `confidence.created` omitted (`undefined`) when absent so 4-field confidence
 * averages are not diluted by a synthetic 0.
 */
export const aiExtractionResponseParseSchema = aiExtractionResponseSchema.extend({
  created: z.string().nullable().default(null),
  confidence: aiExtractionResponseSchema.shape.confidence.extend({
    created: z.number().min(0).max(1).optional(),
  }),
});
