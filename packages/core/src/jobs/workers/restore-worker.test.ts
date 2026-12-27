import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createDatabaseWithHandle } from '../../db/client.js';
import { migrateDatabase } from '../../db/migrate.js';
import { PaperlessClient } from '../../paperless/client.js';
import { PaperlessApiError } from '../../paperless/errors.js';
import { acquireOperation } from '../../scheduler/coordinator.js';
import { type TaskFunction } from '../worker-entry.js';

const capture = vi.hoisted(() => ({ runWorkerTask: vi.fn() }));
vi.mock('../worker-entry.js', () => ({ runWorkerTask: capture.runWorkerTask }));
vi.mock('../../index.js', async () => ({
  PaperlessClient: (await import('../../paperless/client.js')).PaperlessClient,
  parseConfig: () => ({}),
  toPaperlessConfig: () => ({ url: 'https://example.test', token: 'synthetic-token' }),
}));

let task: TaskFunction;
let handle: ReturnType<typeof createDatabaseWithHandle>;

beforeAll(async () => {
  await import('./restore-worker.js');
  task = capture.runWorkerTask.mock.calls[0][0] as TaskFunction;
});

beforeEach(async () => {
  handle = createDatabaseWithHandle(':memory:');
  await migrateDatabase(handle.sqlite);
  acquireOperation(handle.sqlite, 'duplicate_delete', 'restore-job');
  handle.sqlite
    .prepare(
      "INSERT INTO reviewed_mutation_plan (id, token_hash, operation, expires_at, payload_json, completed_at) VALUES ('plan-1', 'tok-1', 'duplicate_delete', '2026-01-01T00:00:00.000Z', '{}', '2026-01-02T00:00:00.000Z')",
    )
    .run();
  handle.sqlite
    .prepare(
      "INSERT INTO reviewed_mutation_group_checkpoint (plan_id, group_id, ordinal, status) VALUES ('plan-1', 'g-1', 0, 'completed')",
    )
    .run();
  handle.sqlite
    .prepare(
      "INSERT INTO reviewed_mutation_document_checkpoint (plan_id, group_id, document_id, paperless_id, ordinal, status, outcome, updated_at) VALUES ('plan-1', 'g-1', 'doc-3', 3, 0, 'reconciled', 'deleted', '2026-01-02T00:00:00.000Z')",
    )
    .run();
  handle.sqlite
    .prepare(
      "INSERT INTO reviewed_mutation_document_checkpoint (plan_id, group_id, document_id, paperless_id, ordinal, status, outcome, updated_at) VALUES ('plan-1', 'g-1', 'doc-5', 5, 1, 'reconciled', 'deleted', '2026-01-02T00:00:00.000Z')",
    )
    .run();
  vi.spyOn(PaperlessClient.prototype, 'getTags').mockResolvedValue([]);
  vi.spyOn(PaperlessClient.prototype, 'getCorrespondents').mockResolvedValue([]);
  vi.spyOn(PaperlessClient.prototype, 'getDocumentTypes').mockResolvedValue([]);
  vi.spyOn(PaperlessClient.prototype, 'getDocument').mockImplementation(async (id) => ({
    id,
    title: `Synthetic ${id}`,
    content: 'Synthetic restored text',
    tags: [],
    correspondent: null,
    documentType: null,
    created: '2024-01-01',
    modified: '2024-01-01',
    added: '2024-01-01',
    originalFileName: null,
    archivedFileName: null,
    archiveSerialNumber: null,
    pageCount: null,
    mimeType: null,
    customFields: [],
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  handle.sqlite.close();
});

it('reports already-restored documents distinctly from purged ones in completion progress', async () => {
  vi.spyOn(PaperlessClient.prototype, 'getTrashDocumentIds').mockImplementation(async function* () {
    yield [];
  });
  vi.spyOn(PaperlessClient.prototype, 'getDocument').mockImplementation(async (id) => {
    if (id === 5) throw new PaperlessApiError('Purged', 404);
    return {
      id,
      title: `Synthetic ${id}`,
      content: 'Synthetic restored text',
      tags: [],
      correspondent: null,
      documentType: null,
      created: '2024-01-01',
      modified: '2024-01-01',
      added: '2024-01-01',
      originalFileName: null,
      archivedFileName: null,
      archiveSerialNumber: null,
      pageCount: null,
      mimeType: null,
      customFields: [],
    };
  });
  const onProgress = vi.fn();

  const result = await task(
    {
      db: handle.db,
      sqlite: handle.sqlite,
      jobId: 'restore-job',
      taskData: { planId: 'plan-1' },
    },
    onProgress,
  );

  expect(result).toEqual({ restored: 0, alreadyRestored: 1, notRestorable: 1 });
  expect(onProgress).toHaveBeenLastCalledWith(
    1,
    '1 already restored; 1 no longer in the recycle bin',
  );
});
