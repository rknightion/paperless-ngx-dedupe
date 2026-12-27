import { eq, inArray } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { aiProcessingResult } from '../schema/sqlite/ai-processing.js';
import { type PaperlessClient } from '../paperless/client.js';
import type { PaperlessCustomField, PaperlessDocument } from '../paperless/types.js';
import type { AppDatabase } from '../db/client.js';
import type { ValidationIssue } from '../contracts/api.js';
import { resolveResultIdsForApplyScope } from './scopes.js';
import type { ApplyScope } from './scopes.js';
import { normalizeCustomFieldValue } from './custom-fields.js';
import {
  normalizePaperlessDate,
  normalizeSuggestedDate,
  normalizeSuggestedLabel,
  normalizeSuggestedTags,
} from './normalize.js';
import { getAiConfig } from './config.js';
import { evaluateGates } from './gates.js';
import type { GateInput } from './gates.js';
import type { AiApplyField } from './apply.js';
import { AiApplyConflictError, applyAiResult } from './apply.js';
import { finalizeStartedAiApply, type AppliedTagAudit } from './queries.js';
import {
  computeAiAverageConfidence,
  isReviewableAiResult,
  parseAiConfidence,
} from './result-filters.js';
import {
  aiFieldOverridesSchema,
  aiFieldSelectionSchema,
  aiResultOverridesMapSchema,
  type AiCustomFieldOverride,
  type AiFieldOverrides,
  type AiFieldOverridesInput,
  type AiFieldSelection,
  type AiFieldSelectionInput,
} from './types.js';
import {
  claimMutationPlan,
  completeMutationPlan,
  insertMutationPlan,
  isTransientPaperlessFailure,
  MutationPlanError,
  REVIEWED_MUTATION_PLAN_TTL_MS,
  sqliteFor,
  stableHash,
  syncSelectedLocalCache,
} from '../review/mutation-plan-lifecycle.js';

const PLAN_FETCH_CONCURRENCY = 4;

export interface ApplyPreflightResult {
  totalDocuments: number;
  fieldsChanged: {
    title: number;
    correspondent: number;
    documentType: number;
    tags: number;
    created: number;
    customFields: number;
  };
  newEntitiesCreated: {
    correspondents: string[];
    documentTypes: string[];
    tags: string[];
  };
  skippedEntities: ApplyPreflightResult['newEntitiesCreated'];
  lowConfidenceCount: number;
  noOpCount: number;
  destructiveClearCount: number;
  tagsRemoved: number;
  documentsLosingTags: number;
  confidenceDistribution: {
    high: number;
    medium: number;
    low: number;
  };
}

type FrozenReviewedState = {
  title?: string;
  correspondent?: number | null;
  documentType?: number | null;
  tags?: number[];
  created?: string | null;
  customFields?: Array<{ field: number; value: unknown }>;
};

type FrozenAiResult = {
  resultId: string;
  resultVersion: string;
  documentId: string;
  paperlessId: number;
  reviewedState: FrozenReviewedState;
  overrides?: AiFieldOverrides;
};

export class AiOverrideValidationError extends Error {
  constructor(public readonly issues: ValidationIssue[]) {
    super(issues.map((issue) => issue.message).join('; ') || 'Invalid AI field overrides');
    this.name = 'AiOverrideValidationError';
  }
}

const frozenReviewedStateSchema = z.object({
  title: z.string().optional(),
  correspondent: z.number().int().nullable().optional(),
  documentType: z.number().int().nullable().optional(),
  tags: z.array(z.number().int()).optional(),
  created: z.string().nullable().optional(),
  customFields: z.array(z.object({ field: z.number().int(), value: z.unknown() })).optional(),
});

const aiFrozenFieldOverridesSchema = aiFieldOverridesSchema.extend({
  created: z.string().optional(),
});

const aiMutationPayloadSchema = z.object({
  resultIds: z.array(z.string().min(1)).min(1),
  selection: aiFieldSelectionSchema,
  results: z.array(
    z.object({
      resultId: z.string().min(1),
      resultVersion: z.string().length(64),
      documentId: z.string().min(1),
      paperlessId: z.number().int().nonnegative(),
      reviewedState: frozenReviewedStateSchema,
      overrides: aiFrozenFieldOverridesSchema.optional(),
    }),
  ),
  allowClearing: z.boolean(),
  createMissingEntities: z.boolean(),
  processedTagName: z.string().optional(),
});

export type AiMutationPlanPayload = z.infer<typeof aiMutationPayloadSchema>;
export type ClaimedAiMutationPlan = AiMutationPlanPayload & {
  planId: string;
  operation: 'ai_apply' | 'ai_revert';
};

export interface AiMutationPlanPreview {
  token: string;
  expiresAt: string;
  resultIds: string[];
  selection: AiFieldSelection;
  preflight: ApplyPreflightResult;
  overrides?: Record<string, AiFieldOverrides>;
}

const MAX_PAPERLESS_NAME_LENGTH = 128;

async function validateAndNormalizeAiOverrides(
  rawOverrides: Record<string, AiFieldOverridesInput> | undefined,
  resultIds: readonly string[],
  options: {
    allowClearing: boolean;
    customFieldIds?: readonly number[];
    getCustomFields: () => Promise<PaperlessCustomField[]>;
  },
): Promise<Map<string, AiFieldOverrides>> {
  const normalizedMap = new Map<string, AiFieldOverrides>();
  if (!rawOverrides) return normalizedMap;

  const parsedMap = aiResultOverridesMapSchema.safeParse(rawOverrides);
  if (!parsedMap.success) {
    throw new AiOverrideValidationError(
      parsedMap.error.issues.map((issue) => ({
        path: ['overrides', ...issue.path.map(String)],
        message: issue.message,
      })),
    );
  }

  const resultIdSet = new Set(resultIds);
  const selectedCustomFieldSet = options.customFieldIds ? new Set(options.customFieldIds) : null;
  const issues: ValidationIssue[] = [];
  const pendingCustomFields: Array<{
    resultId: string;
    entries: AiCustomFieldOverride[];
    target: AiFieldOverrides;
  }> = [];

  for (const [resultId, raw] of Object.entries(parsedMap.data)) {
    if (!resultIdSet.has(resultId)) {
      issues.push({
        path: ['overrides', resultId],
        message: `Override target is not part of the reviewed selection: ${resultId}`,
      });
      continue;
    }

    const normalized: AiFieldOverrides = {};

    if (raw.title !== undefined) {
      const trimmed = raw.title.trim();
      if (trimmed.length === 0) {
        issues.push({ path: ['overrides', resultId, 'title'], message: 'Title cannot be empty' });
      } else if (trimmed.length > MAX_PAPERLESS_NAME_LENGTH) {
        issues.push({
          path: ['overrides', resultId, 'title'],
          message: `Title must be ${MAX_PAPERLESS_NAME_LENGTH} characters or fewer`,
        });
      } else {
        normalized.title = trimmed;
      }
    }

    if (raw.correspondent !== undefined) {
      if (raw.correspondent === null) {
        if (!options.allowClearing) {
          issues.push({
            path: ['overrides', resultId, 'correspondent'],
            message: 'Correspondent cannot be cleared unless clearing is allowed',
          });
        } else {
          normalized.correspondent = null;
        }
      } else {
        const trimmed = raw.correspondent.trim();
        if (trimmed.length === 0) {
          issues.push({
            path: ['overrides', resultId, 'correspondent'],
            message: 'Correspondent cannot be empty',
          });
        } else if (trimmed.length > MAX_PAPERLESS_NAME_LENGTH) {
          issues.push({
            path: ['overrides', resultId, 'correspondent'],
            message: `Correspondent must be ${MAX_PAPERLESS_NAME_LENGTH} characters or fewer`,
          });
        } else {
          normalized.correspondent = trimmed;
        }
      }
    }

    if (raw.documentType !== undefined) {
      if (raw.documentType === null) {
        if (!options.allowClearing) {
          issues.push({
            path: ['overrides', resultId, 'documentType'],
            message: 'Document type cannot be cleared unless clearing is allowed',
          });
        } else {
          normalized.documentType = null;
        }
      } else {
        const trimmed = raw.documentType.trim();
        if (trimmed.length === 0) {
          issues.push({
            path: ['overrides', resultId, 'documentType'],
            message: 'Document type cannot be empty',
          });
        } else if (trimmed.length > MAX_PAPERLESS_NAME_LENGTH) {
          issues.push({
            path: ['overrides', resultId, 'documentType'],
            message: `Document type must be ${MAX_PAPERLESS_NAME_LENGTH} characters or fewer`,
          });
        } else {
          normalized.documentType = trimmed;
        }
      }
    }

    if (raw.tags !== undefined) {
      const seen = new Set<string>();
      const deduped: string[] = [];
      let hasTagIssue = false;
      for (const [index, tag] of raw.tags.entries()) {
        const trimmed = tag.trim();
        if (trimmed.length === 0) {
          hasTagIssue = true;
          issues.push({
            path: ['overrides', resultId, 'tags', String(index)],
            message: 'Tags cannot contain empty entries',
          });
          continue;
        }
        if (trimmed.length > MAX_PAPERLESS_NAME_LENGTH) {
          hasTagIssue = true;
          issues.push({
            path: ['overrides', resultId, 'tags', String(index)],
            message: `Tag must be ${MAX_PAPERLESS_NAME_LENGTH} characters or fewer`,
          });
          continue;
        }
        const lower = trimmed.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          deduped.push(trimmed);
        }
      }
      if (!hasTagIssue) {
        if (deduped.length === 0 && !options.allowClearing) {
          issues.push({
            path: ['overrides', resultId, 'tags'],
            message: 'At least one tag is required unless clearing is allowed',
          });
        } else {
          normalized.tags = deduped;
        }
      }
    }

    if (raw.created !== undefined) {
      const validDate =
        typeof raw.created === 'string' ? normalizeSuggestedDate(raw.created) : null;
      if (!validDate) {
        issues.push({
          path: ['overrides', resultId, 'created'],
          message: 'Document date must be a valid YYYY-MM-DD date',
        });
      } else {
        normalized.created = validDate;
      }
    }

    if (raw.customFields !== undefined) {
      const seenFieldIds = new Set<number>();
      let hasStructuralIssue = false;
      for (const [index, entry] of raw.customFields.entries()) {
        if (seenFieldIds.has(entry.fieldId)) {
          hasStructuralIssue = true;
          issues.push({
            path: ['overrides', resultId, 'customFields', String(index), 'fieldId'],
            message: `Duplicate custom field override for field ${entry.fieldId}`,
          });
          continue;
        }
        seenFieldIds.add(entry.fieldId);
        if (selectedCustomFieldSet && !selectedCustomFieldSet.has(entry.fieldId)) {
          hasStructuralIssue = true;
          issues.push({
            path: ['overrides', resultId, 'customFields', String(index), 'fieldId'],
            message: `Custom field ${entry.fieldId} is not selected for apply`,
          });
        }
      }
      if (!hasStructuralIssue && raw.customFields.length > 0) {
        pendingCustomFields.push({
          resultId,
          entries: raw.customFields,
          target: normalized,
        });
      }
    }

    normalizedMap.set(resultId, normalized);
  }

  if (pendingCustomFields.length > 0) {
    const definitions = await options.getCustomFields();
    const defsById = new Map(definitions.map((field) => [field.id, field]));
    for (const { resultId, entries, target } of pendingCustomFields) {
      const validatedEntries: AiCustomFieldOverride[] = [];
      for (const [index, entry] of entries.entries()) {
        const def = defsById.get(entry.fieldId);
        if (!def) {
          issues.push({
            path: ['overrides', resultId, 'customFields', String(index), 'fieldId'],
            message: `Unknown custom field ID: ${entry.fieldId}`,
          });
          continue;
        }
        if (def.dataType === 'documentlink') {
          issues.push({
            path: ['overrides', resultId, 'customFields', String(index), 'value'],
            message: `Custom field ${def.name} cannot be edited`,
          });
          continue;
        }
        const normalizedVal = normalizeCustomFieldValue(def, entry.value);
        if (normalizedVal === undefined) {
          issues.push({
            path: ['overrides', resultId, 'customFields', String(index), 'value'],
            message: `Invalid value for custom field ${def.name}`,
          });
          continue;
        }
        validatedEntries.push({ fieldId: def.id, value: normalizedVal });
      }
      if (validatedEntries.length > 0) {
        target.customFields = validatedEntries;
      }
    }
  }

  if (issues.length > 0) {
    throw new AiOverrideValidationError(issues);
  }

  for (const [resultId, override] of normalizedMap) {
    if (Object.keys(override).length === 0) {
      normalizedMap.delete(resultId);
    }
  }

  return normalizedMap;
}

export interface AiMutationExecutionResult {
  applied: number;
  skipped: number;
  conflicts: number;
  failed: number;
  total: number;
  results: Array<{
    resultId: string;
    status: 'applied' | 'skipped' | 'conflict' | 'failed';
    conflictFields?: string[];
  }>;
}

function selectedState(
  document: PaperlessDocument,
  selection: AiFieldSelection,
  processedTagId: number | null = null,
): FrozenReviewedState {
  const state: FrozenReviewedState = {};
  if (selection.title) state.title = document.title;
  if (selection.correspondent) state.correspondent = document.correspondent;
  if (selection.documentType) state.documentType = document.documentType;
  if (selection.created) state.created = normalizePaperlessDate(document.created);
  if (selection.tags) {
    state.tags = [...document.tags].sort((a, b) => a - b);
  } else if (selection.processedTag) {
    state.tags =
      processedTagId !== null && document.tags.includes(processedTagId) ? [processedTagId] : [];
  }
  if (selection.customFieldIds.length > 0) {
    const selectedIds = new Set(selection.customFieldIds);
    state.customFields = document.customFields
      .filter(({ field }) => selectedIds.has(field))
      .map((field) => ({ ...field }))
      .sort((left, right) => left.field - right.field);
  }
  return state;
}

function selectedSuggestionVersion(
  row: typeof aiProcessingResult.$inferSelect,
  selection: AiFieldSelection,
): string {
  const customFieldIds = new Set(selection.customFieldIds);
  const customFields = row.suggestedCustomFieldsJson
    ? (JSON.parse(row.suggestedCustomFieldsJson) as Array<{ fieldId: number; value: unknown }>)
        .filter(({ fieldId }) => customFieldIds.has(fieldId))
        .sort((left, right) => left.fieldId - right.fieldId)
    : [];
  return stableHash({
    id: row.id,
    createdAt: row.createdAt,
    syncGenerationId: row.syncGenerationId,
    status: row.appliedStatus,
    title: selection.title ? row.suggestedTitle : undefined,
    correspondent: selection.correspondent ? row.suggestedCorrespondent : undefined,
    documentType: selection.documentType ? row.suggestedDocumentType : undefined,
    tags: selection.tags ? row.suggestedTagsJson : undefined,
    created: selection.created ? row.suggestedCreated : undefined,
    processedTag: selection.processedTag,
    customFields,
  });
}

function fieldsForSelection(selection: AiFieldSelection): AiApplyField[] {
  const fields: AiApplyField[] = [];
  if (selection.title) fields.push('title');
  if (selection.correspondent) fields.push('correspondent');
  if (selection.documentType) fields.push('documentType');
  if (selection.tags) fields.push('tags');
  if (selection.created) fields.push('created');
  if (selection.customFieldIds.length > 0) fields.push('customFields');
  return fields;
}

function auditFieldsForSelection(selection: AiFieldSelection): string[] {
  return [
    ...fieldsForSelection(selection).filter((field) => field !== 'customFields'),
    ...(selection.processedTag ? ['processedTag'] : []),
    ...selection.customFieldIds.map((id) => `customField:${id}`),
  ];
}

export async function createAiApplyPlan(
  db: AppDatabase,
  client: PaperlessClient,
  scope: ApplyScope,
  rawSelection: AiFieldSelectionInput,
  options: {
    allowClearing?: boolean;
    createMissingEntities?: boolean;
    now?: Date;
    ttlMs?: number;
    tokenFactory?: () => string;
    processedTagName?: string;
    overrides?: Record<string, AiFieldOverridesInput>;
  } = {},
): Promise<AiMutationPlanPreview> {
  const selection = aiFieldSelectionSchema.parse(rawSelection);
  const resultIds = [...new Set(resolveResultIdsForApplyScope(db, scope))];
  if (resultIds.length === 0) throw new Error('No AI results matched the reviewed scope');

  const rows = new Map<string, typeof aiProcessingResult.$inferSelect>();
  for (let offset = 0; offset < resultIds.length; offset += 400) {
    for (const row of db
      .select()
      .from(aiProcessingResult)
      .where(inArray(aiProcessingResult.id, resultIds.slice(offset, offset + 400)))
      .all()) {
      rows.set(row.id, row);
    }
  }
  if (rows.size !== resultIds.length) throw new Error('One or more AI results no longer exist');
  for (const resultId of resultIds) {
    if (!isReviewableAiResult(rows.get(resultId)!)) {
      throw new Error(`AI result is not pending review: ${resultId}`);
    }
  }

  const allowClearing = options.allowClearing ?? false;
  const normalizedOverrides = await validateAndNormalizeAiOverrides(options.overrides, resultIds, {
    allowClearing,
    customFieldIds: selection.customFieldIds,
    getCustomFields: () => client.getCustomFields(),
  });

  const aiConfig = getAiConfig(db);
  const processedTagName = options.processedTagName ?? aiConfig.processedTagName;
  const processedTagId = selection.processedTag
    ? ((await client.getTags()).find(
        (tag) => tag.name.toLowerCase() === processedTagName.toLowerCase(),
      )?.id ?? null)
    : null;
  const frozenResults = new Array<FrozenAiResult>(resultIds.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(PLAN_FETCH_CONCURRENCY, resultIds.length) }, async () => {
      while (cursor < resultIds.length) {
        const index = cursor++;
        const resultId = resultIds[index];
        const row = rows.get(resultId)!;
        const live = await client.getDocumentMetadata(row.paperlessId);
        const override = normalizedOverrides.get(resultId);
        frozenResults[index] = {
          resultId,
          resultVersion: selectedSuggestionVersion(row, selection),
          documentId: row.documentId,
          paperlessId: row.paperlessId,
          reviewedState: selectedState(live, selection, processedTagId),
          ...(override ? { overrides: override } : {}),
        };
      }
    }),
  );

  const createMissingEntities = options.createMissingEntities ?? aiConfig.createMissingEntities;
  const preflight = await computeApplyPreflight(
    db,
    client,
    {
      type: 'selected_result_ids',
      resultIds,
    },
    {
      fields: fieldsForSelection(selection),
      customFieldIds: selection.customFieldIds,
      allowClearing,
      createMissingEntities,
      processedTagName: selection.processedTag ? processedTagName : undefined,
      reviewedStates: new Map(
        frozenResults.map(({ resultId, reviewedState }) => [resultId, reviewedState]),
      ),
      overrides: normalizedOverrides,
    },
  );
  const now = options.now ?? new Date();
  const token = (options.tokenFactory ?? (() => nanoid(48)))();
  const expiresAt = new Date(
    now.getTime() + (options.ttlMs ?? REVIEWED_MUTATION_PLAN_TTL_MS),
  ).toISOString();
  const payload: AiMutationPlanPayload = {
    resultIds,
    selection,
    results: frozenResults,
    allowClearing,
    createMissingEntities,
    processedTagName: selection.processedTag ? processedTagName : undefined,
  };
  insertMutationPlan(db, token, 'ai_apply', expiresAt, payload);
  return {
    token,
    expiresAt,
    resultIds,
    selection,
    preflight,
    ...(normalizedOverrides.size > 0 ? { overrides: Object.fromEntries(normalizedOverrides) } : {}),
  };
}

export function claimAiMutationPlan(
  db: AppDatabase,
  token: string,
  operation: 'ai_apply' | 'ai_revert',
  jobId: string,
  now: Date = new Date(),
): ClaimedAiMutationPlan {
  const { planId, payload } = claimMutationPlan(
    db,
    token,
    operation,
    jobId,
    now,
    aiMutationPayloadSchema,
  );
  return { planId, operation, ...payload };
}

function differingReviewedFields(
  current: FrozenReviewedState,
  frozen: FrozenReviewedState,
): string[] {
  const fields: string[] = [];
  for (const key of Object.keys(frozen) as Array<keyof FrozenReviewedState>) {
    if (JSON.stringify(current[key]) !== JSON.stringify(frozen[key])) fields.push(key);
  }
  return fields;
}

function appliedTagAudit(value: string | null): AppliedTagAudit | null {
  if (!value) return null;
  const parsed = JSON.parse(value) as number[] | AppliedTagAudit;
  if (Array.isArray(parsed)) {
    return {
      after: parsed,
      tagAdded: [],
      tagRemoved: [],
      processedTagId: null,
      processedTagAdded: false,
    };
  }
  return parsed;
}

function appliedSelection(
  requested: AiFieldSelection,
  appliedFields: readonly string[],
): AiFieldSelection {
  const applied = new Set(appliedFields);
  return {
    title: requested.title && applied.has('title'),
    correspondent: requested.correspondent && applied.has('correspondent'),
    documentType: requested.documentType && applied.has('documentType'),
    tags: requested.tags && applied.has('tags'),
    created: requested.created && applied.has('created'),
    processedTag:
      requested.processedTag &&
      appliedFields.some((field) => field === 'processedTag' || field.startsWith('processedTag:')),
    customFieldIds: requested.customFieldIds.filter((id) => applied.has(`customField:${id}`)),
  };
}

function intendedAppliedState(
  row: typeof aiProcessingResult.$inferSelect,
  selection: AiFieldSelection,
  processedTagId: number | null = null,
): FrozenReviewedState | null {
  if (!row.appliedFieldsJson) return null;
  const appliedFields = JSON.parse(row.appliedFieldsJson) as string[];
  const actualSelection = appliedSelection(selection, appliedFields);
  const state: FrozenReviewedState = {};
  if (actualSelection.title) state.title = row.appliedTitle ?? undefined;
  if (actualSelection.correspondent) state.correspondent = row.appliedCorrespondentId;
  if (actualSelection.documentType) state.documentType = row.appliedDocumentTypeId;
  if (actualSelection.created) state.created = row.appliedCreated ?? undefined;
  if (actualSelection.tags) {
    state.tags = [...(appliedTagAudit(row.appliedTagIdsJson)?.after ?? [])].sort((a, b) => a - b);
  } else if (actualSelection.processedTag) {
    const appliedTagIds = appliedTagAudit(row.appliedTagIdsJson)?.after ?? [];
    state.tags =
      processedTagId !== null && appliedTagIds.includes(processedTagId) ? [processedTagId] : [];
  }
  if (actualSelection.customFieldIds.length > 0) {
    const ids = new Set(actualSelection.customFieldIds);
    state.customFields = row.appliedCustomFieldsJson
      ? (JSON.parse(row.appliedCustomFieldsJson) as Array<{ field: number; value: unknown }>)
          .filter(({ field }) => ids.has(field))
          .sort((left, right) => left.field - right.field)
      : [];
  }
  return state;
}

export async function executeClaimedAiApplyPlan(
  db: AppDatabase,
  client: PaperlessClient,
  plan: ClaimedAiMutationPlan,
  jobId: string,
  options: {
    /** @deprecated Ignored. Only the reviewed plan can select a processed tag. */
    processedTagName?: string;
    protectedTagsEnabled?: boolean;
    protectedTagNames?: string[];
    afterIntentPersisted?: (resultId: string) => void;
    afterRemoteMutation?: (resultId: string) => void;
  } = {},
): Promise<AiMutationExecutionResult> {
  if (plan.operation !== 'ai_apply') throw new MutationPlanError('operation_mismatch');
  const output: AiMutationExecutionResult = {
    applied: 0,
    skipped: 0,
    conflicts: 0,
    failed: 0,
    total: plan.results.length,
    results: [],
  };
  // Older plans cannot establish which tag was reviewed. Require a fresh preview.
  const processedTagName = plan.processedTagName;
  if (plan.selection.processedTag && processedTagName === undefined) {
    throw new MutationPlanError('invalid_payload');
  }
  const processedTagId =
    plan.selection.processedTag && processedTagName
      ? ((await client.getTags()).find(
          (tag) => tag.name.toLowerCase() === processedTagName.toLowerCase(),
        )?.id ?? null)
      : null;
  for (const frozen of plan.results) {
    try {
      const row = db
        .select()
        .from(aiProcessingResult)
        .where(eq(aiProcessingResult.id, frozen.resultId))
        .get();
      const auditFields = auditFieldsForSelection(plan.selection);
      const storedAppliedFields = row?.appliedFieldsJson
        ? (JSON.parse(row.appliedFieldsJson) as string[])
        : [];
      if (
        row &&
        (row.appliedStatus === 'applied' || row.appliedStatus === 'partial') &&
        storedAppliedFields.length > 0
      ) {
        const actualSelection = appliedSelection(plan.selection, storedAppliedFields);
        const live = await client.getDocumentMetadata(row.paperlessId);
        const intended = intendedAppliedState(row, plan.selection, processedTagId);
        const current = selectedState(live, actualSelection, processedTagId);
        if (!intended || differingReviewedFields(current, intended).length > 0) {
          output.conflicts++;
          output.results.push({
            resultId: frozen.resultId,
            status: 'conflict',
            conflictFields: ['applied'],
          });
          continue;
        }
        await syncSelectedLocalCache(db, client, row.documentId, live, actualSelection);
        output.applied++;
        output.results.push({ resultId: frozen.resultId, status: 'applied' });
        continue;
      }
      if (
        !row ||
        row.documentId !== frozen.documentId ||
        row.paperlessId !== frozen.paperlessId ||
        !isReviewableAiResult(row) ||
        selectedSuggestionVersion(row, plan.selection) !== frozen.resultVersion
      ) {
        output.conflicts++;
        output.results.push({
          resultId: frozen.resultId,
          status: 'conflict',
          conflictFields: ['suggestion'],
        });
        continue;
      }
      const live = await client.getDocumentMetadata(frozen.paperlessId);
      const liveState = selectedState(live, plan.selection, processedTagId);
      const conflictFields = differingReviewedFields(liveState, frozen.reviewedState);
      if (conflictFields.length > 0) {
        const intended = intendedAppliedState(row, plan.selection, processedTagId);
        if (intended && differingReviewedFields(liveState, intended).length === 0) {
          const actualSelection = appliedSelection(plan.selection, storedAppliedFields);
          finalizeStartedAiApply(db, row.id, storedAppliedFields);
          await syncSelectedLocalCache(db, client, row.documentId, live, actualSelection);
          output.applied++;
          output.results.push({ resultId: frozen.resultId, status: 'applied' });
          continue;
        }
        output.conflicts++;
        output.results.push({ resultId: frozen.resultId, status: 'conflict', conflictFields });
        continue;
      }
      const applied = await applyAiResult(db, client, frozen.resultId, {
        fields: fieldsForSelection(plan.selection),
        allowClearing: plan.allowClearing,
        createMissingEntities: plan.createMissingEntities,
        addProcessedTag: plan.selection.processedTag,
        processedTagName,
        protectedTagsEnabled: options.protectedTagsEnabled,
        protectedTagNames: options.protectedTagNames,
        customFieldIds: plan.selection.customFieldIds,
        liveDocument: live,
        auditFields,
        overrides: frozen.overrides,
        afterIntentPersisted: () => options.afterIntentPersisted?.(frozen.resultId),
        afterRemoteMutation: () => options.afterRemoteMutation?.(frozen.resultId),
        revalidateLiveDocument: (document) =>
          differingReviewedFields(
            selectedState(document, plan.selection, processedTagId),
            frozen.reviewedState,
          ),
      });
      if (!applied || applied.appliedFields.length === 0) {
        output.skipped++;
        output.results.push({ resultId: frozen.resultId, status: 'skipped' });
        continue;
      }
      output.applied++;
      output.results.push({ resultId: frozen.resultId, status: 'applied' });
    } catch (error) {
      if (isTransientPaperlessFailure(error)) throw error;
      if (error instanceof AiApplyConflictError) {
        output.conflicts++;
        output.results.push({
          resultId: frozen.resultId,
          status: 'conflict',
          conflictFields: error.conflictFields,
        });
        continue;
      }
      output.failed++;
      output.results.push({ resultId: frozen.resultId, status: 'failed' });
    }
  }
  completeMutationPlan(sqliteFor(db), plan.planId, jobId, plan.operation);
  return output;
}

function isOverridesMap(
  value: ReadonlyMap<string, AiFieldOverrides> | Record<string, AiFieldOverridesInput> | undefined,
): value is ReadonlyMap<string, AiFieldOverrides> {
  return value instanceof Map;
}

export async function computeApplyPreflight(
  db: AppDatabase,
  client: PaperlessClient,
  scope: ApplyScope,
  options: {
    fields: AiApplyField[];
    customFieldIds?: readonly number[];
    allowClearing: boolean;
    createMissingEntities?: boolean;
    processedTagName?: string;
    reviewedStates?: ReadonlyMap<string, FrozenReviewedState>;
    overrides?: ReadonlyMap<string, AiFieldOverrides> | Record<string, AiFieldOverridesInput>;
  },
): Promise<ApplyPreflightResult> {
  const resultIds = resolveResultIdsForApplyScope(db, scope);

  const normalizedOverrides: ReadonlyMap<string, AiFieldOverrides> = isOverridesMap(
    options.overrides,
  )
    ? options.overrides
    : await validateAndNormalizeAiOverrides(options.overrides, resultIds, {
        allowClearing: options.allowClearing,
        customFieldIds: options.customFieldIds,
        getCustomFields: () => client.getCustomFields(),
      });

  if (resultIds.length === 0) {
    return {
      totalDocuments: 0,
      fieldsChanged: {
        title: 0,
        correspondent: 0,
        documentType: 0,
        tags: 0,
        created: 0,
        customFields: 0,
      },
      newEntitiesCreated: { correspondents: [], documentTypes: [], tags: [] },
      skippedEntities: { correspondents: [], documentTypes: [], tags: [] },
      lowConfidenceCount: 0,
      noOpCount: 0,
      destructiveClearCount: 0,
      tagsRemoved: 0,
      documentsLosingTags: 0,
      confidenceDistribution: { high: 0, medium: 0, low: 0 },
    };
  }

  // Load all results from DB in batches to avoid SQLite variable limit
  const allResults = [];
  const batchSize = 500;
  for (let i = 0; i < resultIds.length; i += batchSize) {
    const batch = resultIds.slice(i, i + batchSize);
    const rows = db
      .select()
      .from(aiProcessingResult)
      .where(inArray(aiProcessingResult.id, batch))
      .all();
    allResults.push(...rows);
  }

  // Fetch current Paperless entities
  const [correspondents, documentTypes, tags] = await Promise.all([
    client.getCorrespondents(),
    client.getDocumentTypes(),
    client.getTags(),
  ]);

  const existingCorrespondentNames = new Set(correspondents.map((c) => c.name.toLowerCase()));
  const existingDocTypeNames = new Set(documentTypes.map((dt) => dt.name.toLowerCase()));
  const existingTagNames = new Set(tags.map((t) => t.name.toLowerCase()));
  const correspondentNamesById = new Map(correspondents.map(({ id, name }) => [id, name]));
  const documentTypeNamesById = new Map(documentTypes.map(({ id, name }) => [id, name]));
  const tagNamesById = new Map(tags.map(({ id, name }) => [id, name.toLowerCase()]));

  const result: ApplyPreflightResult = {
    totalDocuments: allResults.length,
    fieldsChanged: {
      title: 0,
      correspondent: 0,
      documentType: 0,
      tags: 0,
      created: 0,
      customFields: 0,
    },
    newEntitiesCreated: { correspondents: [], documentTypes: [], tags: [] },
    skippedEntities: { correspondents: [], documentTypes: [], tags: [] },
    lowConfidenceCount: 0,
    noOpCount: 0,
    destructiveClearCount: 0,
    tagsRemoved: 0,
    documentsLosingTags: 0,
    confidenceDistribution: { high: 0, medium: 0, low: 0 },
  };

  const newCorrespondents = new Set<string>();
  const newDocTypes = new Set<string>();
  const newTags = new Set<string>();
  const aiConfig = getAiConfig(db);
  const createMissingEntities = options.createMissingEntities ?? aiConfig.createMissingEntities;
  const processedTag = options.processedTagName;
  const processedTagExists = processedTag
    ? existingTagNames.has(processedTag.toLowerCase())
    : false;
  const applySuggestedTags = options.fields.includes('tags');
  const selectedCustomFieldIds = options.customFieldIds && new Set(options.customFieldIds);
  const protectedSet = new Set(
    aiConfig.protectedTagsEnabled
      ? aiConfig.protectedTagNames.map((name) => name.toLowerCase())
      : [],
  );

  for (const row of allResults) {
    const override = normalizedOverrides.get(row.id);
    const sugTitle =
      override?.title !== undefined ? override.title : normalizeSuggestedLabel(row.suggestedTitle);
    const sugCorr =
      override?.correspondent !== undefined
        ? override.correspondent
        : normalizeSuggestedLabel(row.suggestedCorrespondent);
    const sugDocType =
      override?.documentType !== undefined
        ? override.documentType
        : normalizeSuggestedLabel(row.suggestedDocumentType);
    const sugTags =
      override?.tags !== undefined
        ? override.tags
        : normalizeSuggestedTags(row.suggestedTagsJson ? JSON.parse(row.suggestedTagsJson) : []);
    const sugCreated =
      override?.created !== undefined
        ? override.created
        : normalizeSuggestedDate(row.suggestedCreated);

    const confidence = parseAiConfidence(row.confidenceJson);
    const avg = computeAiAverageConfidence(confidence);
    if (avg >= 0.8) result.confidenceDistribution.high++;
    else if (avg >= 0.5) result.confidenceDistribution.medium++;
    else result.confidenceDistribution.low++;

    const reviewInput: GateInput = {
      confidence,
      suggestedTitle: sugTitle,
      suggestedCorrespondent: sugCorr,
      suggestedDocumentType: sugDocType,
      suggestedTags: sugTags,
      suggestedCreated: sugCreated,
    };
    if (!evaluateGates(aiConfig, reviewInput).passes) {
      result.lowConfidenceCount++;
    }

    let isNoOp = true;
    let hasDestructiveClear = false;
    const reviewedState = options.reviewedStates?.get(row.id);

    // Check title
    if (options.fields.includes('title')) {
      const currentTitle = reviewedState?.title ?? row.currentTitle ?? '';
      if (sugTitle) {
        const titleChanged =
          override?.title !== undefined
            ? sugTitle !== currentTitle
            : sugTitle.toLowerCase() !== currentTitle.toLowerCase();
        if (titleChanged) {
          result.fieldsChanged.title++;
          isNoOp = false;
        }
      }
      // Title cannot be cleared (Paperless requires it)
    }

    // Check created date
    if (options.fields.includes('created')) {
      const currentCreated = reviewedState
        ? reviewedState.created
        : normalizePaperlessDate(row.currentCreated);
      if (sugCreated) {
        if (sugCreated !== currentCreated) {
          result.fieldsChanged.created++;
          isNoOp = false;
        }
      }
      // Created date cannot be cleared (Paperless requires a valid date)
    }

    // Check correspondent
    if (options.fields.includes('correspondent')) {
      const current = reviewedState
        ? correspondentNamesById.get(reviewedState.correspondent ?? -1)
        : row.currentCorrespondent;
      if (sugCorr) {
        const exists = existingCorrespondentNames.has(sugCorr.toLowerCase());
        if (!exists) newCorrespondents.add(sugCorr);
        if ((exists || createMissingEntities) && sugCorr.toLowerCase() !== current?.toLowerCase()) {
          result.fieldsChanged.correspondent++;
          isNoOp = false;
        }
      } else if (
        options.allowClearing &&
        (reviewedState ? reviewedState.correspondent != null : current)
      ) {
        result.fieldsChanged.correspondent++;
        hasDestructiveClear = true;
        isNoOp = false;
      }
    }

    // Check document type
    if (options.fields.includes('documentType')) {
      const current = reviewedState
        ? documentTypeNamesById.get(reviewedState.documentType ?? -1)
        : row.currentDocumentType;
      if (sugDocType) {
        const exists = existingDocTypeNames.has(sugDocType.toLowerCase());
        if (!exists) newDocTypes.add(sugDocType);
        if (
          (exists || createMissingEntities) &&
          sugDocType.toLowerCase() !== current?.toLowerCase()
        ) {
          result.fieldsChanged.documentType++;
          isNoOp = false;
        }
      } else if (
        options.allowClearing &&
        (reviewedState ? reviewedState.documentType != null : current)
      ) {
        result.fieldsChanged.documentType++;
        hasDestructiveClear = true;
        isNoOp = false;
      }
    }

    if (applySuggestedTags || processedTag) {
      const cachedTagNames: string[] =
        !reviewedState && row.currentTagsJson ? JSON.parse(row.currentTagsJson) : [];
      const currentTagSet = new Set<string | number>(
        reviewedState?.tags?.map((id) => tagNamesById.get(id) ?? id) ??
          cachedTagNames.map((tag) => tag.toLowerCase()),
      );
      const finalTags = new Set(currentTagSet);
      let clearingTags = false;
      if (applySuggestedTags) {
        const suggested = new Set<string>();
        for (const tag of sugTags) {
          const name = tag.toLowerCase();
          if (protectedSet.has(name)) continue;
          const exists = existingTagNames.has(name);
          if (!exists) newTags.add(tag);
          if (exists || createMissingEntities) suggested.add(name);
        }
        clearingTags = options.allowClearing && suggested.size === 0;
        const protectedCurrent = [...currentTagSet].filter(
          (tag) => typeof tag === 'string' && protectedSet.has(tag),
        );
        if (suggested.size > 0 || clearingTags || protectedCurrent.length > 0) {
          finalTags.clear();
          for (const tag of suggested) finalTags.add(tag);
          for (const tag of protectedCurrent) finalTags.add(tag);
        }
      }
      if (processedTag) {
        if (!processedTagExists) newTags.add(processedTag);
        if (processedTagExists || createMissingEntities) finalTags.add(processedTag.toLowerCase());
      }
      const removed = [...currentTagSet].filter((tag) => !finalTags.has(tag));
      result.tagsRemoved += removed.length;
      if (removed.length > 0) result.documentsLosingTags++;
      if (removed.length > 0 || [...finalTags].some((tag) => !currentTagSet.has(tag))) {
        result.fieldsChanged.tags++;
        isNoOp = false;
      }
      if (clearingTags && removed.length > 0) hasDestructiveClear = true;
    }

    if (options.fields.includes('customFields')) {
      const suggestions: Array<{ fieldId: number; value?: unknown }> = row.suggestedCustomFieldsJson
        ? JSON.parse(row.suggestedCustomFieldsJson)
        : [];
      const overrideById = new Map(
        (override?.customFields ?? []).map((entry) => [entry.fieldId, entry.value]),
      );
      const effectiveIds = new Set(suggestions.map(({ fieldId }) => fieldId));
      for (const fieldId of overrideById.keys()) effectiveIds.add(fieldId);
      const hasSelectedChange = [...effectiveIds].some((fieldId) => {
        if (selectedCustomFieldIds && !selectedCustomFieldIds.has(fieldId)) return false;
        if (!reviewedState?.customFields) return true;
        const effectiveValue = overrideById.has(fieldId)
          ? overrideById.get(fieldId)
          : suggestions.find((entry) => entry.fieldId === fieldId)?.value;
        const currentValue = reviewedState.customFields.find(
          (item) => item.field === fieldId,
        )?.value;
        return JSON.stringify(currentValue) !== JSON.stringify(effectiveValue);
      });
      if (hasSelectedChange) {
        result.fieldsChanged.customFields++;
        isNoOp = false;
      }
    }

    if (isNoOp) result.noOpCount++;
    if (hasDestructiveClear) result.destructiveClearCount++;
  }

  const missingEntities = createMissingEntities
    ? result.newEntitiesCreated
    : result.skippedEntities;
  missingEntities.correspondents = Array.from(newCorrespondents);
  missingEntities.documentTypes = Array.from(newDocTypes);
  missingEntities.tags = Array.from(newTags);

  return result;
}
