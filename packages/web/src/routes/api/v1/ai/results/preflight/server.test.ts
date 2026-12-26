import { beforeEach, expect, it, vi } from 'vitest';
import * as Core from '@paperless-dedupe/core';

const mocks = vi.hoisted(() => ({ createAiApplyPlan: vi.fn() }));

vi.mock('@paperless-dedupe/core', async (importOriginal) => ({
  ...(await importOriginal<typeof Core>()),
  createAiApplyPlan: mocks.createAiApplyPlan,
  getAiConfig: () => ({ processedTagName: 'ai-processed' }),
  PaperlessClient: class PaperlessClient {},
  toPaperlessConfig: () => ({}),
}));

import { POST } from './+server';

const selection = {
  title: true,
  correspondent: false,
  documentType: false,
  tags: false,
  processedTag: false,
  customFieldIds: [],
};

function preflight(scope: unknown, bulkEnabled: boolean) {
  return POST({
    request: new Request('http://localhost/api/v1/ai/results/preflight', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope, selection }),
    }),
    locals: { db: {}, config: { AI_ENABLED: true, AI_BULK_ALL_ENABLED: bulkEnabled } },
  } as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createAiApplyPlan.mockResolvedValue({ token: 'synthetic-plan-token' });
});

it.each([
  { type: 'all_pending' },
  { type: 'current_filter', filters: {} },
  { type: 'current_filter', filters: { search: 'invoice' } },
])('creates no plan for bulk scope %j unless bulk actions are enabled', async (scope) => {
  const refused = await preflight(scope, false);
  expect(refused.status).toBe(401);
  expect(mocks.createAiApplyPlan).not.toHaveBeenCalled();
  expect((await preflight(scope, true)).status).toBe(200);
  expect(mocks.createAiApplyPlan).toHaveBeenCalledTimes(1);
});

it('plans an explicit selection whether or not bulk actions are enabled', async () => {
  const scope = { type: 'selected_result_ids', resultIds: ['result-1'] };
  expect((await preflight(scope, false)).status).toBe(200);
  expect((await preflight(scope, true)).status).toBe(200);
});

it.each([
  { type: 'unknown' },
  { type: 'selected_result_ids' },
  { type: 'selected_result_ids', resultIds: [] },
  { type: 'current_filter', filters: [] },
])('rejects malformed scope %j', async (scope) => {
  expect((await preflight(scope, true)).status).toBe(400);
  expect(mocks.createAiApplyPlan).not.toHaveBeenCalled();
});

it('returns 409 conflict when results are not reviewable or no longer exist', async () => {
  mocks.createAiApplyPlan.mockRejectedValueOnce(
    new Error('AI result is not pending review: result-1'),
  );
  const response = await preflight({ type: 'selected_result_ids', resultIds: ['result-1'] }, true);
  expect(response.status).toBe(409);
  const body = await response.json();
  expect(body.error.code).toBe('CONFLICT');
});

it('forwards overrides to createAiApplyPlan and rejects invalid override payloads with 400', async () => {
  const response = await POST({
    request: new Request('http://localhost/api/v1/ai/results/preflight', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scope: { type: 'selected_result_ids', resultIds: ['result-1'] },
        selection,
        overrides: { 'result-1': { title: 'Edited Title' } },
      }),
    }),
    locals: { db: {}, config: { AI_ENABLED: true, AI_BULK_ALL_ENABLED: false } },
  } as never);
  expect(response.status).toBe(200);
  expect(mocks.createAiApplyPlan).toHaveBeenCalledWith(
    {},
    expect.any(Object),
    { type: 'selected_result_ids', resultIds: ['result-1'] },
    expect.objectContaining({ title: true }),
    expect.objectContaining({ overrides: { 'result-1': { title: 'Edited Title' } } }),
  );

  // Structural schema rejection
  mocks.createAiApplyPlan.mockClear();
  const malformed = await POST({
    request: new Request('http://localhost/api/v1/ai/results/preflight', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scope: { type: 'selected_result_ids', resultIds: ['result-1'] },
        selection,
        overrides: { 'result-1': { unknownField: 'bad' } },
      }),
    }),
    locals: { db: {}, config: { AI_ENABLED: true, AI_BULK_ALL_ENABLED: false } },
  } as never);
  expect(malformed.status).toBe(400);
  expect((await malformed.json()).error.code).toBe('VALIDATION_FAILED');
  expect(mocks.createAiApplyPlan).not.toHaveBeenCalled();

  // Core semantic validation rejection
  mocks.createAiApplyPlan.mockRejectedValueOnce(
    new Core.AiOverrideValidationError([
      {
        path: ['overrides', 'result-1', 'created'],
        message: 'Document date must be a valid YYYY-MM-DD date',
      },
    ]),
  );
  const semanticInvalid = await POST({
    request: new Request('http://localhost/api/v1/ai/results/preflight', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scope: { type: 'selected_result_ids', resultIds: ['result-1'] },
        selection,
        overrides: { 'result-1': { created: '2026-02-30' } },
      }),
    }),
    locals: { db: {}, config: { AI_ENABLED: true, AI_BULK_ALL_ENABLED: false } },
  } as never);
  expect(semanticInvalid.status).toBe(400);
  const body = await semanticInvalid.json();
  expect(body.error.code).toBe('VALIDATION_FAILED');
  expect(body.error.validationIssues).toEqual([
    {
      path: ['overrides', 'result-1', 'created'],
      message: 'Document date must be a valid YYYY-MM-DD date',
    },
  ]);
});
