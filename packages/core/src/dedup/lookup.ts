import { z } from 'zod';
import { type AppDatabase } from '../db/client.js';
import { parseTagsJson } from '../queries/helpers.js';
import { normalizeText } from '../sync/normalize.js';
import { checkAnalysisStaleness } from './analysis-hash.js';
import { readDedupConfigState } from './config.js';
import { ALGORITHM_VERSION } from './types.js';
import { MinHash } from './minhash.js';
import { textToShingles } from './shingles.js';

const options = {
  limit: z.number().int().min(1).max(50).default(10),
  minSimilarity: z.number().min(0).max(1).optional(),
};
export const similarDocumentInputSchema = z.union([
  z.object({ paperlessId: z.number().int().positive(), ...options }).strict(),
  z.object({ text: z.string().max(500_000), ...options }).strict(),
]);

export class SimilarDocumentValidationError extends Error {}
export class SimilarDocumentNotFoundError extends Error {}

interface SignatureRow {
  documentId: string;
  paperlessId: number;
  title: string;
  tagsJson: string | null;
  signature: Buffer;
  numPermutations: number;
}

export interface SimilarDocumentMatch {
  documentId: string;
  paperlessId: number;
  title: string;
  jaccard: number;
}

/** Read matching signatures one row at a time and retain only the requested best matches. */
export function findSimilarDocuments(
  db: AppDatabase,
  input: z.input<typeof similarDocumentInputSchema>,
): { data: SimilarDocumentMatch[]; compared: number } {
  const parsed = similarDocumentInputSchema.parse(input);
  // Keep the settings, completed analysis and streamed rows in one SQLite snapshot.
  return db.$client.transaction(() => lookupSnapshot(db, parsed))();
}

function lookupSnapshot(db: AppDatabase, parsed: z.output<typeof similarDocumentInputSchema>) {
  const { config } = readDedupConfigState(db, { readOnly: true });
  let algorithmVersion: string = ALGORITHM_VERSION;
  const minimum = parsed.minSimilarity ?? config.similarityThreshold;
  let source: Uint32Array;
  let sourcePaperlessId: number | null = null;
  if ('paperlessId' in parsed) {
    sourcePaperlessId = parsed.paperlessId;
    const row = db.$client
      .prepare(
        `
      SELECT s.minhash_signature AS signature, s.num_permutations AS numPermutations, s.algorithm_version AS algorithmVersion
      FROM document d JOIN document_signature s ON s.document_id = d.id
      WHERE d.paperless_id = ? AND s.minhash_signature IS NOT NULL
        AND length(s.minhash_signature) = s.num_permutations * 4 AND s.num_permutations > 0
    `,
      )
      .get(sourcePaperlessId) as
      | (Pick<SignatureRow, 'signature' | 'numPermutations'> & { algorithmVersion: string })
      | undefined;
    if (!row) {
      const document = db.$client
        .prepare('SELECT processing_status AS status FROM document WHERE paperless_id = ?')
        .get(sourcePaperlessId) as { status: string | null } | undefined;
      if (!document) throw new SimilarDocumentNotFoundError('Document not found');
      throw new SimilarDocumentNotFoundError(
        document.status === 'completed'
          ? 'This document has been processed but has no usable MinHash signature'
          : 'Analysis has not processed this document yet',
      );
    }
    algorithmVersion = row.algorithmVersion;
    source = MinHash.deserialize(row.signature, row.numPermutations).signature;
  } else {
    const normalized = normalizeText(parsed.text);
    const shingles = textToShingles(normalized.normalizedText, config.ngramSize, config.minWords);
    if (!shingles)
      throw new SimilarDocumentValidationError(
        'Text is too short for the configured minimum word count and n-gram size',
      );
    const signature = new MinHash(config.numPermutations);
    signature.update(shingles);
    source = signature.signature;
  }

  const { lastHash, currentHash } = checkAnalysisStaleness(db, config);
  if (lastHash !== currentHash) return { data: [], compared: 0 };

  const excludedTags = new Set(config.excludedTagNames.map((name) => name.toLowerCase()));
  const rows = db.$client
    .prepare(
      `
    SELECT d.id AS documentId, d.paperless_id AS paperlessId, d.title, d.tags_json AS tagsJson,
      s.minhash_signature AS signature, s.num_permutations AS numPermutations
    FROM document_signature s JOIN document d ON d.id = s.document_id
    WHERE s.algorithm_version = @algorithmVersion AND s.num_permutations = @numPermutations AND s.minhash_signature IS NOT NULL
      AND length(s.minhash_signature) = s.num_permutations * 4
      AND (@sourcePaperlessId IS NULL OR (
        d.paperless_id <> @sourcePaperlessId AND NOT EXISTS (
          SELECT 1 FROM duplicate_pair_decision p
          WHERE p.paperless_id_low = min(@sourcePaperlessId, d.paperless_id)
            AND p.paperless_id_high = max(@sourcePaperlessId, d.paperless_id)
            AND p.decision = 'not_duplicate'
        )
      ))
  `,
    )
    .iterate({ algorithmVersion, numPermutations: source.length, sourcePaperlessId });
  const data: SimilarDocumentMatch[] = [];
  let compared = 0;
  for (const value of rows) {
    const row = value as SignatureRow;
    if (
      excludedTags.size > 0 &&
      parseTagsJson(row.tagsJson).some((tag) => excludedTags.has(tag.toLowerCase()))
    )
      continue;
    const candidate = MinHash.deserialize(row.signature, row.numPermutations).signature;
    const jaccard = MinHash.jaccardFromArrays(source, candidate);
    compared++;
    if (jaccard < minimum) continue;
    data.push({
      documentId: row.documentId,
      paperlessId: row.paperlessId,
      title: row.title,
      jaccard,
    });
    data.sort((a, b) => b.jaccard - a.jaccard || a.paperlessId - b.paperlessId);
    if (data.length > parsed.limit) data.pop();
  }
  return { data, compared };
}
