import { render } from 'svelte/server';
import { expect, it, vi } from 'vitest';
import {
  createDatabaseWithHandle,
  document,
  documentContent,
  migrateDatabase,
  runAnalysis,
  setDedupConfig,
} from '@paperless-dedupe/core';
import JobStatusCard from './JobStatusCard.svelte';

// Server rendering has no pointer to open the tooltip.
vi.mock('./tooltip-state.svelte', () => ({ createTooltipState: () => ({ visible: true }) }));

function skipTooltip(result: unknown) {
  const { body } = render(JobStatusCard, {
    props: { type: 'analysis', status: 'completed', resultJson: JSON.stringify(result) },
  });
  const tooltip = body.match(/<div [^>]*role="tooltip"[^>]*>(.*?)<\/div>/s);
  return tooltip?.[1].replace(/<[^>]+>/g, '').trim() ?? '';
}

it('shows the minimum in effect when analysis skipped a document, not the current setting', async () => {
  const { db, sqlite } = createDatabaseWithHandle(':memory:');
  try {
    await migrateDatabase(sqlite);
    setDedupConfig(db, { minWords: 37 });
    db.insert(document)
      .values({ id: 'short', paperlessId: 1, title: 'Short', syncedAt: '2026-01-01' })
      .run();
    // A legacy row without a content hash cannot be matched by exact text either.
    db.insert(documentContent)
      .values({ documentId: 'short', normalizedText: 'word '.repeat(25).trim(), wordCount: 25 })
      .run();
    const result = await runAnalysis(db);
    setDedupConfig(db, { minWords: 12 });
    expect(result.skipReasons?.tooShort).toBe(1);
    expect(skipTooltip(result).match(/\d+/g)).toEqual(['37', '1']);
  } finally {
    sqlite.close();
  }
});

it('does not invent a minimum for historical job results', () => {
  const tooltip = skipTooltip({ documentsSkipped: 3, skipReasons: { tooShort: 3 } });
  expect(tooltip.match(/\d+/g)).toEqual(['3']);
});
