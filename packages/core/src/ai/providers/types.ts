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

export const EXTRACTION_JSON_SCHEMA = {
  type: 'object' as const,
  properties: {
    title: {
      type: ['string', 'null'] as const,
      description:
        'A clear, descriptive document name/title, or null if no meaningful title can be determined',
    },
    correspondent: {
      type: ['string', 'null'] as const,
      description: 'The person or organization this document relates to, or null if unclear',
    },
    documentType: {
      type: ['string', 'null'] as const,
      description:
        'The category of document (e.g., Invoice, Receipt, Contract), or null if unclear',
    },
    tags: {
      type: 'array' as const,
      items: { type: 'string' as const },
      description: 'Up to 5 relevant descriptive labels',
      maxItems: 5,
    },
    created: {
      type: ['string', 'null'] as const,
      description:
        'The document issue or creation date in ISO YYYY-MM-DD format, or null if no clear single calendar date is present',
    },
    customFields: {
      type: 'array' as const,
      items: {
        type: 'object' as const,
        properties: {
          fieldId: { type: 'integer' as const },
          value: {
            anyOf: [
              { type: 'string' as const },
              { type: 'number' as const },
              { type: 'boolean' as const },
              { type: 'array' as const, items: { type: 'integer' as const } },
              { type: 'null' as const },
            ],
          },
          confidence: { type: 'number' as const, minimum: 0, maximum: 1 },
          evidence: { type: 'string' as const, maxLength: 500 },
        },
        required: ['fieldId', 'value', 'confidence', 'evidence'] as const,
        additionalProperties: false,
      },
    },
    confidence: {
      type: 'object' as const,
      properties: {
        title: {
          type: 'number' as const,
          description: 'Confidence score for the suggested title (0.0 to 1.0)',
          minimum: 0,
          maximum: 1,
        },
        correspondent: {
          type: 'number' as const,
          description: 'Confidence score for the correspondent classification (0.0 to 1.0)',
          minimum: 0,
          maximum: 1,
        },
        documentType: {
          type: 'number' as const,
          description: 'Confidence score for the document type classification (0.0 to 1.0)',
          minimum: 0,
          maximum: 1,
        },
        tags: {
          type: 'number' as const,
          description: 'Confidence score for the tag classifications (0.0 to 1.0)',
          minimum: 0,
          maximum: 1,
        },
        created: {
          type: 'number' as const,
          description: 'Confidence score for the extracted document date (0.0 to 1.0)',
          minimum: 0,
          maximum: 1,
        },
      },
      required: ['title', 'correspondent', 'documentType', 'tags', 'created'] as const,
      additionalProperties: false,
    },
    evidence: {
      type: 'string' as const,
      description:
        'Short evidence snippet from the document text supporting the classification decisions',
      maxLength: 500,
    },
  },
  required: [
    'title',
    'correspondent',
    'documentType',
    'tags',
    'created',
    'customFields',
    'confidence',
    'evidence',
  ] as const,
  additionalProperties: false,
};
