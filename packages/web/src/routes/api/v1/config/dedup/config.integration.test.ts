import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appConfig,
  createDatabaseWithHandle,
  duplicateGroup,
  migrateDatabase,
  setDedupConfig,
} from '@paperless-dedupe/core';

import { GET as downloadDecisions } from '../../export/decisions.json/+server';
import { PUT as saveGenericConfig } from '../+server';
import { GET, PUT } from './+server';

let handle: ReturnType<typeof createDatabaseWithHandle>;

beforeEach(async () => {
  handle = createDatabaseWithHandle(':memory:');
  await migrateDatabase(handle.sqlite);
});

afterEach(() => handle.sqlite.close());

function configRequest(path: string, body: Record<string, unknown>) {
  return {
    request: new Request(`http://localhost/api/v1/config${path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    locals: { db: handle.db },
  } as never;
}

function saveDedupConfig(body: Record<string, unknown>) {
  return PUT(configRequest('/dedup', body));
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

describe('dedup settings merged validation', () => {
  it.each([
    { key: 'dedup.numPermutations', value: 16 },
    { settings: { 'ai.batchSize': 75, 'dedup.numPermutations': 16 } },
  ])('rejects an invalid band ratio without storing any settings (%j)', async (body) => {
    const before = handle.db.select().from(appConfig).orderBy(appConfig.key).all();
    const response = await saveGenericConfig(configRequest('', body));

    expect(response.status).toBe(400);
    expect((await response.json()).error.validationIssues).toContainEqual(
      expect.objectContaining({ path: ['numBands'] }),
    );
    expect(handle.db.select().from(appConfig).orderBy(appConfig.key).all()).toEqual(before);
  });

  it('accepts typed mixed settings and keeps a deliberate 256/32 band ratio', async () => {
    const response = await saveGenericConfig(
      configRequest('', {
        settings: {
          'dedup.numPermutations': '256',
          'dedup.numBands': 32,
          'dedup.excludedTagNames': ['synthetic tag'],
          'dedup.primaryStrategy': 'most_text',
          'dedup.autoAnalyze': false,
        },
      }),
    );
    expect(response.status).toBe(200);

    const read = await GET({ locals: { db: handle.db } } as never);
    expect((await read.json()).data).toMatchObject({
      numPermutations: 256,
      numBands: 32,
      excludedTagNames: ['synthetic tag'],
      primaryStrategy: 'most_text',
      autoAnalyze: false,
    });
  });

  it('clamps default bands for a stored small permutation count and lets callers repair it', async () => {
    handle.db
      .insert(appConfig)
      .values({
        key: 'dedup.numPermutations',
        value: '16',
        updatedAt: '2024-02-01T10:00:00.000Z',
      })
      .run();

    const read = await GET({ locals: { db: handle.db } } as never);
    expect((await read.json()).data).toMatchObject({ numPermutations: 16, numBands: 16 });

    const save = await saveDedupConfig({ numPermutations: 128, numBands: 16 });
    expect(save.status).toBe(200);
    const repaired = await GET({ locals: { db: handle.db } } as never);
    expect((await repaired.json()).data).toMatchObject({ numPermutations: 128, numBands: 16 });
  });

  it.each([
    { route: 'dedicated', storedBands: '32' },
    { route: 'dedicated', storedBands: undefined },
    { route: 'generic', storedBands: '32' },
    { route: 'generic', storedBands: undefined },
  ])(
    'retains effective bands on a $route permutation-only save (stored bands: $storedBands)',
    async ({ route, storedBands }) => {
      const updatedAt = '2024-02-01T10:00:00.000Z';
      handle.db
        .insert(appConfig)
        .values([
          { key: 'dedup.numPermutations', value: '16', updatedAt },
          { key: 'dedup.minWords', value: '50', updatedAt },
          ...(storedBands ? [{ key: 'dedup.numBands', value: storedBands, updatedAt }] : []),
        ])
        .run();
      const unrelatedRows = () =>
        handle.db
          .select()
          .from(appConfig)
          .orderBy(appConfig.key)
          .all()
          .filter(({ key }) => key !== 'dedup.numBands' && key !== 'dedup.numPermutations');
      const before = unrelatedRows();
      const initial = await GET({ locals: { db: handle.db } } as never);
      expect((await initial.json()).data).toMatchObject({ numPermutations: 16, numBands: 16 });

      const save =
        route === 'dedicated'
          ? await saveDedupConfig({ numPermutations: 128 })
          : await saveGenericConfig(
              configRequest('', { key: 'dedup.numPermutations', value: 128 }),
            );
      expect(save.status).toBe(200);
      const read = await GET({ locals: { db: handle.db } } as never);
      expect((await read.json()).data).toMatchObject({ numPermutations: 128, numBands: 16 });
      expect((await save.json()).data).toMatchObject(
        route === 'dedicated'
          ? { numPermutations: 128, numBands: 16 }
          : { 'dedup.numPermutations': '128', 'dedup.numBands': '16' },
      );
      expect(unrelatedRows()).toEqual(before);
    },
  );

  it('rescales legacy three-weight requests and persists the migrated values', async () => {
    const response = await saveDedupConfig({
      confidenceWeightJaccard: 50,
      confidenceWeightFuzzy: 35,
      confidenceWeightDiscriminative: 15,
    });
    expect(response.status).toBe(200);
    const expected = {
      confidenceWeightJaccard: 59,
      confidenceWeightFuzzy: 41,
      discriminativePenaltyStrength: 70,
    };
    expect((await response.json()).data).toMatchObject(expected);

    const read = await GET({ locals: { db: handle.db } } as never);
    expect((await read.json()).data).toMatchObject(expected);
  });

  it('keeps the migrated weights when the generic endpoint updates a legacy penalty', async () => {
    const updatedAt = '2024-02-01T10:00:00.000Z';
    handle.db
      .insert(appConfig)
      .values([
        { key: 'dedup.confidenceWeightJaccard', value: '50', updatedAt },
        { key: 'dedup.confidenceWeightFuzzy', value: '35', updatedAt },
        { key: 'dedup.confidenceWeightDiscriminative', value: '15', updatedAt },
      ])
      .run();

    const response = await saveGenericConfig(
      configRequest('', { key: 'dedup.discriminativePenaltyStrength', value: 55 }),
    );
    expect(response.status).toBe(200);
    const read = await GET({ locals: { db: handle.db } } as never);
    expect((await read.json()).data).toMatchObject({
      confidenceWeightJaccard: 59,
      confidenceWeightFuzzy: 41,
      discriminativePenaltyStrength: 55,
    });
  });
});
