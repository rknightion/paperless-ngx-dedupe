import { type SQL, and, sql } from 'drizzle-orm';
import { document } from '../schema/sqlite/documents.js';
import { type AiConfig } from './types.js';

export class AiDocumentOutOfScopeError extends Error {
  constructor() {
    super('Document is outside the saved AI processing tag scope');
    this.name = 'AiDocumentOutOfScopeError';
  }
}

/** Match complete Paperless tag names against the last synced document metadata. */
export function aiTagScopeCondition(config: AiConfig): SQL | undefined {
  const { includedTagNames, excludedTagNames } = config;
  if (includedTagNames.length === 0 && excludedTagNames.length === 0) return undefined;

  const tags = sql`CASE
    WHEN ${document.tagsJson} IS NULL THEN '[]'
    WHEN json_valid(${document.tagsJson}) THEN ${document.tagsJson}
    ELSE NULL
  END`;
  const matchesAny = (names: string[]) => sql`EXISTS (
    SELECT 1 FROM json_each(${tags}) AS document_tag
    WHERE document_tag.type = 'text'
      AND document_tag.value IN (SELECT value FROM json_each(${JSON.stringify(names)}))
  )`;

  return and(
    sql`json_type(${tags}) = 'array'`,
    includedTagNames.length ? matchesAny(includedTagNames) : undefined,
    excludedTagNames.length ? sql`NOT ${matchesAny(excludedTagNames)}` : undefined,
  );
}
