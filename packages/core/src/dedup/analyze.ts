/**
 * Analysis pipeline orchestrator — 10-stage deduplication engine.
 */

import { parseTagsJson } from '../queries/helpers.js';
import { selectPrimary, type PrimaryMember } from './primary.js';
import { loadSuppressedPairSet, pairDecisionKey } from './pair-decisions.js';
import { and, asc, eq, gt, inArray, isNotNull, lt, ne, count, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { document, documentContent, documentSignature } from '../schema/sqlite/documents.js';
import { duplicateGroup, duplicateMember } from '../schema/sqlite/duplicates.js';
import { appConfig, syncState } from '../schema/sqlite/app.js';
import { createLogger } from '../logger.js';
import { NORMALIZATION_VERSION, normalizeText } from '../sync/normalize.js';
import { textToShingles } from './shingles.js';
import { MinHash } from './minhash.js';
import { LSHIndex } from './lsh.js';
import { computeSimilarityScore } from './scoring.js';
import {
  emptyDiscriminativeTokens,
  extractDiscriminativeTokens,
  MAX_DISCRIMINATIVE_TEXT_CHARS,
} from './discriminative.js';
import { sampleText, sortFuzzyTokens } from './fuzzy.js';
import { UnionFind } from './union-find.js';
import { getDedupConfig } from './config.js';
import {
  checkAnalysisStaleness,
  clearAnalysisConfigHash,
  recordFirstAnalysis,
  saveAnalysisConfigHash,
} from './analysis-hash.js';
import { ALGORITHM_VERSION } from './types.js';
import { withSpan } from '../telemetry/spans.js';
import { withPyroscopeLabels } from '../telemetry/pyroscope.js';
import {
  analysisRunsTotal,
  analysisDuration,
  analysisStageDuration,
} from '../telemetry/metrics.js';
import type { AppDatabase } from '../db/client.js';
import type {
  AnalysisOptions,
  AnalysisResult,
  ScoredPair,
  SimilarityWeights,
  DocumentScoringData,
} from './types.js';

const PROGRESS_BATCH_SIZE = 50;
const SIGNATURE_BATCH_SIZE = 50;
const GROUP_WRITE_BATCH_SIZE = 50;
const MEMBER_INSERT_BATCH_SIZE = 100;
const SQL_VARIABLE_LIMIT = 500;
const BACKFILL_BATCH_SIZE = 500;
const NORMALIZATION_VERSION_KEY = 'dedup.normalizationVersion';
const EXACT_TEXT_SIMILARITY = { overall: 1, jaccard: 1, fuzzy: 1, discriminative: 1 };

/**
 * Re-normalizes stored `document_content.full_text` rows locally when the text
 * normalization version advances, clearing stale signatures and re-queuing
 * changed rows without re-fetching from Paperless.
 */
async function backfillNormalizationIfNeeded(
  db: AppDatabase,
  logger: ReturnType<typeof createLogger>,
  onProgress?: AnalysisOptions['onProgress'],
): Promise<void> {
  const versionRow = db
    .select({ value: appConfig.value })
    .from(appConfig)
    .where(eq(appConfig.key, NORMALIZATION_VERSION_KEY))
    .get();
  const storedVersion = versionRow ? Number(versionRow.value) : 0;
  if (Number.isFinite(storedVersion) && storedVersion >= NORMALIZATION_VERSION) {
    return;
  }

  let lastId: string | null = null;
  let updatedRows = 0;

  while (true) {
    const batch = db
      .select({
        id: documentContent.id,
        documentId: documentContent.documentId,
        fullText: documentContent.fullText,
        normalizedText: documentContent.normalizedText,
        wordCount: documentContent.wordCount,
        contentHash: documentContent.contentHash,
      })
      .from(documentContent)
      .where(
        lastId === null
          ? isNotNull(documentContent.fullText)
          : and(isNotNull(documentContent.fullText), gt(documentContent.id, lastId)),
      )
      .orderBy(asc(documentContent.id))
      .limit(BACKFILL_BATCH_SIZE)
      .all();

    if (batch.length === 0) break;
    lastId = batch[batch.length - 1].id;

    const contentUpdates: Array<{
      id: string;
      documentId: string;
      normalizedText: string;
      wordCount: number;
      contentHash: string;
    }> = [];

    for (const row of batch) {
      if (row.fullText === null) continue;
      const next = normalizeText(row.fullText);
      if (
        next.normalizedText !== row.normalizedText ||
        next.wordCount !== (row.wordCount ?? 0) ||
        next.contentHash !== row.contentHash
      ) {
        contentUpdates.push({
          id: row.id,
          documentId: row.documentId,
          ...next,
        });
      }
    }

    if (contentUpdates.length > 0) {
      const changedDocIds = contentUpdates.map((u) => u.documentId);
      db.transaction((tx) => {
        for (const update of contentUpdates) {
          tx.update(documentContent)
            .set({
              normalizedText: update.normalizedText,
              wordCount: update.wordCount,
              contentHash: update.contentHash,
            })
            .where(eq(documentContent.id, update.id))
            .run();
        }
        tx.delete(documentSignature)
          .where(inArray(documentSignature.documentId, changedDocIds))
          .run();
        tx.update(document)
          .set({ processingStatus: 'pending' })
          .where(inArray(document.id, changedDocIds))
          .run();
      });
      updatedRows += contentUpdates.length;
      await onProgress?.(0.01, `Backfilling normalized text (${updatedRows} updated)...`);
    }

    if (batch.length < BACKFILL_BATCH_SIZE) break;
  }

  const now = new Date().toISOString();
  db.insert(appConfig)
    .values({
      key: NORMALIZATION_VERSION_KEY,
      value: String(NORMALIZATION_VERSION),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: appConfig.key,
      set: {
        value: String(NORMALIZATION_VERSION),
        updatedAt: now,
      },
    })
    .run();

  if (updatedRows > 0) {
    logger.info(
      { updatedRows, normalizationVersion: NORMALIZATION_VERSION },
      'Backfilled document normalization',
    );
  }
}

function loadShortTextBuckets(db: AppDatabase, minWords: number, eligibleDocIds: Set<string>) {
  const rows = db
    .select({ documentId: documentContent.documentId, contentHash: documentContent.contentHash })
    .from(documentContent)
    .where(
      and(
        gt(documentContent.wordCount, 0),
        lt(documentContent.wordCount, minWords),
        ne(documentContent.normalizedText, ''),
        ne(documentContent.contentHash, ''),
      ),
    )
    .all();
  const byHash = new Map<string, string[]>();
  const byDocId = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.contentHash || !eligibleDocIds.has(row.documentId)) continue;
    const bucket = byHash.get(row.contentHash) ?? [];
    bucket.push(row.documentId);
    byHash.set(row.contentHash, bucket);
    byDocId.set(row.documentId, bucket);
  }
  return byDocId;
}

export async function runAnalysis(
  db: AppDatabase,
  options?: AnalysisOptions,
): Promise<AnalysisResult> {
  return withPyroscopeLabels({ operation: 'analysis' }, async () => {
    const logger = createLogger('analysis');
    const startTime = Date.now();
    const onProgress = options?.onProgress;

    // Stage 1: Load config
    await onProgress?.(0.0, 'Loading configuration...');
    const config = getDedupConfig(db);
    const { isStale, currentHash, lastHash } = checkAnalysisStaleness(db, config);
    const force = options?.force === true || isStale;
    logger.info({ config, force, isStale }, 'Analysis started');

    const result: AnalysisResult = {
      totalDocuments: 0,
      documentsAnalyzed: 0,
      documentsSkipped: 0,
      minWords: config.minWords,
      isFullRebuild: force,
      signaturesGenerated: 0,
      signaturesReused: 0,
      candidatePairsFound: 0,
      candidatePairsScored: 0,
      candidatePairsSkippedConnected: 0,
      pairsSuppressed: 0,
      groupsCreated: 0,
      groupsUpdated: 0,
      groupsRemoved: 0,
      durationMs: 0,
    };

    await backfillNormalizationIfNeeded(db, logger, onProgress);

    // Stage 2: Load documents
    await onProgress?.(0.02, 'Loading documents...');

    const libraryDocs = db
      .select({
        id: document.id,
        paperlessId: document.paperlessId,
        processingStatus: document.processingStatus,
        tagsJson: document.tagsJson,
      })
      .from(document)
      .all();

    const excludedTags = new Set(config.excludedTagNames.map((name) => name.toLowerCase()));
    const excludedDocIds = new Set(
      libraryDocs
        .filter((doc) =>
          parseTagsJson(doc.tagsJson).some((tag) => excludedTags.has(tag.toLowerCase())),
        )
        .map((doc) => doc.id),
    );
    const allDocs = libraryDocs.filter((doc) => !excludedDocIds.has(doc.id));
    result.totalDocuments = libraryDocs.length;

    if (libraryDocs.length === 0) {
      logger.info('No documents to analyze');
      await onProgress?.(1.0, 'No documents to analyze');
      result.durationMs = Date.now() - startTime;
      return result;
    }

    const allDocIds = new Set(allDocs.map((d) => d.id));

    // Load existing signatures before selecting incremental work so stale algorithm versions rebuild automatically
    const existingSignatures = new Map<
      string,
      { numPermutations: number; algorithmVersion: string }
    >();
    if (!force) {
      const sigs = db
        .select({
          documentId: documentSignature.documentId,
          numPermutations: documentSignature.numPermutations,
          algorithmVersion: documentSignature.algorithmVersion,
        })
        .from(documentSignature)
        .all();
      for (const sig of sigs) {
        existingSignatures.set(sig.documentId, {
          numPermutations: sig.numPermutations,
          algorithmVersion: sig.algorithmVersion,
        });
      }
    }

    // Docs to process: pending-only, plus any document whose stored signature used an older algorithm version (or all if force)
    const docsToProcess = force
      ? allDocs
      : allDocs.filter((d) => {
          if (d.processingStatus === 'pending') return true;
          const existing = existingSignatures.get(d.id);
          return existing !== undefined && existing.algorithmVersion !== ALGORITHM_VERSION;
        });

    logger.info({ total: allDocs.length, toProcess: docsToProcess.length }, 'Documents loaded');
    await onProgress?.(
      0.05,
      `Loaded ${allDocs.length} documents, ${docsToProcess.length} to process`,
    );

    // Stage 3: Generate MinHash signatures
    if (isStale) {
      // A cancelled rebuild must still look stale if settings are changed back afterwards.
      clearAnalysisConfigHash(db);
      // Excluded documents will not be rebuilt. Discard their old signatures before
      // a later tag edit makes them eligible for incremental reuse again.
      const excludedIds = [...excludedDocIds];
      for (let i = 0; i < excludedIds.length; i += SQL_VARIABLE_LIMIT) {
        db.delete(documentSignature)
          .where(
            inArray(documentSignature.documentId, excludedIds.slice(i, i + SQL_VARIABLE_LIMIT)),
          )
          .run();
      }
    } else if (lastHash === null) {
      // A cancelled first run can reuse committed batches only under these settings.
      recordFirstAnalysis(db, currentHash);
    }
    let sigGenerated = 0;
    let sigReused = 0;

    const processedDocIds: string[] = [];
    const shortDocIdsToMatch = new Set<string>();
    const skippedDocIds: string[] = [...excludedDocIds];
    let skipNoContent = 0;
    let skipTooShort = 0;
    let skipShinglesFailed = 0;

    for (let offset = 0; offset < docsToProcess.length; offset += SIGNATURE_BATCH_SIZE) {
      const batch = docsToProcess.slice(offset, offset + SIGNATURE_BATCH_SIZE);
      const docsNeedingContent: typeof batch = [];
      const batchSucceededIds = new Set<string>();

      for (const doc of batch) {
        // Check if signature already exists with matching numPermutations and algorithmVersion
        const existing = existingSignatures.get(doc.id);
        if (
          !force &&
          existing?.numPermutations === config.numPermutations &&
          existing.algorithmVersion === ALGORITHM_VERSION
        ) {
          sigReused++;
          batchSucceededIds.add(doc.id);
        } else {
          docsNeedingContent.push(doc);
        }
      }

      if (docsNeedingContent.length > 0) {
        const contentRows = db
          .select({
            documentId: documentContent.documentId,
            normalizedText: documentContent.normalizedText,
            wordCount: documentContent.wordCount,
            contentHash: documentContent.contentHash,
          })
          .from(documentContent)
          .where(
            inArray(
              documentContent.documentId,
              docsNeedingContent.map((d) => d.id),
            ),
          )
          .all();

        const contentByDocId = new Map(contentRows.map((row) => [row.documentId, row]));
        const pendingSignatures: Array<{
          documentId: string;
          minhashSignature: Buffer;
          algorithmVersion: string;
          numPermutations: number;
          createdAt: string;
        }> = [];
        const obsoleteSignatureIds: string[] = [];
        const now = new Date().toISOString();
        const discardSignature = (docId: string) => {
          // Delete any prior signature so stale/changed docs don't retry every run.
          if (force || existingSignatures.has(docId)) {
            obsoleteSignatureIds.push(docId);
          }
        };
        const markSkipped = (docId: string) => {
          skippedDocIds.push(docId);
          discardSignature(docId);
        };

        for (const doc of docsNeedingContent) {
          const content = contentByDocId.get(doc.id);

          if (!content || !content.normalizedText) {
            markSkipped(doc.id);
            skipNoContent++;
            continue;
          }

          const wordCount = content.wordCount ?? 0;
          if (wordCount < config.minWords) {
            if (wordCount > 0 && content.contentHash) {
              discardSignature(doc.id);
              shortDocIdsToMatch.add(doc.id);
              batchSucceededIds.add(doc.id);
            } else {
              markSkipped(doc.id);
              skipTooShort++;
            }
            continue;
          }

          const shingles = textToShingles(
            content.normalizedText,
            config.ngramSize,
            config.minWords,
          );
          if (!shingles) {
            markSkipped(doc.id);
            skipShinglesFailed++;
            continue;
          }

          const mh = new MinHash(config.numPermutations);
          mh.update(shingles);
          pendingSignatures.push({
            documentId: doc.id,
            minhashSignature: mh.serialize(),
            algorithmVersion: ALGORITHM_VERSION,
            numPermutations: config.numPermutations,
            createdAt: now,
          });
          batchSucceededIds.add(doc.id);
        }

        const versionRebuildIds = !force
          ? docsNeedingContent.filter((d) => d.processingStatus !== 'pending').map((d) => d.id)
          : [];

        if (pendingSignatures.length > 0 || obsoleteSignatureIds.length > 0) {
          db.transaction((tx) => {
            // Keep rebuilt/invalidated documents pending until Stage 9 completes so an
            // interrupted upgrade run retains its reconciliation scope on the next run.
            if (versionRebuildIds.length > 0) {
              tx.update(document)
                .set({ processingStatus: 'pending' })
                .where(inArray(document.id, versionRebuildIds))
                .run();
            }
            if (obsoleteSignatureIds.length > 0) {
              tx.delete(documentSignature)
                .where(inArray(documentSignature.documentId, obsoleteSignatureIds))
                .run();
            }
            if (pendingSignatures.length > 0) {
              tx.insert(documentSignature)
                .values(pendingSignatures)
                .onConflictDoUpdate({
                  target: documentSignature.documentId,
                  set: {
                    minhashSignature: sql`excluded.minhash_signature`,
                    algorithmVersion: sql`excluded.algorithm_version`,
                    numPermutations: sql`excluded.num_permutations`,
                    createdAt: sql`excluded.created_at`,
                  },
                })
                .run();
            }
          });
          sigGenerated += pendingSignatures.length;
        }
      }

      for (const doc of batch) {
        if (batchSucceededIds.has(doc.id)) {
          processedDocIds.push(doc.id);
        }
      }

      const processedSoFar = Math.min(offset + batch.length, docsToProcess.length);
      const sigPhase = processedSoFar / docsToProcess.length;
      await onProgress?.(
        0.05 + 0.35 * sigPhase,
        `Processing signatures: ${processedSoFar}/${docsToProcess.length}`,
        sigPhase,
      );
    }

    result.signaturesGenerated = sigGenerated;
    result.signaturesReused = sigReused;
    result.documentsAnalyzed = processedDocIds.length;
    result.documentsSkipped = skippedDocIds.length;
    result.skipReasons = {
      excludedByTag: excludedDocIds.size,
      noContent: skipNoContent,
      tooShort: skipTooShort,
      shinglesFailed: skipShinglesFailed,
    };

    logger.info(
      { generated: sigGenerated, reused: sigReused, skipped: skippedDocIds.length },
      'Signatures processed',
    );
    await onProgress?.(0.4, `Signatures: ${sigGenerated} generated, ${sigReused} reused`);

    // Stage 4: Build LSH index from ALL signatures
    await onProgress?.(0.4, 'Building LSH index...');

    const { lshIndex, signatureMap } = await withSpan(
      'dedupe.analysis.build_lsh_index',
      {},
      async (span) => {
        const allSignatureRows = db
          .select({
            documentId: documentSignature.documentId,
            minhashSignature: documentSignature.minhashSignature,
          })
          .from(documentSignature)
          .where(
            and(
              eq(documentSignature.numPermutations, config.numPermutations),
              eq(documentSignature.algorithmVersion, ALGORITHM_VERSION),
            ),
          )
          .all();

        const idx = new LSHIndex(config.numPermutations, config.numBands);
        const sigMap = new Map<string, Uint32Array>();

        for (const row of allSignatureRows) {
          if (!row.minhashSignature || excludedDocIds.has(row.documentId)) continue;
          const sig = new Uint32Array(
            row.minhashSignature.buffer.slice(
              row.minhashSignature.byteOffset,
              row.minhashSignature.byteOffset + row.minhashSignature.byteLength,
            ),
          );
          idx.insert(row.documentId, sig);
          sigMap.set(row.documentId, sig);
        }

        span.setAttribute('index.size', sigMap.size);
        return { lshIndex: idx, signatureMap: sigMap };
      },
    );

    logger.info({ indexedSignatures: signatureMap.size }, 'LSH index built');
    await onProgress?.(0.5, `LSH index built with ${signatureMap.size} signatures`);

    // Load existing groups and their members in bulk to match by member set
    const existingGroups = db.select().from(duplicateGroup).all();

    const membersByGroupId = new Map<string, Set<string>>();
    if (existingGroups.length > 0) {
      const allMembers = db
        .select({
          groupId: duplicateMember.groupId,
          documentId: duplicateMember.documentId,
        })
        .from(duplicateMember)
        .all();

      for (const member of allMembers) {
        let groupSet = membersByGroupId.get(member.groupId);
        if (!groupSet) {
          groupSet = new Set<string>();
          membersByGroupId.set(member.groupId, groupSet);
        }
        groupSet.add(member.documentId);
      }
    }

    const existingGroupMembers = new Map<
      string,
      { groupId: string; memberIds: Set<string>; status: string }
    >();
    for (const group of existingGroups) {
      const memberIds = membersByGroupId.get(group.id) ?? new Set<string>();
      const memberKey = [...memberIds].sort().join('|');
      existingGroupMembers.set(memberKey, {
        groupId: group.id,
        memberIds,
        status: group.status,
      });
    }

    const pendingGroupsByDoc = new Map<string, Set<string>[]>();
    for (const group of existingGroupMembers.values()) {
      if (group.status !== 'pending') continue;
      for (const id of group.memberIds) {
        const groups = pendingGroupsByDoc.get(id) ?? [];
        groups.push(group.memberIds);
        pendingGroupsByDoc.set(id, groups);
      }
    }

    // Stage 5: Find candidate pairs
    await onProgress?.(0.5, 'Finding candidate pairs...');

    // Include skipped docsToProcess (e.g. invalidated stale-version docs) so Stage 5 expands
    // their pending groups for remaining members and Stage 8 reconciles stale groups.
    let searchDocIds = force ? [...allDocIds] : docsToProcess.map((d) => d.id);

    let candidatePairCount = 0;
    const filteredPairs: { docId1: string; docId2: string; jaccard: number }[] = [];
    const jaccardPreFilter = config.similarityThreshold * 0.8;
    const searchedDocIds = new Set<string>();

    const scope = new Set(searchDocIds);
    const queue = [...searchDocIds];
    let shortTextByDocId: ReturnType<typeof loadShortTextBuckets> | undefined;
    const searchedShortTextBuckets = new Set<string[]>();
    const extendSearch = (docId: string) => {
      if (scope.has(docId)) return;
      scope.add(docId);
      queue.push(docId);
    };
    const expandPendingGroups = (docId: string) => {
      if (force) return;
      for (const members of pendingGroupsByDoc.get(docId) ?? []) {
        for (const memberId of members) extendSearch(memberId);
      }
    };

    if (!force) {
      for (const excludedId of excludedDocIds) {
        expandPendingGroups(excludedId);
      }
    }

    for (let i = 0; i < queue.length; i++) {
      const docId = queue[i];
      expandPendingGroups(docId);
      const sig = signatureMap.get(docId);
      if (!sig) {
        // Load completed short peers only once, when a short document needs matching or
        // a signatureless member of a pending group needs rechecking.
        if (
          allDocIds.has(docId) &&
          (shortDocIdsToMatch.has(docId) || pendingGroupsByDoc.has(docId))
        ) {
          shortTextByDocId ??= loadShortTextBuckets(db, config.minWords, allDocIds);
          const bucket = shortTextByDocId.get(docId);
          if (bucket && bucket.length > 1 && !searchedShortTextBuckets.has(bucket)) {
            searchedShortTextBuckets.add(bucket);
            candidatePairCount += (bucket.length * (bucket.length - 1)) / 2;
            for (const memberId of bucket) extendSearch(memberId);
          }
        }
        continue;
      }
      searchedDocIds.add(docId);

      const candidates = lshIndex.getCandidates(sig);
      candidates.delete(docId); // Remove self

      for (const candidateId of candidates) {
        // The queue can grow as pending groups are discovered. A previously searched
        // document has already handled this unordered pair, regardless of ID order.
        if (searchedDocIds.has(candidateId)) continue;
        const candidateSig = signatureMap.get(candidateId);
        if (!candidateSig) continue;
        candidatePairCount++;
        const jaccard = MinHash.jaccardFromArrays(sig, candidateSig);
        if (jaccard >= jaccardPreFilter) {
          const [id1, id2] = docId < candidateId ? [docId, candidateId] : [candidateId, docId];
          filteredPairs.push({ docId1: id1, docId2: id2, jaccard });
          expandPendingGroups(candidateId);
        }
      }
    }

    searchDocIds = [...scope];

    result.candidatePairsFound = candidatePairCount;
    logger.info({ candidatePairs: candidatePairCount }, 'Candidate pairs found');
    await onProgress?.(0.55, `Found ${candidatePairCount} candidate pairs`);

    // Stage 6: Score candidates
    const scoringStart = Date.now();
    await onProgress?.(0.55, 'Scoring candidate pairs...');

    const weights: SimilarityWeights = {
      jaccard: config.confidenceWeightJaccard,
      fuzzy: config.confidenceWeightFuzzy,
      discriminativePenaltyStrength: config.discriminativePenaltyStrength,
    };

    // Collect all document IDs needed for scoring
    const scoringDocIds = new Set<string>();
    for (const pair of filteredPairs) {
      scoringDocIds.add(pair.docId1);
      scoringDocIds.add(pair.docId2);
    }

    // Load document metadata in batches
    const docDataMap = new Map<string, DocumentScoringData>();
    const scoringDocIdArray = [...scoringDocIds];

    for (let i = 0; i < scoringDocIdArray.length; i += SQL_VARIABLE_LIMIT) {
      const batch = scoringDocIdArray.slice(i, i + SQL_VARIABLE_LIMIT);
      const rows = db
        .select({
          id: document.id,
          title: document.title,
        })
        .from(document)
        .where(inArray(document.id, batch))
        .all();

      for (const row of rows) {
        docDataMap.set(row.id, {
          id: row.id,
          title: row.title,
          normalizedText: '',
          sortedTokens: '',
          discriminativeTokens: emptyDiscriminativeTokens(),
        });
      }

      if (i + SQL_VARIABLE_LIMIT < scoringDocIdArray.length) {
        await onProgress?.(0.55, 'Scoring candidate pairs...');
      }
    }

    // Load sampled text for fuzzy and discriminative scoring
    if (weights.fuzzy > 0 || weights.discriminativePenaltyStrength > 0) {
      const discriminativeSampleSize = Math.max(
        config.fuzzySampleSize,
        MAX_DISCRIMINATIVE_TEXT_CHARS,
      );
      for (let i = 0; i < scoringDocIdArray.length; i += SQL_VARIABLE_LIMIT) {
        const batch = scoringDocIdArray.slice(i, i + SQL_VARIABLE_LIMIT);
        const rows = db
          .select({
            documentId: documentContent.documentId,
            normalizedText: documentContent.normalizedText,
          })
          .from(documentContent)
          .where(inArray(documentContent.documentId, batch))
          .all();

        for (const row of rows) {
          const data = docDataMap.get(row.documentId);
          if (data && row.normalizedText) {
            data.normalizedText = sampleText(row.normalizedText, config.fuzzySampleSize);
            data.sortedTokens = sortFuzzyTokens(data.normalizedText);
            data.discriminativeTokens = extractDiscriminativeTokens(
              sampleText(row.normalizedText, discriminativeSampleSize),
            );
          }
        }

        if (i + SQL_VARIABLE_LIMIT < scoringDocIdArray.length) {
          await onProgress?.(0.55, 'Scoring candidate pairs...');
        }
      }
    }

    // Build paperlessId lookup for pair decisions and primary selection
    const paperlessIdMap = new Map<string, number>();
    for (const doc of allDocs) {
      paperlessIdMap.set(doc.id, doc.paperlessId);
    }

    const suppressedPairs = loadSuppressedPairSet(db);

    // Strongest pairs connect components first; redundant edges need no fuzzy scoring.
    filteredPairs.sort((left, right) => right.jaccard - left.jaccard);
    const uf = new UnionFind<string>();
    const scoredPairs: ScoredPair[] = [];

    for (let i = 0; i < filteredPairs.length; i++) {
      const pair = filteredPairs[i];
      const doc1 = docDataMap.get(pair.docId1);
      const doc2 = docDataMap.get(pair.docId2);

      if (!doc1 || !doc2) continue;

      if (uf.find(pair.docId1) === uf.find(pair.docId2)) {
        result.candidatePairsSkippedConnected++;
      } else {
        const similarity = computeSimilarityScore(doc1, doc2, pair.jaccard, weights, {
          fuzzySampleSize: config.fuzzySampleSize,
        });

        if (similarity.overall >= config.similarityThreshold) {
          const key = pairDecisionKey(
            paperlessIdMap.get(pair.docId1)!,
            paperlessIdMap.get(pair.docId2)!,
          );
          if (suppressedPairs.has(key)) result.pairsSuppressed++;
          else {
            scoredPairs.push({ docId1: pair.docId1, docId2: pair.docId2, similarity });
            uf.union(pair.docId1, pair.docId2);
          }
        }
      }

      if (i % PROGRESS_BATCH_SIZE === 0) {
        const scorePhase = i / filteredPairs.length;
        await onProgress?.(
          0.55 + 0.25 * scorePhase,
          `Scoring: ${i}/${filteredPairs.length}`,
          scorePhase,
        );
      }
    }

    for (const bucket of searchedShortTextBuckets) {
      const unseen = new Set(bucket);
      let pairsChecked = 0;
      // Walk the allowed connections without building all pair combinations. After a member
      // joins a component, other edges into that member are redundant within the component.
      for (const root of bucket) {
        if (!unseen.delete(root)) continue;
        const connected = [root];
        for (const docId1 of connected) {
          if (unseen.size === 0) break;
          for (const docId2 of unseen) {
            const key = pairDecisionKey(paperlessIdMap.get(docId1)!, paperlessIdMap.get(docId2)!);
            if (suppressedPairs.has(key)) {
              result.pairsSuppressed++;
            } else {
              unseen.delete(docId2);
              connected.push(docId2);
              scoredPairs.push({ docId1, docId2, similarity: EXACT_TEXT_SIMILARITY });
              uf.union(docId1, docId2);
            }
            pairsChecked++;
            if (pairsChecked % PROGRESS_BATCH_SIZE === 0) {
              await onProgress?.(0.8, 'Matching identical short documents...');
            }
          }
        }
      }
      result.candidatePairsSkippedConnected +=
        (bucket.length * (bucket.length - 1)) / 2 - pairsChecked;
    }

    result.candidatePairsScored = scoredPairs.length;
    analysisStageDuration().record((Date.now() - scoringStart) / 1000, { stage: 'scoring' });
    logger.info({ scoredPairs: scoredPairs.length }, 'Pairs scored');
    await onProgress?.(0.8, `Scored ${scoredPairs.length} pairs above threshold`);

    // Stage 7: Form groups via union-find
    await onProgress?.(0.8, 'Forming duplicate groups...');

    // Group scored pairs by their union-find root
    const groupedPairs = new Map<string, ScoredPair[]>();
    for (const pair of scoredPairs) {
      const root = uf.find(pair.docId1);
      if (!groupedPairs.has(root)) {
        groupedPairs.set(root, []);
      }
      groupedPairs.get(root)!.push(pair);
    }

    // Build member sets for each group
    const groupMembers = new Map<string, Set<string>>();
    for (const [root, pairs] of groupedPairs) {
      const members = new Set<string>();
      for (const pair of pairs) {
        members.add(pair.docId1);
        members.add(pair.docId2);
      }
      groupMembers.set(root, members);
    }

    logger.info({ groups: groupMembers.size }, 'Groups formed');
    await onProgress?.(0.85, `Formed ${groupMembers.size} duplicate groups`);

    // Stage 8: Write results in bounded batches
    await onProgress?.(0.85, 'Writing results...');

    // Build groupId -> memberIds lookup for deletion scope check
    const existingGroupMemberIds = new Map<string, Set<string>>();
    for (const entry of existingGroupMembers.values()) {
      existingGroupMemberIds.set(entry.groupId, entry.memberIds);
    }

    // Build document -> new group members lookup for subsumption check
    const docToNewGroupMembers = new Map<string, Set<string>>();
    for (const [, members] of groupMembers) {
      for (const docId of members) {
        docToNewGroupMembers.set(docId, members);
      }
    }

    interface GroupWritePlan {
      existingGroupId?: string;
      memberArray: string[];
      avgOverall: number;
      avgJaccard: number;
      avgFuzzy: number;
      avgDiscriminative: number;
    }

    // Track which existing groups are still active
    const activeExistingGroupIds = new Set<string>();
    const groupWritePlans: GroupWritePlan[] = [];

    for (const [root, members] of groupMembers) {
      const pairs = groupedPairs.get(root) ?? [];
      const memberArray = [...members];

      // Average component scores across pairs
      let avgJaccard = 0;
      let avgFuzzy = 0;
      let avgDiscriminative = 0;
      let avgOverall = 0;

      if (pairs.length > 0) {
        for (const pair of pairs) {
          avgJaccard += pair.similarity.jaccard;
          avgFuzzy += pair.similarity.fuzzy;
          avgDiscriminative += pair.similarity.discriminative;
          avgOverall += pair.similarity.overall;
        }
        avgJaccard /= pairs.length;
        avgFuzzy /= pairs.length;
        avgDiscriminative /= pairs.length;
        avgOverall /= pairs.length;
      }

      // Check if matches existing group by member set
      const memberKey = [...memberArray].sort().join('|');
      const existing = existingGroupMembers.get(memberKey);

      if (existing) {
        activeExistingGroupIds.add(existing.groupId);
      }

      groupWritePlans.push({
        existingGroupId: existing?.groupId,
        memberArray,
        avgOverall,
        avgJaccard,
        avgFuzzy,
        avgDiscriminative,
      });
    }

    // Identify stale pending groups (preserve user-actioned groups):
    // 1. Subsumed: all members appear in a newly-formed expanded group
    // 2. Stale: at least one member was in the search scope but group wasn't re-detected
    const searchDocIdSet = new Set(searchDocIds);
    const staleGroupIds: string[] = [];
    for (const group of existingGroups) {
      if (activeExistingGroupIds.has(group.id)) continue;
      if (group.status !== 'pending') continue;

      const memberIds = existingGroupMemberIds.get(group.id);
      if (!memberIds || memberIds.size === 0) continue;

      const firstMember = [...memberIds][0];
      const newGroupMembers = docToNewGroupMembers.get(firstMember);
      const isSubsumed = newGroupMembers && [...memberIds].every((id) => newGroupMembers.has(id));

      if (!isSubsumed) {
        const wasEvaluated = [...memberIds].some(
          (id) => searchDocIdSet.has(id) || excludedDocIds.has(id),
        );
        if (!wasEvaluated) continue;
      }

      staleGroupIds.push(group.id);
    }

    // Group overlapping replacement plans and stale predecessors into atomic clusters so a
    // replacement group and its stale predecessor(s) are never split across transaction boundaries.
    const stage8Uf = new UnionFind<string>();
    const docToPlanKey = new Map<string, string>();
    for (let planIdx = 0; planIdx < groupWritePlans.length; planIdx++) {
      const planKey = `plan:${planIdx}`;
      stage8Uf.find(planKey);
      for (const docId of groupWritePlans[planIdx].memberArray) {
        docToPlanKey.set(docId, planKey);
      }
    }
    for (let staleIdx = 0; staleIdx < staleGroupIds.length; staleIdx++) {
      const staleKey = `stale:${staleIdx}`;
      stage8Uf.find(staleKey);
      const memberIds = existingGroupMemberIds.get(staleGroupIds[staleIdx]);
      if (!memberIds) continue;
      for (const docId of memberIds) {
        const overlappingPlanKey = docToPlanKey.get(docId);
        if (overlappingPlanKey) {
          stage8Uf.union(staleKey, overlappingPlanKey);
        }
      }
    }

    interface GroupWriteBatch {
      plans: GroupWritePlan[];
      staleIds: string[];
    }

    const clustersByRoot = new Map<string, GroupWriteBatch>();
    const getOrCreateCluster = (root: string): GroupWriteBatch => {
      let cluster = clustersByRoot.get(root);
      if (!cluster) {
        cluster = { plans: [], staleIds: [] };
        clustersByRoot.set(root, cluster);
      }
      return cluster;
    };

    for (let planIdx = 0; planIdx < groupWritePlans.length; planIdx++) {
      getOrCreateCluster(stage8Uf.find(`plan:${planIdx}`)).plans.push(groupWritePlans[planIdx]);
    }
    for (let staleIdx = 0; staleIdx < staleGroupIds.length; staleIdx++) {
      getOrCreateCluster(stage8Uf.find(`stale:${staleIdx}`)).staleIds.push(staleGroupIds[staleIdx]);
    }

    const groupWriteBatches: GroupWriteBatch[] = [];
    let currentBatch: GroupWriteBatch = { plans: [], staleIds: [] };
    for (const cluster of clustersByRoot.values()) {
      const currentSize = currentBatch.plans.length + currentBatch.staleIds.length;
      const clusterSize = cluster.plans.length + cluster.staleIds.length;
      if (currentSize > 0 && currentSize + clusterSize > GROUP_WRITE_BATCH_SIZE) {
        groupWriteBatches.push(currentBatch);
        currentBatch = { plans: [], staleIds: [] };
      }
      currentBatch.plans.push(...cluster.plans);
      currentBatch.staleIds.push(...cluster.staleIds);
    }
    if (currentBatch.plans.length + currentBatch.staleIds.length > 0) {
      groupWriteBatches.push(currentBatch);
    }

    const totalGroupBatches = groupWriteBatches.length;
    let completedGroupBatches = 0;

    for (const batch of groupWriteBatches) {
      const now = new Date().toISOString();

      const primaryFactMap = new Map<string, PrimaryMember>();
      if (config.primaryStrategy !== 'lowest_id') {
        const newMemberIdSet = new Set<string>();
        for (const plan of batch.plans) {
          if (!plan.existingGroupId) {
            for (const id of plan.memberArray) {
              newMemberIdSet.add(id);
            }
          }
        }
        const newMemberIds = [...newMemberIdSet];
        for (let i = 0; i < newMemberIds.length; i += SQL_VARIABLE_LIMIT) {
          const idChunk = newMemberIds.slice(i, i + SQL_VARIABLE_LIMIT);
          const rows = db
            .select({
              id: document.id,
              paperlessId: document.paperlessId,
              addedDate: document.addedDate,
              correspondent: document.correspondent,
              documentType: document.documentType,
              tagsJson: document.tagsJson,
              customFieldsJson: document.customFieldsJson,
              wordCount: documentContent.wordCount,
            })
            .from(document)
            .leftJoin(documentContent, eq(documentContent.documentId, document.id))
            .where(inArray(document.id, idChunk))
            .all();
          for (const row of rows) {
            primaryFactMap.set(row.id, row);
          }
          if (i + SQL_VARIABLE_LIMIT < newMemberIds.length) {
            const stage8Phase =
              totalGroupBatches > 0 ? completedGroupBatches / totalGroupBatches : 0;
            await onProgress?.(0.85 + 0.1 * stage8Phase, 'Writing results...', stage8Phase);
          }
        }
      }

      const newGroupsToInsert: Array<{
        id: string;
        confidenceScore: number;
        jaccardSimilarity: number;
        fuzzyTextRatio: number;
        discriminativeScore: number;
        algorithmVersion: string;
        createdAt: string;
        updatedAt: string;
      }> = [];
      const newMembersToInsert: Array<{
        groupId: string;
        documentId: string;
        isPrimary: boolean;
      }> = [];
      const updatesInBatch: GroupWritePlan[] = [];

      for (const plan of batch.plans) {
        if (plan.existingGroupId) {
          updatesInBatch.push(plan);
        } else {
          const groupId = nanoid();
          newGroupsToInsert.push({
            id: groupId,
            confidenceScore: plan.avgOverall,
            jaccardSimilarity: plan.avgJaccard,
            fuzzyTextRatio: plan.avgFuzzy,
            discriminativeScore: plan.avgDiscriminative,
            algorithmVersion: ALGORITHM_VERSION,
            createdAt: now,
            updatedAt: now,
          });

          const primaryMembers: PrimaryMember[] = [];
          if (config.primaryStrategy === 'lowest_id') {
            for (const id of plan.memberArray) {
              primaryMembers.push({ id, paperlessId: paperlessIdMap.get(id)! });
            }
          } else {
            for (const id of plan.memberArray) {
              const fact = primaryFactMap.get(id);
              if (fact) primaryMembers.push(fact);
            }
          }
          const { documentId: primaryId } = selectPrimary(primaryMembers, config.primaryStrategy);

          for (const documentId of plan.memberArray) {
            newMembersToInsert.push({
              groupId,
              documentId,
              isPrimary: documentId === primaryId,
            });
          }
        }
      }

      db.transaction((tx) => {
        for (let i = 0; i < batch.staleIds.length; i += SQL_VARIABLE_LIMIT) {
          const idChunk = batch.staleIds.slice(i, i + SQL_VARIABLE_LIMIT);
          tx.delete(duplicateMember).where(inArray(duplicateMember.groupId, idChunk)).run();
          tx.delete(duplicateGroup).where(inArray(duplicateGroup.id, idChunk)).run();
        }

        for (const plan of updatesInBatch) {
          tx.update(duplicateGroup)
            .set({
              confidenceScore: plan.avgOverall,
              jaccardSimilarity: plan.avgJaccard,
              fuzzyTextRatio: plan.avgFuzzy,
              discriminativeScore: plan.avgDiscriminative,
              algorithmVersion: ALGORITHM_VERSION,
              updatedAt: now,
            })
            .where(eq(duplicateGroup.id, plan.existingGroupId!))
            .run();
        }

        for (let i = 0; i < newGroupsToInsert.length; i += GROUP_WRITE_BATCH_SIZE) {
          tx.insert(duplicateGroup)
            .values(newGroupsToInsert.slice(i, i + GROUP_WRITE_BATCH_SIZE))
            .run();
        }

        for (let i = 0; i < newMembersToInsert.length; i += MEMBER_INSERT_BATCH_SIZE) {
          tx.insert(duplicateMember)
            .values(newMembersToInsert.slice(i, i + MEMBER_INSERT_BATCH_SIZE))
            .run();
        }
      });

      result.groupsRemoved += batch.staleIds.length;
      result.groupsUpdated += updatesInBatch.length;
      result.groupsCreated += newGroupsToInsert.length;

      completedGroupBatches++;
      const stage8Phase = completedGroupBatches / totalGroupBatches;
      await onProgress?.(
        0.85 + 0.1 * stage8Phase,
        `Writing group batches: ${completedGroupBatches}/${totalGroupBatches}`,
        stage8Phase,
      );
    }

    logger.info(
      {
        created: result.groupsCreated,
        updated: result.groupsUpdated,
        removed: result.groupsRemoved,
      },
      'Groups written',
    );
    await onProgress?.(
      0.95,
      `Groups: ${result.groupsCreated} created, ${result.groupsUpdated} updated, ${result.groupsRemoved} removed`,
    );

    // Stage 9: Update processing status and sync state
    await onProgress?.(0.95, 'Updating processing status...');

    const totalStatusUpdates = processedDocIds.length + skippedDocIds.length;
    let statusUpdated = 0;

    // Update processingStatus in batches
    for (let i = 0; i < processedDocIds.length; i += SQL_VARIABLE_LIMIT) {
      const batch = processedDocIds.slice(i, i + SQL_VARIABLE_LIMIT);
      db.update(document)
        .set({ processingStatus: 'completed' })
        .where(inArray(document.id, batch))
        .run();
      statusUpdated += batch.length;
      if (statusUpdated < totalStatusUpdates) {
        const phase = statusUpdated / totalStatusUpdates;
        await onProgress?.(
          0.95 + 0.04 * phase,
          `Updating processing status: ${statusUpdated}/${totalStatusUpdates}`,
          phase,
        );
      }
    }

    // Mark evaluated documents complete, including tag exclusions and insufficient content.
    for (let i = 0; i < skippedDocIds.length; i += SQL_VARIABLE_LIMIT) {
      const batch = skippedDocIds.slice(i, i + SQL_VARIABLE_LIMIT);
      db.update(document)
        .set({ processingStatus: 'completed' })
        .where(inArray(document.id, batch))
        .run();
      statusUpdated += batch.length;
      if (statusUpdated < totalStatusUpdates) {
        const phase = statusUpdated / totalStatusUpdates;
        await onProgress?.(
          0.95 + 0.04 * phase,
          `Updating processing status: ${statusUpdated}/${totalStatusUpdates}`,
          phase,
        );
      }
    }

    // Count total duplicate groups
    const groupCountResult = db.select({ value: count() }).from(duplicateGroup).get();
    const totalDuplicateGroups = groupCountResult?.value ?? 0;

    const now = new Date().toISOString();
    db.insert(syncState)
      .values({
        id: 'singleton',
        lastAnalysisAt: now,
        totalDuplicateGroups,
      })
      .onConflictDoUpdate({
        target: syncState.id,
        set: {
          lastAnalysisAt: now,
          totalDuplicateGroups,
        },
      })
      .run();

    // Persist config hash so stale-analysis detection works on next page load
    saveAnalysisConfigHash(db, currentHash);

    // Stage 10: Return result
    result.durationMs = Date.now() - startTime;
    await onProgress?.(1.0, `Analysis complete: ${result.groupsCreated} new groups found`);

    logger.info({ ...result }, 'Analysis complete');

    // Record OTEL metrics
    const outcome = result.durationMs > 0 ? 'success' : 'failure';
    analysisRunsTotal().add(1, { outcome });
    analysisDuration().record(result.durationMs / 1000);

    return result;
  });
}
