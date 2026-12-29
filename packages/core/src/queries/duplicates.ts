import { selectPrimary } from '../dedup/primary.js';
import { type PrimaryStrategy } from '../dedup/types.js';
import { type PaperlessFileMetadata } from '../paperless/types.js';
import { and, count, desc, asc, eq, gt, gte, lt, lte, or, sql, inArray, ne } from 'drizzle-orm';

import type { AppDatabase } from '../db/client.js';
import { recordPairDecisions, listPairDecisions } from '../dedup/pair-decisions.js';
import { createLogger } from '../logger.js';
import { getDedupConfig } from '../dedup/config.js';
import { buildMatchExplanation } from '../dedup/explanations.js';
import type { GroupStatus } from '../types/enums.js';

// ── Errors ───────────────────────────────────────────────────────────────

export class StatusTransitionError extends Error {
  constructor(groupId: string, currentStatus: string) {
    super(`Cannot change status of group ${groupId}: status '${currentStatus}' is terminal`);
    this.name = 'StatusTransitionError';
  }
}
import { document, documentContent } from '../schema/sqlite/documents.js';
import {
  duplicateGroup,
  duplicateMember,
  duplicatePairDecision,
} from '../schema/sqlite/duplicates.js';
import { parseTagsJson } from './helpers.js';
import { incrementUsageStats } from './documents.js';
import type {
  DuplicateGroupFilters,
  DuplicateGroupSummary,
  DuplicateGroupDetail,
  DuplicateGroupMember,
  DuplicateGroupFiles,
  DuplicateStats,
  ConfidenceBucket,
  PaginatedResult,
  PaginationParams,
  SimilarityGraphFilters,
  GraphNode,
  GraphEdge,
  SimilarityGraphData,
  DuplicateInboxPage,
  DuplicateInboxQuery,
  DuplicateInboxQueue,
} from './types.js';
import {
  decodeDuplicateInboxCursor,
  DUPLICATE_HIGH_CONFIDENCE_THRESHOLD,
  encodeDuplicateInboxCursor,
} from './types.js';

// ── List queries ────────────────────────────────────────────────────────

function duplicateInboxQueueWhere(queue: DuplicateInboxQueue) {
  switch (queue) {
    case 'pending':
      return eq(duplicateGroup.status, 'pending');
    case 'high-confidence':
      return and(
        eq(duplicateGroup.status, 'pending'),
        gte(duplicateGroup.confidenceScore, DUPLICATE_HIGH_CONFIDENCE_THRESHOLD),
      );
    case 'ambiguous':
      return and(
        eq(duplicateGroup.status, 'pending'),
        lt(duplicateGroup.confidenceScore, DUPLICATE_HIGH_CONFIDENCE_THRESHOLD),
      );
    case 'ignored':
      return eq(duplicateGroup.status, 'ignored');
    case 'deleted':
      return eq(duplicateGroup.status, 'deleted');
  }
}

function duplicateInboxCorrespondentWhere(correspondent: string | undefined) {
  if (correspondent === undefined) return undefined;

  return sql`EXISTS (
    SELECT 1
    FROM duplicate_member inbox_member
    INNER JOIN document inbox_document ON inbox_document.id = inbox_member.document_id
    WHERE inbox_member.group_id = ${duplicateGroup.id}
      AND inbox_document.correspondent = ${correspondent}
  )`;
}

function duplicateInboxAfterWhere(cursor: {
  confidenceScore: number;
  createdAt: string;
  id: string;
}) {
  return or(
    lt(duplicateGroup.confidenceScore, cursor.confidenceScore),
    and(
      eq(duplicateGroup.confidenceScore, cursor.confidenceScore),
      lt(duplicateGroup.createdAt, cursor.createdAt),
    ),
    and(
      eq(duplicateGroup.confidenceScore, cursor.confidenceScore),
      eq(duplicateGroup.createdAt, cursor.createdAt),
      lt(duplicateGroup.id, cursor.id),
    ),
  );
}

function duplicateInboxBeforeWhere(cursor: {
  confidenceScore: number;
  createdAt: string;
  id: string;
}) {
  return or(
    gt(duplicateGroup.confidenceScore, cursor.confidenceScore),
    and(
      eq(duplicateGroup.confidenceScore, cursor.confidenceScore),
      gt(duplicateGroup.createdAt, cursor.createdAt),
    ),
    and(
      eq(duplicateGroup.confidenceScore, cursor.confidenceScore),
      eq(duplicateGroup.createdAt, cursor.createdAt),
      gt(duplicateGroup.id, cursor.id),
    ),
  );
}

function duplicateInboxConfidenceWhere(bounds: { minConfidence?: number; maxConfidence?: number }) {
  if (bounds.minConfidence === undefined && bounds.maxConfidence === undefined) return undefined;
  return and(
    bounds.minConfidence === undefined
      ? undefined
      : gte(duplicateGroup.confidenceScore, bounds.minConfidence),
    bounds.maxConfidence === undefined
      ? undefined
      : lte(duplicateGroup.confidenceScore, bounds.maxConfidence),
  );
}

function getAdjacentDuplicateGroupId(
  db: AppDatabase,
  query: {
    queue: DuplicateInboxQueue;
    correspondent?: string;
    minConfidence?: number;
    maxConfidence?: number;
    groupId: string;
    direction: 'next' | 'previous';
  },
): string | null {
  const current = db
    .select({
      id: duplicateGroup.id,
      confidenceScore: duplicateGroup.confidenceScore,
      createdAt: duplicateGroup.createdAt,
    })
    .from(duplicateGroup)
    .where(eq(duplicateGroup.id, query.groupId))
    .get();
  if (!current) return null;

  const positionWhere =
    query.direction === 'next'
      ? duplicateInboxAfterWhere(current)
      : duplicateInboxBeforeWhere(current);
  const ordering =
    query.direction === 'next'
      ? [
          desc(duplicateGroup.confidenceScore),
          desc(duplicateGroup.createdAt),
          desc(duplicateGroup.id),
        ]
      : [
          asc(duplicateGroup.confidenceScore),
          asc(duplicateGroup.createdAt),
          asc(duplicateGroup.id),
        ];

  return (
    db
      .select({ id: duplicateGroup.id })
      .from(duplicateGroup)
      .where(
        and(
          duplicateInboxQueueWhere(query.queue),
          duplicateInboxCorrespondentWhere(query.correspondent),
          duplicateInboxConfidenceWhere(query),
          positionWhere,
        ),
      )
      .orderBy(...ordering)
      .limit(1)
      .get()?.id ?? null
  );
}

/** Find the next queue row even after the current group leaves that queue. */
export function getNextDuplicateGroupId(
  db: AppDatabase,
  query: {
    queue: DuplicateInboxQueue;
    correspondent?: string;
    minConfidence?: number;
    maxConfidence?: number;
    afterGroupId: string;
  },
): string | null {
  return getAdjacentDuplicateGroupId(db, {
    queue: query.queue,
    correspondent: query.correspondent,
    minConfidence: query.minConfidence,
    maxConfidence: query.maxConfidence,
    groupId: query.afterGroupId,
    direction: 'next',
  });
}

/** Find the previous queue row even after the current group leaves that queue. */
export function getPreviousDuplicateGroupId(
  db: AppDatabase,
  query: {
    queue: DuplicateInboxQueue;
    correspondent?: string;
    minConfidence?: number;
    maxConfidence?: number;
    beforeGroupId: string;
  },
): string | null {
  return getAdjacentDuplicateGroupId(db, {
    queue: query.queue,
    correspondent: query.correspondent,
    minConfidence: query.minConfidence,
    maxConfidence: query.maxConfidence,
    groupId: query.beforeGroupId,
    direction: 'previous',
  });
}

export function listDuplicateInbox(
  db: AppDatabase,
  query: DuplicateInboxQuery,
): DuplicateInboxPage {
  const correspondentWhere = duplicateInboxCorrespondentWhere(query.correspondent);
  const confidenceWhere = duplicateInboxConfidenceWhere(query);
  const cursor = query.cursor ? decodeDuplicateInboxCursor(query.cursor) : null;
  const cursorWhere = cursor ? duplicateInboxAfterWhere(cursor) : undefined;
  const where = and(
    duplicateInboxQueueWhere(query.queue),
    correspondentWhere,
    confidenceWhere,
    cursorWhere,
  );

  const rows = db
    .select()
    .from(duplicateGroup)
    .where(where)
    .orderBy(
      desc(duplicateGroup.confidenceScore),
      desc(duplicateGroup.createdAt),
      desc(duplicateGroup.id),
    )
    .limit(query.limit + 1)
    .all();
  const hasNextPage = rows.length > query.limit;
  const groups = hasNextPage ? rows.slice(0, query.limit) : rows;
  const groupIds = groups.map((group) => group.id);
  const memberCounts =
    groupIds.length === 0
      ? []
      : db
          .select({
            groupId: duplicateMember.groupId,
            memberCount: count(),
          })
          .from(duplicateMember)
          .where(inArray(duplicateMember.groupId, groupIds))
          .groupBy(duplicateMember.groupId)
          .all();
  const countMap = new Map(memberCounts.map((row) => [row.groupId, row.memberCount]));
  const primaryDocs =
    groupIds.length === 0
      ? []
      : db
          .select({
            groupId: duplicateMember.groupId,
            title: document.title,
            paperlessId: document.paperlessId,
          })
          .from(duplicateMember)
          .innerJoin(document, eq(duplicateMember.documentId, document.id))
          .where(
            and(inArray(duplicateMember.groupId, groupIds), eq(duplicateMember.isPrimary, true)),
          )
          .all();
  const primaryMap = new Map(primaryDocs.map((row) => [row.groupId, row]));
  const items: DuplicateGroupSummary[] = groups.map((group) => {
    const primary = primaryMap.get(group.id);
    return {
      id: group.id,
      confidenceScore: group.confidenceScore,
      jaccardSimilarity: group.jaccardSimilarity,
      fuzzyTextRatio: group.fuzzyTextRatio,
      discriminativeScore: group.discriminativeScore,
      status: group.status,
      memberCount: countMap.get(group.id) ?? 0,
      archivedMemberCount: group.archivedMemberCount,
      primaryDocumentTitle: primary?.title ?? group.archivedPrimaryTitle ?? null,
      primaryPaperlessId: primary?.paperlessId ?? null,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
    };
  });

  const counts = db
    .select({
      pending: sql<number>`COALESCE(SUM(CASE WHEN ${duplicateGroup.status} = 'pending' THEN 1 ELSE 0 END), 0)`,
      highConfidence: sql<number>`COALESCE(SUM(CASE WHEN ${duplicateGroup.status} = 'pending' AND ${duplicateGroup.confidenceScore} >= ${DUPLICATE_HIGH_CONFIDENCE_THRESHOLD} THEN 1 ELSE 0 END), 0)`,
      ambiguous: sql<number>`COALESCE(SUM(CASE WHEN ${duplicateGroup.status} = 'pending' AND ${duplicateGroup.confidenceScore} < ${DUPLICATE_HIGH_CONFIDENCE_THRESHOLD} THEN 1 ELSE 0 END), 0)`,
      ignored: sql<number>`COALESCE(SUM(CASE WHEN ${duplicateGroup.status} = 'ignored' THEN 1 ELSE 0 END), 0)`,
      deleted: sql<number>`COALESCE(SUM(CASE WHEN ${duplicateGroup.status} = 'deleted' THEN 1 ELSE 0 END), 0)`,
    })
    .from(duplicateGroup)
    .where(and(correspondentWhere, confidenceWhere))
    .get() ?? {
    pending: 0,
    highConfidence: 0,
    ambiguous: 0,
    ignored: 0,
    deleted: 0,
  };
  const totalDeleted =
    correspondentWhere === undefined && confidenceWhere === undefined
      ? counts.deleted
      : (db
          .select({ value: count() })
          .from(duplicateGroup)
          .where(eq(duplicateGroup.status, 'deleted'))
          .get()?.value ?? 0);
  const lastItem = items.at(-1);

  return {
    items,
    nextCursor:
      hasNextPage && lastItem
        ? encodeDuplicateInboxCursor({
            confidenceScore: lastItem.confidenceScore,
            createdAt: lastItem.createdAt,
            id: lastItem.id,
          })
        : null,
    counts,
    totalDeleted,
    query,
  };
}

export function buildGroupWhere(
  filters: Pick<DuplicateGroupFilters, 'minConfidence' | 'maxConfidence' | 'status'> & {
    includeDeleted?: boolean;
  },
) {
  const conditions = [];

  if (filters.minConfidence !== undefined) {
    conditions.push(gte(duplicateGroup.confidenceScore, filters.minConfidence));
  }
  if (filters.maxConfidence !== undefined) {
    conditions.push(lte(duplicateGroup.confidenceScore, filters.maxConfidence));
  }
  if (filters.status !== undefined && filters.status.length > 0) {
    if (filters.status.length === 1) {
      conditions.push(eq(duplicateGroup.status, filters.status[0]));
    } else {
      conditions.push(inArray(duplicateGroup.status, filters.status));
    }
  } else if (!filters.includeDeleted) {
    // When no explicit status filter and includeDeleted is false, exclude deleted groups
    conditions.push(ne(duplicateGroup.status, 'deleted'));
  }

  return conditions.length > 0 ? and(...conditions) : undefined;
}

export function getDuplicateGroups(
  db: AppDatabase,
  filters: DuplicateGroupFilters,
  pagination: PaginationParams,
): PaginatedResult<DuplicateGroupSummary> {
  const where = buildGroupWhere(filters);

  const [{ value: total }] = db.select({ value: count() }).from(duplicateGroup).where(where).all();

  // Total member count across ALL matching groups (not just current page)
  const [{ value: totalMemberCount }] = db
    .select({ value: count() })
    .from(duplicateMember)
    .innerJoin(duplicateGroup, eq(duplicateMember.groupId, duplicateGroup.id))
    .where(where)
    .all();

  const orderCol =
    filters.sortBy === 'created_at'
      ? duplicateGroup.createdAt
      : filters.sortBy === 'member_count'
        ? sql`(SELECT COUNT(*) FROM duplicate_member WHERE group_id = ${duplicateGroup.id})`
        : filters.sortBy === 'updated_at'
          ? duplicateGroup.updatedAt
          : filters.sortBy === 'status'
            ? duplicateGroup.status
            : duplicateGroup.confidenceScore;
  const orderFn = filters.sortOrder === 'asc' ? asc : desc;

  const groups = db
    .select()
    .from(duplicateGroup)
    .where(where)
    .orderBy(orderFn(orderCol), orderFn(duplicateGroup.id))
    .limit(pagination.limit)
    .offset(pagination.offset)
    .all();

  if (groups.length === 0) {
    return {
      items: [],
      total,
      totalMemberCount,
      limit: pagination.limit,
      offset: pagination.offset,
    };
  }

  const groupIds = groups.map((g) => g.id);

  // Member counts per group
  const memberCounts = db
    .select({
      groupId: duplicateMember.groupId,
      memberCount: count(),
    })
    .from(duplicateMember)
    .where(inArray(duplicateMember.groupId, groupIds))
    .groupBy(duplicateMember.groupId)
    .all();

  const countMap = new Map(memberCounts.map((mc) => [mc.groupId, mc.memberCount]));

  // Primary document titles and paperless IDs per group
  const primaryDocs = db
    .select({
      groupId: duplicateMember.groupId,
      title: document.title,
      paperlessId: document.paperlessId,
    })
    .from(duplicateMember)
    .innerJoin(document, eq(duplicateMember.documentId, document.id))
    .where(and(inArray(duplicateMember.groupId, groupIds), eq(duplicateMember.isPrimary, true)))
    .all();

  const primaryMap = new Map(primaryDocs.map((pd) => [pd.groupId, pd]));

  const items: DuplicateGroupSummary[] = groups.map((g) => {
    const primary = primaryMap.get(g.id);
    return {
      id: g.id,
      confidenceScore: g.confidenceScore,
      jaccardSimilarity: g.jaccardSimilarity,
      fuzzyTextRatio: g.fuzzyTextRatio,
      discriminativeScore: g.discriminativeScore,
      status: g.status,
      memberCount: countMap.get(g.id) ?? 0,
      archivedMemberCount: g.archivedMemberCount,
      primaryDocumentTitle: primary?.title ?? g.archivedPrimaryTitle ?? null,
      primaryPaperlessId: primary?.paperlessId ?? null,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
    };
  });

  return { items, total, totalMemberCount, limit: pagination.limit, offset: pagination.offset };
}

// ── Detail query ────────────────────────────────────────────────────────

function fetchGroupWithMembers(
  db: AppDatabase,
  id: string,
  opts: { includeFullText: boolean },
): DuplicateGroupDetail | null {
  const group = db.select().from(duplicateGroup).where(eq(duplicateGroup.id, id)).get();

  if (!group) return null;

  const memberRows = db
    .select({
      memberId: duplicateMember.id,
      documentId: duplicateMember.documentId,
      isPrimary: duplicateMember.isPrimary,
      paperlessId: document.paperlessId,
      title: document.title,
      originalFileName: document.originalFileName,
      archiveSerialNumber: document.archiveSerialNumber,
      pageCount: document.pageCount,
      mimeType: document.mimeType,
      originalSize: document.originalSize,
      archiveSize: document.archiveSize,
      correspondent: document.correspondent,
      documentType: document.documentType,
      tagsJson: document.tagsJson,
      createdDate: document.createdDate,
    })
    .from(duplicateMember)
    .innerJoin(document, eq(duplicateMember.documentId, document.id))
    .where(eq(duplicateMember.groupId, id))
    .orderBy(
      desc(duplicateMember.isPrimary),
      asc(duplicateMember.documentId),
      asc(duplicateMember.id),
    )
    .all();

  const memberDocIds = memberRows.map((m) => m.documentId);

  type ContentRow = {
    documentId: string;
    fullText: string | null;
    normalizedText: string | null;
    wordCount: number | null;
  };

  let contentMap: Map<string, ContentRow>;
  if (memberDocIds.length === 0) {
    contentMap = new Map();
  } else if (opts.includeFullText) {
    const rows = db
      .select()
      .from(documentContent)
      .where(inArray(documentContent.documentId, memberDocIds))
      .all();
    contentMap = new Map(rows.map((c) => [c.documentId, c]));
  } else {
    const rows = db
      .select({
        documentId: documentContent.documentId,
        fullText: sql<string | null>`NULL`,
        normalizedText: sql<
          string | null
        >`COALESCE(${documentContent.normalizedText}, ${documentContent.fullText})`,
        wordCount: documentContent.wordCount,
      })
      .from(documentContent)
      .where(inArray(documentContent.documentId, memberDocIds))
      .all();
    contentMap = new Map(rows.map((c) => [c.documentId, c]));
  }

  const members: DuplicateGroupMember[] = memberRows.map((m) => {
    const content = contentMap.get(m.documentId);
    return {
      memberId: m.memberId,
      documentId: m.documentId,
      isPrimary: m.isPrimary ?? false,
      paperlessId: m.paperlessId,
      title: m.title,
      originalFileName: m.originalFileName,
      archiveSerialNumber: m.archiveSerialNumber,
      pageCount: m.pageCount,
      mimeType: m.mimeType,
      originalSize: m.originalSize,
      archiveSize: m.archiveSize,
      correspondent: m.correspondent,
      documentType: m.documentType,
      tags: parseTagsJson(m.tagsJson),
      createdDate: m.createdDate,
      content: content
        ? {
            fullText: opts.includeFullText ? content.fullText : null,
            wordCount: content.wordCount,
          }
        : null,
    };
  });
  const primaryDocumentId =
    memberRows.find((member) => member.isPrimary)?.documentId ?? memberRows[0]?.documentId;
  const matchExplanation = primaryDocumentId
    ? buildMatchExplanation(
        memberRows.map((member) => {
          const content = contentMap.get(member.documentId);
          return {
            documentId: member.documentId,
            text: content?.normalizedText ?? content?.fullText ?? null,
          };
        }),
        primaryDocumentId,
        getDedupConfig(db).fuzzySampleSize,
      )
    : null;

  return {
    id: group.id,
    confidenceScore: group.confidenceScore,
    jaccardSimilarity: group.jaccardSimilarity,
    fuzzyTextRatio: group.fuzzyTextRatio,
    discriminativeScore: group.discriminativeScore,
    algorithmVersion: group.algorithmVersion,
    status: group.status,
    archivedMemberCount: group.archivedMemberCount,
    archivedPrimaryTitle: group.archivedPrimaryTitle,
    deletedAt: group.deletedAt,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
    members,
    matchExplanation,
  };
}

export function getDuplicateGroup(db: AppDatabase, id: string): DuplicateGroupDetail | null {
  return fetchGroupWithMembers(db, id, { includeFullText: true });
}

export function getDuplicateGroupLight(db: AppDatabase, id: string): DuplicateGroupDetail | null {
  return fetchGroupWithMembers(db, id, { includeFullText: false });
}

/** Fetch file facts for this group's members, without downloading files or storing metadata. */
export async function getDuplicateGroupFiles(
  db: AppDatabase,
  id: string,
  client: {
    getDocumentMetadata(id: number, kind: 'files'): Promise<PaperlessFileMetadata>;
  },
): Promise<DuplicateGroupFiles | null> {
  const group = getDuplicateGroupLight(db, id);
  if (!group) return null;
  const members: DuplicateGroupFiles['members'] = new Array(group.members.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, group.members.length) }, async () => {
      while (next < group.members.length) {
        const index = next++;
        const member = group.members[index];
        members[index] = {
          documentId: member.documentId,
          paperlessId: member.paperlessId,
          ...(await client.getDocumentMetadata(member.paperlessId, 'files')),
        };
      }
    }),
  );
  const checksum = members[0]?.originalChecksum;
  let reclaimableBytes: number | null = 0;
  for (let index = 0; index < members.length; index++) {
    if (group.members[index].isPrimary) continue;
    const file = members[index];
    if (file.originalSize === null || (file.hasArchive && file.archiveSize === null)) {
      reclaimableBytes = null;
      break;
    }
    reclaimableBytes += file.originalSize + (file.hasArchive ? file.archiveSize! : 0);
  }
  return {
    members,
    identicalOriginals:
      members.length > 1 &&
      Boolean(checksum) &&
      members.every((member) => member.originalChecksum === checksum),
    reclaimableBytes,
  };
}

/** Refresh cached file sizes after analysis, with one read per unique pending member. */
export async function refreshPendingGroupFileSizes(
  db: AppDatabase,
  client: { getDocumentMetadata(id: number, kind: 'files'): Promise<PaperlessFileMetadata> },
  beforeRead?: () => Promise<void>,
): Promise<{ refreshed: number; failed: number }> {
  const members = db
    .selectDistinct({ id: document.id, paperlessId: document.paperlessId })
    .from(document)
    .innerJoin(duplicateMember, eq(duplicateMember.documentId, document.id))
    .innerJoin(duplicateGroup, eq(duplicateMember.groupId, duplicateGroup.id))
    .where(eq(duplicateGroup.status, 'pending'))
    .all();
  let refreshed = 0;
  let failed = 0;
  // Sequential reads use the client's existing retry/back-off and keep cancellation between reads.
  for (const member of members) {
    await beforeRead?.();
    let sizes: { originalSize: number | null; archiveSize: number | null };
    try {
      const metadata = await client.getDocumentMetadata(member.paperlessId, 'files');
      sizes = {
        originalSize: metadata.originalSize,
        archiveSize: metadata.hasArchive ? metadata.archiveSize : 0,
      };
      refreshed++;
    } catch {
      // A failed refresh cannot leave an old byte count looking current.
      sizes = { originalSize: null, archiveSize: null };
      failed++;
    }
    db.update(document).set(sizes).where(eq(document.id, member.id)).run();
  }
  return { refreshed, failed };
}

// ── Stats query ─────────────────────────────────────────────────────────

export function getDuplicateStats(db: AppDatabase): DuplicateStats {
  const [{ total }] = db.select({ total: count() }).from(duplicateGroup).all();

  // Count by status
  const statusCounts = db
    .select({
      status: duplicateGroup.status,
      count: count(),
    })
    .from(duplicateGroup)
    .groupBy(duplicateGroup.status)
    .all();

  const statusMap = new Map(statusCounts.map((s) => [s.status, s.count]));

  // Confidence histogram via CASE expression
  const buckets = db
    .select({
      bucket: sql<string>`CASE
        WHEN ${duplicateGroup.confidenceScore} < 0.50 THEN '0-50'
        WHEN ${duplicateGroup.confidenceScore} < 0.75 THEN '50-75'
        WHEN ${duplicateGroup.confidenceScore} < 0.85 THEN '75-85'
        WHEN ${duplicateGroup.confidenceScore} < 0.90 THEN '85-90'
        WHEN ${duplicateGroup.confidenceScore} < 0.95 THEN '90-95'
        ELSE '95-100'
      END`,
      count: count(),
    })
    .from(duplicateGroup)
    .groupBy(sql`1`)
    .all();

  const bucketDefs: { label: string; min: number; max: number }[] = [
    { label: '0-50%', min: 0, max: 0.5 },
    { label: '50-75%', min: 0.5, max: 0.75 },
    { label: '75-85%', min: 0.75, max: 0.85 },
    { label: '85-90%', min: 0.85, max: 0.9 },
    { label: '90-95%', min: 0.9, max: 0.95 },
    { label: '95-100%', min: 0.95, max: 1.0 },
  ];

  const bucketKeyMap: Record<string, string> = {
    '0-50': '0-50%',
    '50-75': '50-75%',
    '75-85': '75-85%',
    '85-90': '85-90%',
    '90-95': '90-95%',
    '95-100': '95-100%',
  };

  const bucketCountMap = new Map(buckets.map((b) => [bucketKeyMap[b.bucket] ?? b.bucket, b.count]));

  const confidenceDistribution: ConfidenceBucket[] = bucketDefs.map((def) => ({
    ...def,
    count: bucketCountMap.get(def.label) ?? 0,
  }));

  // Top correspondents (pending groups only)
  const topCorrespondents = db
    .select({
      correspondent: document.correspondent,
      groupCount: sql<number>`COUNT(DISTINCT ${duplicateMember.groupId})`,
    })
    .from(duplicateMember)
    .innerJoin(document, eq(duplicateMember.documentId, document.id))
    .innerJoin(duplicateGroup, eq(duplicateMember.groupId, duplicateGroup.id))
    .where(sql`${document.correspondent} IS NOT NULL AND ${duplicateGroup.status} = 'pending'`)
    .groupBy(document.correspondent)
    .orderBy(sql`COUNT(DISTINCT ${duplicateMember.groupId}) DESC`)
    .limit(10)
    .all() as { correspondent: string; groupCount: number }[];

  const candidates = db
    .selectDistinct({ documentId: duplicateMember.documentId })
    .from(duplicateMember)
    .innerJoin(duplicateGroup, eq(duplicateMember.groupId, duplicateGroup.id))
    .where(and(eq(duplicateGroup.status, 'pending'), eq(duplicateMember.isPrimary, false)));
  const storage = db
    .select({
      unknown: sql<number>`COALESCE(SUM(CASE WHEN ${document.originalSize} IS NULL OR ${document.archiveSize} IS NULL THEN 1 ELSE 0 END), 0)`,
      bytes: sql<number>`COALESCE(SUM(${document.originalSize} + ${document.archiveSize}), 0)`,
    })
    .from(document)
    .where(inArray(document.id, candidates))
    .get()!;

  return {
    reclaimableBytes: storage.unknown > 0 ? null : storage.bytes,
    totalGroups: total,
    pendingGroups: statusMap.get('pending') ?? 0,
    falsePositiveGroups: statusMap.get('false_positive') ?? 0,
    ignoredGroups: statusMap.get('ignored') ?? 0,
    deletedGroups: statusMap.get('deleted') ?? 0,
    confidenceDistribution,
    topCorrespondents,
  };
}

// ── Similarity graph query ───────────────────────────────────────────────

export function getSimilarityGraph(
  db: AppDatabase,
  filters: SimilarityGraphFilters,
): SimilarityGraphData {
  const where = buildGroupWhere(filters);

  // Count total matching groups
  const [{ value: totalGroupsMatched }] = db
    .select({ value: count() })
    .from(duplicateGroup)
    .where(where)
    .all();

  // Fetch top N groups by confidence desc
  const groups = db
    .select()
    .from(duplicateGroup)
    .where(where)
    .orderBy(desc(duplicateGroup.confidenceScore))
    .limit(filters.maxGroups)
    .all();

  if (groups.length === 0) {
    return { nodes: [], edges: [], totalGroupsMatched, groupsIncluded: 0 };
  }

  const groupIds = groups.map((g) => g.id);
  const groupMap = new Map(groups.map((g) => [g.id, g]));

  // Fetch all members for those groups
  const memberRows = db
    .select({
      groupId: duplicateMember.groupId,
      documentId: duplicateMember.documentId,
    })
    .from(duplicateMember)
    .where(inArray(duplicateMember.groupId, groupIds))
    .all();

  // Collect unique document IDs
  const docIds = [...new Set(memberRows.map((m) => m.documentId))];

  // Fetch document metadata
  const docRows =
    docIds.length > 0
      ? db
          .select({
            id: document.id,
            paperlessId: document.paperlessId,
            title: document.title,
            correspondent: document.correspondent,
            documentType: document.documentType,
          })
          .from(document)
          .where(inArray(document.id, docIds))
          .all()
      : [];

  const docMap = new Map(docRows.map((d) => [d.id, d]));

  // Build members-by-group lookup
  const membersByGroup = new Map<string, string[]>();
  for (const m of memberRows) {
    const list = membersByGroup.get(m.groupId);
    if (list) {
      list.push(m.documentId);
    } else {
      membersByGroup.set(m.groupId, [m.documentId]);
    }
  }

  // Count how many groups each document appears in
  const groupCountByDoc = new Map<string, number>();
  for (const m of memberRows) {
    groupCountByDoc.set(m.documentId, (groupCountByDoc.get(m.documentId) ?? 0) + 1);
  }

  // Build nodes from unique documents
  const nodes: GraphNode[] = docIds
    .map((id) => {
      const doc = docMap.get(id);
      if (!doc) return null;
      return {
        id: doc.id,
        paperlessId: doc.paperlessId,
        title: doc.title,
        correspondent: doc.correspondent,
        documentType: doc.documentType,
        groupCount: groupCountByDoc.get(id) ?? 1,
      };
    })
    .filter((n): n is GraphNode => n !== null);

  // Build edges: for each group with 2+ members, create pairwise edges
  const edges: GraphEdge[] = [];
  for (const [groupId, members] of membersByGroup) {
    if (members.length < 2) continue;
    const g = groupMap.get(groupId)!;
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        edges.push({
          source: members[i],
          target: members[j],
          groupId,
          confidenceScore: g.confidenceScore,
          status: g.status,
        });
      }
    }
  }

  return { nodes, edges, totalGroupsMatched, groupsIncluded: groups.length };
}

// ── Archive helpers ─────────────────────────────────────────────────────

export function archiveAndDeleteMembers(db: AppDatabase, groupId: string): boolean {
  const group = db
    .select({ id: duplicateGroup.id, status: duplicateGroup.status })
    .from(duplicateGroup)
    .where(eq(duplicateGroup.id, groupId))
    .get();

  if (!group) return false;

  // Snapshot member count and primary title before stripping
  const [{ memberCount }] = db
    .select({ memberCount: count() })
    .from(duplicateMember)
    .where(eq(duplicateMember.groupId, groupId))
    .all();

  const primaryDoc = db
    .select({ title: document.title })
    .from(duplicateMember)
    .innerJoin(document, eq(duplicateMember.documentId, document.id))
    .where(and(eq(duplicateMember.groupId, groupId), eq(duplicateMember.isPrimary, true)))
    .get();

  const now = new Date().toISOString();

  db.transaction((tx) => {
    tx.update(duplicateGroup)
      .set({
        status: 'deleted',
        archivedMemberCount: memberCount,
        archivedPrimaryTitle: primaryDoc?.title ?? null,
        deletedAt: now,
        updatedAt: now,
      })
      .where(eq(duplicateGroup.id, groupId))
      .run();

    tx.delete(duplicateMember).where(eq(duplicateMember.groupId, groupId)).run();
  });

  incrementUsageStats(db, { groupsActioned: 1 });

  return true;
}

// ── Mutations ───────────────────────────────────────────────────────────

export function setPrimaryDocument(db: AppDatabase, groupId: string, documentId: string): boolean {
  const group = db
    .select({ id: duplicateGroup.id })
    .from(duplicateGroup)
    .where(eq(duplicateGroup.id, groupId))
    .get();

  if (!group) return false;

  // Verify the document is a member of this group
  const member = db
    .select({ id: duplicateMember.id })
    .from(duplicateMember)
    .where(and(eq(duplicateMember.groupId, groupId), eq(duplicateMember.documentId, documentId)))
    .get();

  if (!member) return false;

  // Transaction: unset all, then set the new primary
  db.transaction((tx) => {
    tx.update(duplicateMember)
      .set({ isPrimary: false })
      .where(eq(duplicateMember.groupId, groupId))
      .run();

    tx.update(duplicateMember)
      .set({ isPrimary: true })
      .where(and(eq(duplicateMember.groupId, groupId), eq(duplicateMember.documentId, documentId)))
      .run();

    tx.update(duplicateGroup)
      .set({ updatedAt: new Date().toISOString(), primarySource: 'manual' })
      .where(eq(duplicateGroup.id, groupId))
      .run();
  });

  return true;
}

export class PrimaryMemberError extends Error {
  constructor(groupId: string, memberId: string) {
    super(`Cannot remove primary member ${memberId} from group ${groupId}: reassign primary first`);
    this.name = 'PrimaryMemberError';
  }
}

export function removeMemberFromGroup(db: AppDatabase, groupId: string, memberId: string): boolean {
  const member = db
    .select({
      id: duplicateMember.id,
      isPrimary: duplicateMember.isPrimary,
      paperlessId: document.paperlessId,
    })
    .from(duplicateMember)
    .innerJoin(document, eq(document.id, duplicateMember.documentId))
    .where(and(eq(duplicateMember.id, memberId), eq(duplicateMember.groupId, groupId)))
    .get();

  if (!member) return false;

  if (member.isPrimary) {
    throw new PrimaryMemberError(groupId, memberId);
  }

  const now = new Date().toISOString();

  db.transaction((tx) => {
    tx.delete(duplicateMember).where(eq(duplicateMember.id, memberId)).run();

    // Check remaining member count
    const [{ remaining }] = tx
      .select({ remaining: count() })
      .from(duplicateMember)
      .where(eq(duplicateMember.groupId, groupId))
      .all();

    if (remaining < 2) {
      // A single document is not a duplicate — auto-resolve
      tx.update(duplicateGroup)
        .set({ status: 'false_positive', updatedAt: now })
        .where(eq(duplicateGroup.id, groupId))
        .run();
    } else {
      if (remaining + 1 > 200) {
        createLogger('duplicate-decisions').warn(
          'Pair decisions skipped: group exceeds 200 members',
        );
      } else {
        const ids = tx
          .select({ id: document.paperlessId })
          .from(duplicateMember)
          .innerJoin(document, eq(document.id, duplicateMember.documentId))
          .where(eq(duplicateMember.groupId, groupId))
          .all();
        for (const other of ids)
          recordPairDecisions(
            tx as unknown as AppDatabase,
            [member.paperlessId, other.id],
            'member_removed',
          );
      }
      tx.update(duplicateGroup).set({ updatedAt: now }).where(eq(duplicateGroup.id, groupId)).run();
    }
  });

  return true;
}

function changeGroupPairDecisions(
  db: AppDatabase,
  groupId: string,
  from: GroupStatus,
  to: GroupStatus,
): void {
  if (from === to) return;
  if (to === 'false_positive') {
    const ids = db
      .select({ id: document.paperlessId })
      .from(duplicateMember)
      .innerJoin(document, eq(document.id, duplicateMember.documentId))
      .where(eq(duplicateMember.groupId, groupId))
      .limit(201)
      .all()
      .map((row) => row.id);
    if (ids.length > 200) {
      createLogger('duplicate-decisions').warn('Pair decisions skipped: group exceeds 200 members');
      return;
    }
    recordPairDecisions(db, ids, 'group_false_positive');
  } else if (from === 'false_positive' && to === 'pending') {
    const ids = db
      .select({ id: document.paperlessId })
      .from(duplicateMember)
      .innerJoin(document, eq(document.id, duplicateMember.documentId))
      .where(eq(duplicateMember.groupId, groupId));
    db.delete(duplicatePairDecision)
      .where(
        and(
          eq(duplicatePairDecision.source, 'group_false_positive'),
          inArray(duplicatePairDecision.paperlessIdLow, ids),
          inArray(duplicatePairDecision.paperlessIdHigh, ids),
        ),
      )
      .run();
  }
}

export function setGroupStatus(db: AppDatabase, groupId: string, status: GroupStatus): boolean {
  const group = db
    .select({ id: duplicateGroup.id, status: duplicateGroup.status })
    .from(duplicateGroup)
    .where(eq(duplicateGroup.id, groupId))
    .get();

  if (!group) return false;

  // Already at the requested status
  if (group.status === status) return true;

  // Deleted groups cannot be reopened — the documents no longer exist
  if (group.status === 'deleted') {
    throw new StatusTransitionError(groupId, group.status);
  }

  // Archive and strip members when transitioning to deleted
  if (status === 'deleted') {
    return archiveAndDeleteMembers(db, groupId);
  }

  const result = db.transaction((tx) => {
    changeGroupPairDecisions(
      tx as unknown as AppDatabase,
      groupId,
      group.status as GroupStatus,
      status,
    );
    return tx
      .update(duplicateGroup)
      .set({ status, updatedAt: new Date().toISOString() })
      .where(eq(duplicateGroup.id, groupId))
      .run();
  });

  if (result.changes > 0) {
    incrementUsageStats(db, { groupsActioned: 1 });
  }

  return result.changes > 0;
}

export function deleteDuplicateGroup(db: AppDatabase, groupId: string): boolean {
  // Members are cascade-deleted via FK constraint
  const result = db.delete(duplicateGroup).where(eq(duplicateGroup.id, groupId)).run();

  return result.changes > 0;
}

// ── Batch operations ────────────────────────────────────────────────────

const CHUNK_SIZE = 500;

function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

export function batchSetStatus(
  db: AppDatabase,
  groupIds: string[],
  status: GroupStatus,
): { updated: number } {
  let updated = 0;
  const now = new Date().toISOString();

  for (const chunk of chunkArray(groupIds, CHUNK_SIZE)) {
    const result = db.transaction((tx) => {
      const groups = tx
        .select({ id: duplicateGroup.id, status: duplicateGroup.status })
        .from(duplicateGroup)
        .where(and(inArray(duplicateGroup.id, chunk), ne(duplicateGroup.status, 'deleted')))
        .all();
      for (const group of groups)
        changeGroupPairDecisions(
          tx as unknown as AppDatabase,
          group.id,
          group.status as GroupStatus,
          status,
        );
      return tx
        .update(duplicateGroup)
        .set({ status, updatedAt: now })
        .where(and(inArray(duplicateGroup.id, chunk), ne(duplicateGroup.status, 'deleted')))
        .run();
    });
    updated += result.changes;
  }

  if (updated > 0) {
    incrementUsageStats(db, { groupsActioned: updated });
  }

  return { updated };
}

/** Purge deleted group records, or report the current count if it differs from the confirmation. */
export function purgeDeletedGroups(
  db: AppDatabase,
  expectedCount?: number,
): { purged: number; currentCount?: number } {
  const deleted = eq(duplicateGroup.status, 'deleted');
  return db.transaction(
    (tx) => {
      if (expectedCount !== undefined) {
        const currentCount = tx
          .select({ count: count() })
          .from(duplicateGroup)
          .where(deleted)
          .get()!.count;
        if (currentCount !== expectedCount) return { purged: 0, currentCount };
      }
      return { purged: tx.delete(duplicateGroup).where(deleted).run().changes };
    },
    { behavior: 'immediate' },
  );
}

// ── Cross-group cleanup ────────────────────────────────────────────────

export function removeDocumentFromAllGroups(
  db: AppDatabase,
  documentId: string,
): { groupsAffected: number; groupsAutoResolved: number } {
  // Find all groups that contain this document
  const memberships = db
    .select({
      memberId: duplicateMember.id,
      groupId: duplicateMember.groupId,
      isPrimary: duplicateMember.isPrimary,
    })
    .from(duplicateMember)
    .where(eq(duplicateMember.documentId, documentId))
    .all();

  if (memberships.length === 0) return { groupsAffected: 0, groupsAutoResolved: 0 };

  const now = new Date().toISOString();
  let groupsAutoResolved = 0;

  db.transaction((tx) => {
    // Delete all member rows for this document across all groups
    tx.delete(duplicateMember).where(eq(duplicateMember.documentId, documentId)).run();

    // Process each affected group
    for (const membership of memberships) {
      const [{ remaining }] = tx
        .select({ remaining: count() })
        .from(duplicateMember)
        .where(eq(duplicateMember.groupId, membership.groupId))
        .all();

      if (remaining < 2) {
        // Auto-resolve: fewer than 2 members means it's no longer a duplicate
        tx.update(duplicateGroup)
          .set({ status: 'false_positive', updatedAt: now })
          .where(
            and(eq(duplicateGroup.id, membership.groupId), ne(duplicateGroup.status, 'deleted')),
          )
          .run();
        groupsAutoResolved++;
      } else if (membership.isPrimary) {
        // The deleted document was primary in this group — promote the first remaining member
        const nextPrimary = tx
          .select({ id: duplicateMember.id })
          .from(duplicateMember)
          .where(eq(duplicateMember.groupId, membership.groupId))
          .limit(1)
          .get();

        if (nextPrimary) {
          tx.update(duplicateMember)
            .set({ isPrimary: true })
            .where(eq(duplicateMember.id, nextPrimary.id))
            .run();
        }

        tx.update(duplicateGroup)
          .set({ updatedAt: now })
          .where(eq(duplicateGroup.id, membership.groupId))
          .run();
      } else {
        tx.update(duplicateGroup)
          .set({ updatedAt: now })
          .where(eq(duplicateGroup.id, membership.groupId))
          .run();
      }
    }
  });

  return { groupsAffected: memberships.length, groupsAutoResolved };
}

/** Create one manual decision, returning its stable identity on repeated input. */
export function createPairDecision(db: AppDatabase, paperlessIds: [number, number]): string {
  if (paperlessIds[0] === paperlessIds[1])
    throw new RangeError('A decision requires two distinct IDs');
  return db.transaction((tx) => {
    recordPairDecisions(tx as unknown as AppDatabase, paperlessIds, 'manual');
    return tx
      .select({ id: duplicatePairDecision.id })
      .from(duplicatePairDecision)
      .where(
        and(
          eq(duplicatePairDecision.paperlessIdLow, Math.min(...paperlessIds)),
          eq(duplicatePairDecision.paperlessIdHigh, Math.max(...paperlessIds)),
        ),
      )
      .get()!.id;
  });
}

/** List decisions with current local titles, retaining IDs for documents absent from the library. */
export function listPairDecisionsWithDocuments(
  db: AppDatabase,
  options: { limit: number; cursor?: string },
) {
  const { items, nextCursor } = listPairDecisions(db, options);
  const paperlessIds = [
    ...new Set(items.flatMap((item) => [item.paperlessIdLow, item.paperlessIdHigh])),
  ];
  const titles = new Map(
    paperlessIds.length === 0
      ? []
      : db
          .select({ id: document.paperlessId, title: document.title })
          .from(document)
          .where(inArray(document.paperlessId, paperlessIds))
          .all()
          .map((row) => [row.id, row.title]),
  );
  return {
    items: items.map((item) => ({
      id: item.id,
      source: item.source,
      createdAt: item.createdAt,
      documents: [item.paperlessIdLow, item.paperlessIdHigh].map((paperlessId) => ({
        paperlessId,
        title: titles.get(paperlessId) ?? null,
      })),
    })),
    nextCursor,
    total: db.select({ value: count() }).from(duplicatePairDecision).get()!.value,
  };
}

export class PrimarySelectionConflictError extends Error {
  constructor() {
    super('The number of changing keepers no longer matches the preview');
  }
}

type PrimarySelectionOptions = {
  strategy: PrimaryStrategy;
  minConfidence?: number;
  includeManual?: boolean;
};

function planPrimarySelection(db: AppDatabase, options: PrimarySelectionOptions) {
  const rows = db
    .select({
      groupId: duplicateGroup.id,
      updatedAt: duplicateGroup.updatedAt,
      id: document.id,
      paperlessId: document.paperlessId,
      title: document.title,
      addedDate: document.addedDate,
      correspondent: document.correspondent,
      documentType: document.documentType,
      tagsJson: document.tagsJson,
      customFieldsJson: document.customFieldsJson,
      wordCount: documentContent.wordCount,
      isPrimary: duplicateMember.isPrimary,
    })
    .from(duplicateGroup)
    .innerJoin(duplicateMember, eq(duplicateMember.groupId, duplicateGroup.id))
    .innerJoin(document, eq(document.id, duplicateMember.documentId))
    .leftJoin(documentContent, eq(documentContent.documentId, document.id))
    .where(
      and(
        eq(duplicateGroup.status, 'pending'),
        gte(duplicateGroup.confidenceScore, options.minConfidence ?? 0),
        options.includeManual ? undefined : eq(duplicateGroup.primarySource, 'auto'),
      ),
    )
    .orderBy(asc(duplicateGroup.id), asc(document.paperlessId))
    .all();
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const members = groups.get(row.groupId) ?? [];
    members.push(row);
    groups.set(row.groupId, members);
  }
  const changes = [];
  let groupsEvaluated = 0;
  for (const [groupId, members] of groups) {
    const current = members.find((member) => member.isPrimary);
    if (!current) continue;
    groupsEvaluated++;
    const selection = selectPrimary(members, options.strategy);
    if (selection.documentId === current.id) continue;
    const proposed = members.find((member) => member.id === selection.documentId)!;
    changes.push({
      groupId,
      documentId: proposed.id,
      updatedAt: current.updatedAt,
      current: { paperlessId: current.paperlessId, title: current.title },
      proposed: { paperlessId: proposed.paperlessId, title: proposed.title },
      reason: selection.reason,
    });
  }
  return { groupsEvaluated, changes };
}

/** Preview local pending keepers without changing group or member state. */
export function previewPrimarySelection(db: AppDatabase, options: PrimarySelectionOptions) {
  return db.transaction(() => {
    const { groupsEvaluated, changes } = planPrimarySelection(db, options);
    return {
      groupsEvaluated,
      groupsChanging: changes.length,
      sample: changes
        .slice(0, 50)
        .map(({ groupId, current, proposed, reason }) => ({ groupId, current, proposed, reason })),
    };
  });
}

/** Recompute and apply a local keeper rule atomically; count drift requires a new preview.
 * An explicitly included manual group retains its protection for subsequent default applies. */
export function applyPrimarySelection(
  db: AppDatabase,
  options: PrimarySelectionOptions & { expectedChanging: number },
) {
  return db.transaction(
    (tx) => {
      const { changes } = planPrimarySelection(db, options);
      if (changes.length !== options.expectedChanging) throw new PrimarySelectionConflictError();
      for (const change of changes) {
        tx.update(duplicateMember)
          .set({ isPrimary: false })
          .where(eq(duplicateMember.groupId, change.groupId))
          .run();
        tx.update(duplicateMember)
          .set({ isPrimary: true })
          .where(
            and(
              eq(duplicateMember.groupId, change.groupId),
              eq(duplicateMember.documentId, change.documentId),
            ),
          )
          .run();
        const previous = Date.parse(change.updatedAt);
        const updatedAt = new Date(
          Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0),
        ).toISOString();
        tx.update(duplicateGroup)
          .set({ updatedAt })
          .where(eq(duplicateGroup.id, change.groupId))
          .run();
      }
      return { updated: changes.length };
    },
    { behavior: 'immediate' },
  );
}
