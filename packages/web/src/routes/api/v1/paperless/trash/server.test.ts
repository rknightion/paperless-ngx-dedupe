import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireOperation,
  type AppDatabase,
  createDatabaseWithHandle,
  migrateDatabase,
} from '@paperless-dedupe/core';
import type Database from 'better-sqlite3';

import { POST } from './+server';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makePostRequest(body: unknown): Request {
  return new Request('http://localhost/api/v1/paperless/trash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/v1/paperless/trash', () => {
  let db: AppDatabase;
  let sqlite: Database.Database;
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(async () => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    const handle = createDatabaseWithHandle(':memory:');
    db = handle.db;
    sqlite = handle.sqlite;
    await migrateDatabase(sqlite);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sqlite.close();
  });

  const baseConfig = {
    PAPERLESS_URL: 'https://paperless.test',
    PAPERLESS_TOKEN: 'synthetic-token',
    PAPERLESS_READ_ONLY: false,
  };

  it('refuses to empty the recycle bin with 409 and makes no upstream call when the duplicate mutation lease is held', async () => {
    acquireOperation(sqlite, 'duplicate_delete', 'active-restore-job');

    const response = await POST({
      request: makePostRequest({ action: 'empty', expectedCount: 2 }),
      locals: { db, config: baseConfig },
    } as never);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: 'CONFLICT',
        operation: 'update_trash',
        retryable: true,
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses with 409 and current count without emptying when live Paperless trash count differs from expectedCount', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ count: 4, results: [] }));

    const response = await POST({
      request: makePostRequest({ action: 'empty', expectedCount: 2 }),
      locals: { db, config: baseConfig },
    } as never);

    expect(response.status).toBe(409);
    const payload = await response.json();
    expect(payload).toMatchObject({
      error: {
        code: 'CONFLICT',
        operation: 'update_trash',
        retryable: true,
      },
    });
    expect(payload.error.validationIssues).toEqual([
      {
        path: ['expectedCount'],
        message: expect.stringContaining('4'),
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://paperless.test/api/trash/?page_size=1');
    expect(fetchMock.mock.calls[0]?.[1]?.method ?? 'GET').toBe('GET');
  });

  it('rejects empty requests missing expectedCount with 400 and makes no upstream call', async () => {
    const response = await POST({
      request: makePostRequest({ action: 'empty' }),
      locals: { db, config: baseConfig },
    } as never);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: 'VALIDATION_FAILED',
        operation: 'update_trash',
        retryable: false,
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('empties the recycle bin and releases the lease when live count matches expectedCount', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ count: 2, results: [] }))
      .mockResolvedValueOnce(jsonResponse({}));

    const response = await POST({
      request: makePostRequest({ action: 'empty', expectedCount: 2 }),
      locals: { db, config: baseConfig },
    } as never);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ data: { emptied: true } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://paperless.test/api/trash/?page_size=1');
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://paperless.test/api/trash/');
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ action: 'empty' }),
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM operation_lease').get()).toEqual({
      count: 0,
    });
  });
});
