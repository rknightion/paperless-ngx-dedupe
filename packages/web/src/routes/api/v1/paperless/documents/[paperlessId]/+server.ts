import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { buildPaperlessAuthHeaders } from '$lib/server/paperless-auth';
import {
  document,
  deleteDocumentLocally,
  incrementUsageStats,
  removeDocumentFromAllGroups,
  duplicateGroup,
  duplicateMember,
  OperationConflictError,
  withDuplicateMutationLeaseAsync,
} from '@paperless-dedupe/core';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';

export const DELETE: RequestHandler = async ({ params, locals }) => {
  if (locals.config.PAPERLESS_READ_ONLY) {
    return apiError(ErrorCode.READ_ONLY, { operation: 'delete_document', retryable: false });
  }

  const paperlessId = Number(params.paperlessId);
  if (isNaN(paperlessId) || paperlessId <= 0) {
    return apiError(ErrorCode.BAD_REQUEST, {
      operation: 'delete_paperless_duplicate_document',
      retryable: false,
    });
  }

  try {
    return await withDuplicateMutationLeaseAsync(locals.db, async () => {
      const memberships = locals.db
        .select({
          localId: document.id,
          isPrimary: duplicateMember.isPrimary,
          status: duplicateGroup.status,
        })
        .from(duplicateMember)
        .innerJoin(document, eq(duplicateMember.documentId, document.id))
        .innerJoin(duplicateGroup, eq(duplicateMember.groupId, duplicateGroup.id))
        .where(eq(document.paperlessId, paperlessId))
        .all();

      const [membership] = memberships;
      if (!membership) {
        return apiError(ErrorCode.NOT_FOUND, {
          operation: 'delete_paperless_duplicate_document',
          retryable: false,
        });
      }
      if (memberships.some(({ isPrimary, status }) => isPrimary && status !== 'deleted')) {
        return apiError(ErrorCode.CONFLICT, {
          operation: 'delete_paperless_duplicate_document',
          retryable: false,
        });
      }

      const config = locals.config;
      const baseUrl = config.PAPERLESS_URL.replace(/\/+$/, '');
      const upstream = await fetch(`${baseUrl}/api/documents/${paperlessId}/`, {
        method: 'DELETE',
        headers: buildPaperlessAuthHeaders(config),
        signal: AbortSignal.timeout(15000),
      });

      const alreadyMissing = upstream.status === 404;
      if (!upstream.ok && !alreadyMissing) {
        return apiError(ErrorCode.BAD_GATEWAY, {
          operation: 'delete_paperless_duplicate_document',
          retryable: true,
        });
      }

      removeDocumentFromAllGroups(locals.db, membership.localId);
      deleteDocumentLocally(locals.db, membership.localId);
      if (!alreadyMissing) incrementUsageStats(locals.db, { documentsDeleted: 1 });

      return apiSuccess({ deleted: true, alreadyMissing });
    });
  } catch (error) {
    if (error instanceof OperationConflictError) {
      return apiError(ErrorCode.CONFLICT, {
        operation: 'delete_paperless_duplicate_document',
        retryable: true,
      });
    }
    return apiError(ErrorCode.BAD_GATEWAY, {
      operation: 'delete_paperless_duplicate_document',
      retryable: true,
    });
  }
};
