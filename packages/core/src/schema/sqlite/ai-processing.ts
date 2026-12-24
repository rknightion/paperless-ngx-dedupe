import { integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { nanoid } from 'nanoid';

import { document } from './documents.js';

export const aiProcessingResult = sqliteTable(
  'ai_processing_result',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => nanoid()),
    documentId: text('document_id')
      .notNull()
      .references(() => document.id),
    paperlessId: integer('paperless_id').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    suggestedTitle: text('suggested_title'),
    suggestedCorrespondent: text('suggested_correspondent'),
    suggestedDocumentType: text('suggested_document_type'),
    suggestedTagsJson: text('suggested_tags_json'),
    suggestedCreated: text('suggested_created'),
    suggestedCustomFieldsJson: text('suggested_custom_fields_json'),
    confidenceJson: text('confidence_json'),
    currentTitle: text('current_title'),
    currentCorrespondent: text('current_correspondent'),
    currentDocumentType: text('current_document_type'),
    currentTagsJson: text('current_tags_json'),
    currentCreated: text('current_created'),
    currentCustomFieldsJson: text('current_custom_fields_json'),
    appliedStatus: text('applied_status').default('pending_review'),
    appliedAt: text('applied_at'),
    appliedFieldsJson: text('applied_fields_json'),
    evidence: text('evidence'),
    failureType: text('failure_type'),
    rawResponseJson: text('raw_response_json'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    errorMessage: text('error_message'),
    processingTimeMs: integer('processing_time_ms'),
    createdAt: text('created_at').notNull(),

    // Audit: pre-apply snapshot (captured at apply time, not processing time)
    preApplyTitle: text('pre_apply_title'),
    preApplyCorrespondentId: integer('pre_apply_correspondent_id'),
    preApplyCorrespondentName: text('pre_apply_correspondent_name'),
    preApplyDocumentTypeId: integer('pre_apply_document_type_id'),
    preApplyDocumentTypeName: text('pre_apply_document_type_name'),
    preApplyTagIdsJson: text('pre_apply_tag_ids_json'),
    preApplyTagNamesJson: text('pre_apply_tag_names_json'),
    preApplyCreated: text('pre_apply_created'),
    preApplyCustomFieldsJson: text('pre_apply_custom_fields_json'),

    // Audit: what was actually written to Paperless
    appliedTitle: text('applied_title'),
    appliedCorrespondentId: integer('applied_correspondent_id'),
    appliedDocumentTypeId: integer('applied_document_type_id'),
    appliedTagIdsJson: text('applied_tag_ids_json'),
    appliedCreated: text('applied_created'),
    appliedCustomFieldsJson: text('applied_custom_fields_json'),

    // Revert tracking
    revertedAt: text('reverted_at'),

    // Feedback for model quality loops
    feedbackJson: text('feedback_json'),

    // Cost tracking
    estimatedCostUsd: real('estimated_cost_usd'),
    syncGenerationId: text('sync_generation_id'),
  },
  (table) => [uniqueIndex('ai_processing_result_document_id_unique').on(table.documentId)],
);
