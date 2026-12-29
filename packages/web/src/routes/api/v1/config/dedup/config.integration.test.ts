import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabaseWithHandle,
  duplicateGroup,
  migrateDatabase,
  setDedupConfig,
} from '@paperless-dedupe/core';

import { GET as downloadDecisions } from '../../export/decisions.json/+server';
import { PUT } from './+server';

let handle: ReturnType<typeof createDatabaseWithHandle>;

beforeEach(async () => {
  handle = createDatabaseWithHandle(':memory:');
  await migrateDatabase(handle.sqlite);
});

afterEach(() => handle.sqlite.close());

async function saveDedupConfig(body: Record<string, unknown>) {
  const request = new Request('http://localhost/api/v1/config/dedup', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return PUT({ request, locals: { db: handle.db } } as never);
}

describe('dedup settings score recalculation', () => {
  const decidedAt = '2024-02-01T10:00:00.000Z';
  const weights = {
    confidenceWeightJaccard: 65,
    confidenceWeightFuzzy: 35,
    discriminativePenaltyStrength: 25,
  };
  const common = {
    confidenceScore: 0.825,
    jaccardSimilarity: 1,
    fuzzyTextRatio: 0.5,
    algorithmVersion: '1.0.0',
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: decidedAt,
  };

  beforeEach(() => {
    setDedupConfig(handle.db, { ...weights, similarityThreshold: 0.75 });
    handle.db
      .insert(duplicateGroup)
      .values([
        { ...common, id: 'pending-changed' },
        { ...common, id: 'pending-unchanged', jaccardSimilarity: 0.5, confidenceScore: 0.5 },
        { ...common, id: 'ignored', status: 'ignored' },
        { ...common, id: 'false-positive', status: 'false_positive' },
        { ...common, id: 'deleted', status: 'deleted' },
      ])
      .run();
  });

  function groups() {
    return handle.db.select().from(duplicateGroup).orderBy(duplicateGroup.id).all();
  }

  it('keeps every group timestamp when saving unchanged weights', async () => {
    const before = groups();
    const response = await saveDedupConfig({ ...weights, similarityThreshold: 0.75 });

    expect(response.status).toBe(200);
    expect(groups()).toEqual(before);
    expect((await response.json()).meta?.recalculatedGroups).toBeUndefined();
  });

  it('preserves exported decision times when changing weights and keeps subthreshold pending groups', async () => {
    const before = groups();
    const response = await saveDedupConfig({
      confidenceWeightJaccard: 20,
      confidenceWeightFuzzy: 80,
    });
    expect(response.status).toBe(200);

    const backup = await downloadDecisions({ locals: { db: handle.db } } as never);
    expect((await backup.json()).groups).toEqual([
      expect.objectContaining({ status: 'false_positive', decidedAt }),
      expect.objectContaining({ status: 'ignored', decidedAt }),
    ]);

    const after = groups();
    expect(after.filter((row) => row.id !== 'pending-changed')).toEqual(
      before.filter((row) => row.id !== 'pending-changed'),
    );
    const rescored = after.find((row) => row.id === 'pending-changed');
    expect(rescored).toMatchObject({ status: 'pending', confidenceScore: 0.6 });
    expect(rescored?.updatedAt).not.toBe(decidedAt);
    expect((await response.json()).meta.recalculatedGroups).toBe(1);
  });
});
