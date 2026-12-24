import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { createDatabaseWithHandle } from '../client.js';
import { migrateDatabase } from '../migrate.js';
import { V015_RELEASE_FIXTURE_GZIP_BASE64 } from './fixtures/v0.15.0-release.js';
import { documentLibraryAddedDateKeySql } from '../../queries/documents.js';

const v015Fixture = gunzipSync(Buffer.from(V015_RELEASE_FIXTURE_GZIP_BASE64, 'base64')).toString(
  'utf8',
);

const automationTables = [
  'automation_schedule',
  'dispatch_intent',
  'operation_lease',
  'sync_change_generation',
  'ai_budget_reservation',
  'ai_result_revision',
  'reviewed_mutation_plan',
  'reviewed_mutation_group_checkpoint',
  'reviewed_mutation_document_checkpoint',
] as const;

function tableSignature(
  sqlite: ReturnType<typeof createDatabaseWithHandle>['sqlite'],
  table: string,
) {
  return {
    columns: sqlite.prepare(`PRAGMA table_info('${table}')`).all(),
    tableSql: (
      sqlite
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
        .get(table) as { sql: string }
    ).sql
      .replace(/\s+/g, ' ')
      .replaceAll('`', '')
      .replaceAll('"', '')
      .trim(),
    indexes: (
      sqlite.prepare(`PRAGMA index_list('${table}')`).all() as {
        name: string;
        unique: number;
        origin: string;
        partial: number;
      }[]
    )
      .map((index) => ({
        ...index,
        columns: sqlite.prepare(`PRAGMA index_xinfo('${index.name}')`).all(),
      }))
      .sort((left, right) => left.name.localeCompare(right.name)),
    foreignKeys: sqlite.prepare(`PRAGMA foreign_key_list('${table}')`).all(),
  };
}

async function assertAutomationSchema(
  sqlite: ReturnType<typeof createDatabaseWithHandle>['sqlite'],
): Promise<void> {
  await migrateDatabase(sqlite);
  await migrateDatabase(sqlite);

  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  expect(tables.map(({ name }) => name)).toEqual(expect.arrayContaining([...automationTables]));

  const documentColumns = sqlite.prepare('PRAGMA table_info(document)').all() as { name: string }[];
  expect(documentColumns.map(({ name }) => name)).toEqual(
    expect.arrayContaining([
      'inserted_by_sync_job_id',
      'inserted_by_sync_generation_id',
      'last_changed_by_sync_job_id',
      'last_changed_by_sync_generation_id',
    ]),
  );

  const scheduleIndexes = sqlite.prepare('PRAGMA index_list(automation_schedule)').all() as {
    name: string;
    unique: number;
  }[];
  expect(scheduleIndexes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'automation_schedule_task_unique', unique: 1 }),
    ]),
  );

  const dispatchIntentColumns = sqlite.prepare('PRAGMA table_info(dispatch_intent)').all() as {
    name: string;
  }[];
  expect(dispatchIntentColumns.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['task_data_json']),
  );

  const jobColumns = sqlite.prepare('PRAGMA table_info(job)').all() as { name: string }[];
  expect(jobColumns.map(({ name }) => name)).toEqual(expect.arrayContaining(['execution_token']));

  const revisionForeignKeys = sqlite
    .prepare('PRAGMA foreign_key_list(ai_result_revision)')
    .all() as {
    table: string;
  }[];
  expect(revisionForeignKeys).toEqual([expect.objectContaining({ table: 'ai_processing_result' })]);

  const planColumns = sqlite.prepare('PRAGMA table_info(reviewed_mutation_plan)').all() as {
    name: string;
  }[];
  expect(planColumns.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['claimed_by_job_id', 'claimed_at', 'completed_at']),
  );
  const checkpointForeignKeys = sqlite
    .prepare('PRAGMA foreign_key_list(reviewed_mutation_document_checkpoint)')
    .all() as { table: string }[];
  expect(checkpointForeignKeys).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ table: 'reviewed_mutation_group_checkpoint' }),
    ]),
  );

  const duplicateIndexes = sqlite.prepare('PRAGMA index_list(duplicate_group)').all() as {
    name: string;
  }[];
  expect(duplicateIndexes.map(({ name }) => name)).toContain('idx_dg_inbox_order');

  const insertIntent = sqlite.prepare(`
    INSERT INTO dispatch_intent (
      id, task, operation, trigger_kind, schedule_id, due_at, parent_job_id,
      root_schedule_id, root_due_at, status, attempt_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `);
  const now = '2026-07-23T00:00:00.000Z';

  expect(() =>
    insertIntent.run(
      'scheduled-without-due',
      'sync',
      'sync',
      'schedule',
      'schedule-1',
      null,
      null,
      null,
      null,
      'pending',
      now,
      now,
    ),
  ).toThrow(/CHECK constraint failed/);
  expect(() =>
    insertIntent.run(
      'manual-with-lineage',
      'sync',
      'sync',
      'manual',
      'schedule-1',
      null,
      null,
      null,
      null,
      'pending',
      now,
      now,
    ),
  ).toThrow(/CHECK constraint failed/);
  expect(() =>
    insertIntent.run(
      'unknown-enum',
      'unknown',
      'unknown',
      'schedule',
      'schedule-1',
      now,
      null,
      null,
      null,
      'unknown',
      now,
      now,
    ),
  ).toThrow(/CHECK constraint failed/);

  insertIntent.run(
    'scheduled-once',
    'sync',
    'sync',
    'schedule',
    'schedule-1',
    now,
    null,
    null,
    null,
    'pending',
    now,
    now,
  );
  expect(() =>
    insertIntent.run(
      'scheduled-duplicate',
      'sync',
      'sync',
      'schedule',
      'schedule-1',
      now,
      null,
      null,
      null,
      'pending',
      now,
      now,
    ),
  ).toThrow(/UNIQUE constraint failed/);
}

describe('database migration fixtures', () => {
  it('disables legacy custom-field extraction with an empty policy on current-hash databases', async () => {
    const { sqlite } = createDatabaseWithHandle(':memory:');
    await migrateDatabase(sqlite);
    sqlite
      .prepare(
        `INSERT INTO app_config (key, value, updated_at) VALUES (?, 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = 'true'`,
      )
      .run('ai.extractCustomFields', '2026-07-24T00:00:00.000Z');

    await migrateDatabase(sqlite);
    await migrateDatabase(sqlite);

    expect(
      sqlite.prepare("SELECT value FROM app_config WHERE key = 'ai.extractCustomFields'").get(),
    ).toEqual({ value: 'false' });
  });

  it('repairs a malformed current-hash custom-field policy table and preserves valid rows', async () => {
    const current = createDatabaseWithHandle(':memory:');
    const fresh = createDatabaseWithHandle(':memory:');
    await migrateDatabase(current.sqlite);
    await migrateDatabase(fresh.sqlite);
    current.sqlite.exec(`
      DROP TABLE ai_custom_field_policy;
      CREATE TABLE ai_custom_field_policy (
        field_id INTEGER,
        field_name TEXT,
        data_type TEXT,
        guidance TEXT,
        updated_at TEXT
      );
      INSERT INTO ai_custom_field_policy
        (field_id, field_name, data_type, guidance, updated_at)
      VALUES (7, 'Reference', 'string', NULL, '2026-07-24T00:00:00.000Z');
      INSERT INTO app_config (key, value, updated_at)
      VALUES ('ai.extractCustomFields', 'true', '2026-07-24T00:00:00.000Z')
      ON CONFLICT(key) DO UPDATE SET value = 'true';
    `);

    await migrateDatabase(current.sqlite);
    const repairedSignature = tableSignature(current.sqlite, 'ai_custom_field_policy');
    expect(repairedSignature).toEqual(tableSignature(fresh.sqlite, 'ai_custom_field_policy'));
    expect(current.sqlite.prepare('SELECT * FROM ai_custom_field_policy').all()).toEqual([
      {
        field_id: 7,
        field_name: 'Reference',
        data_type: 'string',
        guidance: null,
        updated_at: '2026-07-24T00:00:00.000Z',
      },
    ]);
    expect(
      current.sqlite
        .prepare("SELECT value FROM app_config WHERE key = 'ai.extractCustomFields'")
        .get(),
    ).toEqual({ value: 'true' });

    await migrateDatabase(current.sqlite);
    expect(tableSignature(current.sqlite, 'ai_custom_field_policy')).toEqual(repairedSignature);
  });

  it('creates and repairs the exact document-library keyset index idempotently', async () => {
    const handle = createDatabaseWithHandle(':memory:');
    await migrateDatabase(handle.sqlite);

    const indexName = 'document_library_added_date_paperless_idx';
    const indexSql = () =>
      (
        handle.sqlite
          .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`)
          .get(indexName) as { sql: string } | undefined
      )?.sql;
    const expectedExpression = documentLibraryAddedDateKeySql.replaceAll('d.', '');

    expect(indexSql()?.replace(/\s+/g, ' ')).toContain(
      `${expectedExpression.replace(/\s+/g, ' ')} DESC, paperless_id DESC`,
    );

    // Simulate a current-version/current-hash database created immediately
    // before this compatibility index shipped.
    handle.sqlite.exec(`DROP INDEX ${indexName}`);
    expect(indexSql()).toBeUndefined();
    await migrateDatabase(handle.sqlite);
    const repairedSql = indexSql();
    expect(repairedSql).toBeTruthy();
    await migrateDatabase(handle.sqlite);
    expect(indexSql()).toBe(repairedSql);

    const plan = handle.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT d.id
         FROM document d
         ORDER BY ${documentLibraryAddedDateKeySql} DESC, d.paperless_id DESC
         LIMIT 101`,
      )
      .all() as { detail: string }[];
    expect(plan.some(({ detail }) => detail.includes(`USING INDEX ${indexName}`))).toBe(true);
    expect(plan.some(({ detail }) => detail.includes('USE TEMP B-TREE'))).toBe(false);
  });

  it('migrates the content-free released v0.15.0 fixture twice without DDL/config drift', async () => {
    const { sqlite } = createDatabaseWithHandle(':memory:');
    sqlite.exec(v015Fixture);
    const releasedTables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    expect(releasedTables.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'ai_processing_result',
        'app_config',
        'document',
        'document_chunk',
        'document_content',
        'document_signature',
        'duplicate_group',
        'duplicate_member',
        'job',
        'rag_conversation',
        'rag_message',
        'sync_state',
      ]),
    );
    const releasedIndexes = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as { name: string }[];
    expect(releasedIndexes.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'ai_processing_result_document_id_unique',
        'document_content_document_id_unique',
        'document_paperless_id_unique',
        'document_signature_document_id_unique',
        'duplicate_member_group_document_unique',
        'idx_chunk_content_hash',
        'idx_chunk_document_id',
        'idx_dg_confidence',
        'idx_dg_created',
        'idx_dg_status',
        'idx_dm_document_id',
        'idx_msg_conversation_id',
      ]),
    );
    expect(
      sqlite.prepare("SELECT value FROM app_config WHERE key = 'schema_ddl_snapshot'").get(),
    ).toBeDefined();
    sqlite
      .prepare(
        "INSERT INTO app_config (key, value, updated_at) VALUES ('fixture.marker', 'keep', ?)",
      )
      .run('2026-07-23T00:00:00.000Z');

    await assertAutomationSchema(sqlite);
    const migratedTables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    expect(migratedTables.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['document_chunk', 'rag_conversation', 'rag_message']),
    );
    expect(
      sqlite.prepare("SELECT value FROM app_config WHERE key = 'fixture.marker'").get(),
    ).toEqual({
      value: 'keep',
    });
  });

  it('repairs malformed current-hash reviewed tables and same-named indexes to the fresh schema', async () => {
    const current = createDatabaseWithHandle(':memory:');
    const fresh = createDatabaseWithHandle(':memory:');
    await migrateDatabase(current.sqlite);
    await migrateDatabase(fresh.sqlite);
    // Keep the stored snapshot/hash untouched while corrupting every reviewed
    // signature surface that generated DDL would otherwise skip.
    current.sqlite.pragma('foreign_keys = OFF');
    current.sqlite.exec(`
      ALTER TABLE dispatch_intent DROP COLUMN task_data_json;
      DROP TABLE reviewed_mutation_document_checkpoint;
      DROP TABLE reviewed_mutation_group_checkpoint;
      DROP TABLE reviewed_mutation_plan;
      CREATE TABLE reviewed_mutation_plan (
        id TEXT NOT NULL,
        token_hash BLOB NOT NULL,
        operation TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        consumed_at TEXT,
        claimed_by_job_id TEXT,
        claimed_at TEXT,
        completed_at TEXT,
        PRIMARY KEY(token_hash, id),
        CONSTRAINT "reviewed_mutation_plan_operation_check"
          CHECK(operation IN ('duplicate_delete', 'bogus'))
      );

      CREATE TABLE reviewed_mutation_group_checkpoint (
        plan_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        ordinal TEXT NOT NULL,
        status TEXT DEFAULT 'in_progress' NOT NULL,
        conflict_reason TEXT,
        started_at TEXT,
        completed_at TEXT,
        PRIMARY KEY(group_id, plan_id),
        FOREIGN KEY (plan_id) REFERENCES reviewed_mutation_plan(id)
          ON UPDATE CASCADE ON DELETE NO ACTION,
        CONSTRAINT "reviewed_mutation_group_checkpoint_ordinal_check" CHECK(ordinal >= -1),
        CONSTRAINT "reviewed_mutation_group_checkpoint_status_check"
          CHECK(status IN ('pending', 'completed')),
        CONSTRAINT "reviewed_mutation_group_checkpoint_conflict_check"
          CHECK(conflict_reason IS NULL OR conflict_reason = 'missing')
      );

      CREATE TABLE reviewed_mutation_document_checkpoint (
        plan_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        paperless_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        status TEXT DEFAULT 'delete_started' NOT NULL,
        outcome TEXT,
        attempt_count INTEGER DEFAULT 1 NOT NULL,
        retryable INTEGER,
        started_at TEXT,
        remote_deleted_at TEXT,
        reconciled_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(group_id, plan_id, document_id),
        CONSTRAINT "reviewed_mutation_document_checkpoint_paperless_id_check"
          CHECK(CAST(paperless_id AS INTEGER) >= 0),
        CONSTRAINT "reviewed_mutation_document_checkpoint_ordinal_check"
          CHECK(ordinal >= 0 AND ordinal < 1000),
        CONSTRAINT "reviewed_mutation_document_checkpoint_attempt_count_check"
          CHECK(attempt_count >= 0 AND attempt_count < 100),
        CONSTRAINT "reviewed_mutation_document_checkpoint_status_check"
          CHECK(status IN ('pending', 'reconciled')),
        CONSTRAINT "reviewed_mutation_document_checkpoint_outcome_check"
          CHECK(outcome IS NULL OR outcome = 'deleted'),
        CONSTRAINT "reviewed_mutation_document_checkpoint_retryable_check"
          CHECK(retryable IS NULL OR retryable IN (0, 1, 2))
      );

      CREATE INDEX reviewed_mutation_plan_token_hash_unique
        ON reviewed_mutation_plan(operation);
      CREATE INDEX reviewed_mutation_plan_expiry_idx
        ON reviewed_mutation_plan(expires_at DESC);
      CREATE INDEX reviewed_mutation_plan_claim_idx
        ON reviewed_mutation_plan(completed_at, claimed_by_job_id)
        WHERE completed_at IS NULL;
      CREATE UNIQUE INDEX reviewed_mutation_group_checkpoint_ordinal_unique
        ON reviewed_mutation_group_checkpoint(ordinal DESC, plan_id);
      CREATE INDEX reviewed_mutation_group_checkpoint_status_idx
        ON reviewed_mutation_group_checkpoint(status, plan_id);
      CREATE INDEX reviewed_mutation_document_checkpoint_ordinal_unique
        ON reviewed_mutation_document_checkpoint(ordinal, group_id, plan_id);
      CREATE INDEX reviewed_mutation_document_checkpoint_status_idx
        ON reviewed_mutation_document_checkpoint(status)
        WHERE status = 'pending';

      INSERT INTO reviewed_mutation_plan (
        id, token_hash, operation, expires_at, payload_json
      ) VALUES (
        'preserved-plan', 'preserved-token', 'duplicate_delete',
        '2026-07-24T12:00:00.000Z', '{"groups":[]}'
      );
      INSERT INTO reviewed_mutation_group_checkpoint (
        plan_id, group_id, ordinal, status
      ) VALUES ('preserved-plan', 'preserved-group', 0, 'pending');
      INSERT INTO reviewed_mutation_document_checkpoint (
        plan_id, group_id, document_id, paperless_id, ordinal, status, attempt_count, updated_at
      ) VALUES (
        'preserved-plan', 'preserved-group', 'preserved-document',
        42, 0, 'pending', 0, '2026-07-24T00:00:00.000Z'
      );

      DROP INDEX idx_dg_inbox_order;
      CREATE INDEX idx_dg_inbox_order
        ON duplicate_group(status, confidence_score, created_at DESC)
        WHERE status = 'pending';
    `);
    current.sqlite.pragma('foreign_keys = ON');

    await migrateDatabase(current.sqlite);
    const reviewedTables = [
      'reviewed_mutation_plan',
      'reviewed_mutation_group_checkpoint',
      'reviewed_mutation_document_checkpoint',
    ] as const;
    for (const table of reviewedTables) {
      expect(tableSignature(current.sqlite, table)).toEqual(tableSignature(fresh.sqlite, table));
    }
    expect(current.sqlite.prepare(`PRAGMA index_list('duplicate_group')`).all()).toEqual(
      fresh.sqlite.prepare(`PRAGMA index_list('duplicate_group')`).all(),
    );
    expect(current.sqlite.prepare(`PRAGMA index_xinfo('idx_dg_inbox_order')`).all()).toEqual(
      fresh.sqlite.prepare(`PRAGMA index_xinfo('idx_dg_inbox_order')`).all(),
    );
    expect(
      current.sqlite
        .prepare(
          `SELECT plan_id AS planId, group_id AS groupId, document_id AS documentId,
                  paperless_id AS paperlessId
           FROM reviewed_mutation_document_checkpoint`,
        )
        .get(),
    ).toEqual({
      planId: 'preserved-plan',
      groupId: 'preserved-group',
      documentId: 'preserved-document',
      paperlessId: 42,
    });

    const afterFirstRepair = reviewedTables.map((table) => tableSignature(current.sqlite, table));
    const inboxAfterFirstRepair = current.sqlite
      .prepare(`PRAGMA index_xinfo('idx_dg_inbox_order')`)
      .all();
    await migrateDatabase(current.sqlite);
    expect(reviewedTables.map((table) => tableSignature(current.sqlite, table))).toEqual(
      afterFirstRepair,
    );
    expect(current.sqlite.prepare(`PRAGMA index_xinfo('idx_dg_inbox_order')`).all()).toEqual(
      inboxAfterFirstRepair,
    );
  });

  it('migrates the Camden legacy job schema without losing history', async () => {
    const legacy = createDatabaseWithHandle(':memory:');
    const fresh = createDatabaseWithHandle(':memory:');
    await migrateDatabase(fresh.sqlite);
    const preservedPublicKey = 'C'.repeat(32);

    legacy.sqlite.exec(`
      CREATE TABLE job (
        id TEXT PRIMARY KEY NOT NULL,
        type TEXT NOT NULL,
        status TEXT DEFAULT 'pending',
        progress REAL DEFAULT 0,
        phase_progress REAL,
        progress_message TEXT,
        started_at TEXT,
        completed_at TEXT,
        error_message TEXT,
        result_json TEXT,
        created_at TEXT NOT NULL,
        execution_token TEXT,
        public_history_key TEXT
      );
      CREATE INDEX job_history_order_idx
        ON job(created_at DESC, id DESC);
      CREATE INDEX job_history_status_order_idx
        ON job(status, created_at DESC, id DESC);
      CREATE INDEX job_history_type_order_idx
        ON job(type, created_at DESC, id DESC);
      CREATE INDEX job_history_type_status_order_idx
        ON job(type, status, created_at DESC, id DESC);
      CREATE UNIQUE INDEX job_public_history_key_unique
        ON job(public_history_key);
    `);
    legacy.sqlite
      .prepare(
        `INSERT INTO job (
           id, type, status, progress, phase_progress, progress_message,
           started_at, completed_at, result_json, created_at,
           execution_token, public_history_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'camden-job',
        'analysis',
        'completed',
        0.75,
        0.5,
        'Preserve this history',
        '2026-07-23T12:00:00.000Z',
        '2026-07-23T12:05:00.000Z',
        '{"preserved":true}',
        '2026-07-23T11:59:00.000Z',
        'preserved-execution-token',
        preservedPublicKey,
      );

    await migrateDatabase(legacy.sqlite);

    expect(tableSignature(legacy.sqlite, 'job')).toEqual(tableSignature(fresh.sqlite, 'job'));
    const migratedRow = legacy.sqlite
      .prepare(
        `SELECT id, type, status, progress, phase_progress AS phaseProgress,
                progress_message AS progressMessage, started_at AS startedAt,
                completed_at AS completedAt, result_json AS resultJson,
                execution_token AS executionToken, trigger_kind AS triggerKind,
                schedule_id AS scheduleId, due_at AS dueAt, attempt,
                public_history_key AS publicHistoryKey
         FROM job WHERE id = 'camden-job'`,
      )
      .get();
    expect(migratedRow).toEqual({
      id: 'camden-job',
      type: 'analysis',
      status: 'completed',
      progress: 0.75,
      phaseProgress: 0.5,
      progressMessage: 'Preserve this history',
      startedAt: '2026-07-23T12:00:00.000Z',
      completedAt: '2026-07-23T12:05:00.000Z',
      resultJson: '{"preserved":true}',
      executionToken: 'preserved-execution-token',
      triggerKind: null,
      scheduleId: null,
      dueAt: null,
      attempt: 0,
      publicHistoryKey: preservedPublicKey,
    });

    const repairedSignature = tableSignature(legacy.sqlite, 'job');
    await migrateDatabase(legacy.sqlite);
    expect(tableSignature(legacy.sqlite, 'job')).toEqual(repairedSignature);
    expect(
      legacy.sqlite
        .prepare(
          `SELECT id, execution_token AS executionToken,
                  public_history_key AS publicHistoryKey
           FROM job WHERE id = 'camden-job'`,
        )
        .get(),
    ).toEqual({
      id: 'camden-job',
      executionToken: 'preserved-execution-token',
      publicHistoryKey: preservedPublicKey,
    });
  });

  it('migrates the released intermediate automation schemas without losing state', async () => {
    const legacy = createDatabaseWithHandle(':memory:');
    const fresh = createDatabaseWithHandle(':memory:');
    await migrateDatabase(fresh.sqlite);
    legacy.sqlite.exec(`
      CREATE TABLE dispatch_intent (
        id text PRIMARY KEY NOT NULL,
        task text NOT NULL,
        operation text NOT NULL,
        trigger_kind text NOT NULL,
        schedule_id text,
        due_at text,
        parent_job_id text,
        root_schedule_id text,
        root_due_at text,
        status text DEFAULT 'pending' NOT NULL,
        attempt_count integer DEFAULT 0 NOT NULL,
        next_attempt_at text,
        terminal_reason text,
        created_at text NOT NULL,
        updated_at text NOT NULL,
        task_data_json text,
        CONSTRAINT dispatch_intent_task_check
          CHECK(task IN ('sync', 'analysis', 'ai_processing')),
        CONSTRAINT dispatch_intent_operation_check
          CHECK(operation IN (
            'sync', 'analysis', 'duplicate_delete', 'ai_processing', 'ai_apply',
            'ai_revert', 'backup', 'checkpoint', 'vacuum', 'job_cleanup'
          )),
        CONSTRAINT dispatch_intent_status_check
          CHECK(status IN (
            'pending', 'dispatching', 'dispatched', 'failed', 'dead_letter', 'cancelled'
          )),
        CONSTRAINT dispatch_intent_trigger_lineage_check CHECK(
          (trigger_kind = 'schedule' AND schedule_id IS NOT NULL AND due_at IS NOT NULL
            AND parent_job_id IS NULL AND root_schedule_id IS NULL AND root_due_at IS NULL)
          OR
          (trigger_kind = 'manual' AND schedule_id IS NULL AND due_at IS NULL
            AND parent_job_id IS NULL AND root_schedule_id IS NULL AND root_due_at IS NULL)
          OR
          (trigger_kind = 'dependency' AND schedule_id IS NULL AND due_at IS NULL
            AND parent_job_id IS NOT NULL AND root_schedule_id IS NOT NULL
            AND root_due_at IS NOT NULL)
        )
      );
      CREATE UNIQUE INDEX dispatch_intent_schedule_due_unique
        ON dispatch_intent(schedule_id, due_at);
      CREATE INDEX dispatch_intent_pending_idx
        ON dispatch_intent(status, next_attempt_at);

      CREATE TABLE operation_lease (
        id text PRIMARY KEY NOT NULL,
        operation text NOT NULL,
        owner_id text NOT NULL,
        acquired_at text NOT NULL,
        expires_at text NOT NULL
      );
      CREATE UNIQUE INDEX operation_lease_operation_unique
        ON operation_lease(operation);

      CREATE TABLE sync_change_generation (
        id text PRIMARY KEY NOT NULL,
        sync_job_id text NOT NULL,
        status text DEFAULT 'pending' NOT NULL,
        created_at text NOT NULL,
        completed_at text
      );
      CREATE UNIQUE INDEX sync_change_generation_sync_job_id_unique
        ON sync_change_generation(sync_job_id);
      CREATE INDEX sync_change_generation_status_idx
        ON sync_change_generation(status);

      INSERT INTO dispatch_intent (
        id, task, operation, trigger_kind, status, attempt_count,
        next_attempt_at, terminal_reason, created_at, updated_at, task_data_json
      ) VALUES (
        'legacy-intent', 'analysis', 'analysis', 'manual', 'failed', 3,
        '2026-07-26T18:00:00.000Z', 'retry me',
        '2026-07-26T17:00:00.000Z', '2026-07-26T17:30:00.000Z',
        '{"mode":"incremental"}'
      );
      INSERT INTO operation_lease (
        id, operation, owner_id, acquired_at, expires_at
      ) VALUES (
        'legacy-lease', 'analysis', 'legacy-owner',
        '2026-07-26T17:00:00.000Z', '2026-07-26T19:00:00.000Z'
      );
      INSERT INTO sync_change_generation (
        id, sync_job_id, status, created_at, completed_at
      ) VALUES (
        'legacy-generation', 'legacy-sync-job', 'completed',
        '2026-07-26T16:00:00.000Z', '2026-07-26T16:30:00.000Z'
      );
    `);

    await migrateDatabase(legacy.sqlite);

    for (const table of ['dispatch_intent', 'operation_lease', 'sync_change_generation']) {
      expect(tableSignature(legacy.sqlite, table)).toEqual(tableSignature(fresh.sqlite, table));
    }
    expect(
      legacy.sqlite
        .prepare(
          `SELECT id, task, operation, job_id AS jobId, trigger_kind AS triggerKind,
                  status, attempt_count AS attemptCount, next_attempt_at AS nextAttemptAt,
                  terminal_reason AS terminalReason, task_data_json AS taskDataJson,
                  dispatch_key AS dispatchKey, dispatch_claim_token AS dispatchClaimToken,
                  dispatch_claimed_at AS dispatchClaimedAt,
                  dispatch_claim_expires_at AS dispatchClaimExpiresAt,
                  created_at AS createdAt, updated_at AS updatedAt
           FROM dispatch_intent WHERE id = 'legacy-intent'`,
        )
        .get(),
    ).toEqual({
      id: 'legacy-intent',
      task: 'analysis',
      operation: 'analysis',
      jobId: null,
      triggerKind: 'manual',
      status: 'failed',
      attemptCount: 3,
      nextAttemptAt: '2026-07-26T18:00:00.000Z',
      terminalReason: 'retry me',
      taskDataJson: '{"mode":"incremental"}',
      dispatchKey: null,
      dispatchClaimToken: null,
      dispatchClaimedAt: null,
      dispatchClaimExpiresAt: null,
      createdAt: '2026-07-26T17:00:00.000Z',
      updatedAt: '2026-07-26T17:30:00.000Z',
    });
    expect(
      legacy.sqlite
        .prepare(
          `SELECT id, operation, owner_id AS ownerId, acquired_at AS acquiredAt,
                  heartbeat_at AS heartbeatAt, expires_at AS expiresAt
           FROM operation_lease WHERE id = 'legacy-lease'`,
        )
        .get(),
    ).toEqual({
      id: 'legacy-lease',
      operation: 'analysis',
      ownerId: 'legacy-owner',
      acquiredAt: '2026-07-26T17:00:00.000Z',
      heartbeatAt: null,
      expiresAt: '2026-07-26T19:00:00.000Z',
    });
    expect(
      legacy.sqlite
        .prepare(
          `SELECT id, sync_job_id AS syncJobId, root_schedule_id AS rootScheduleId,
                  root_due_at AS rootDueAt, changed_at AS changedAt, status,
                  created_at AS createdAt, completed_at AS completedAt
           FROM sync_change_generation WHERE id = 'legacy-generation'`,
        )
        .get(),
    ).toEqual({
      id: 'legacy-generation',
      syncJobId: 'legacy-sync-job',
      rootScheduleId: null,
      rootDueAt: null,
      changedAt: null,
      status: 'completed',
      createdAt: '2026-07-26T16:00:00.000Z',
      completedAt: '2026-07-26T16:30:00.000Z',
    });

    legacy.sqlite.exec(`
      DROP INDEX dispatch_intent_job_id_unique;
      CREATE INDEX dispatch_intent_job_id_unique ON dispatch_intent(task);
      DROP INDEX operation_lease_operation_unique;
      CREATE UNIQUE INDEX operation_lease_operation_unique ON operation_lease(owner_id);
      DROP INDEX sync_change_generation_status_idx;
      CREATE UNIQUE INDEX sync_change_generation_status_idx
        ON sync_change_generation(completed_at);
    `);
    await migrateDatabase(legacy.sqlite);
    for (const table of ['dispatch_intent', 'operation_lease', 'sync_change_generation']) {
      expect(tableSignature(legacy.sqlite, table)).toEqual(tableSignature(fresh.sqlite, table));
    }

    const repairedSignatures = ['dispatch_intent', 'operation_lease', 'sync_change_generation'].map(
      (table) => tableSignature(legacy.sqlite, table),
    );
    await migrateDatabase(legacy.sqlite);
    expect(
      ['dispatch_intent', 'operation_lease', 'sync_change_generation'].map((table) =>
        tableSignature(legacy.sqlite, table),
      ),
    ).toEqual(repairedSignatures);
  });

  it('repairs missing and malformed current-hash job-history indexes exactly and idempotently', async () => {
    const current = createDatabaseWithHandle(':memory:');
    const fresh = createDatabaseWithHandle(':memory:');
    await migrateDatabase(current.sqlite);
    await migrateDatabase(fresh.sqlite);
    const names = [
      'job_history_order_idx',
      'job_history_status_order_idx',
      'job_history_type_order_idx',
      'job_history_type_status_order_idx',
    ] as const;

    current.sqlite.exec(`
      DROP INDEX job_history_order_idx;
      DROP INDEX job_history_status_order_idx;
      DROP INDEX job_history_type_order_idx;
      CREATE INDEX job_history_type_order_idx
        ON job(type, created_at ASC, id DESC) WHERE type = 'sync';
      DROP INDEX job_history_type_status_order_idx;
      CREATE UNIQUE INDEX job_history_type_status_order_idx
        ON job(status, type, created_at DESC, id DESC);
    `);

    await migrateDatabase(current.sqlite);
    for (const name of names) {
      expect(current.sqlite.prepare(`PRAGMA index_xinfo('${name}')`).all()).toEqual(
        fresh.sqlite.prepare(`PRAGMA index_xinfo('${name}')`).all(),
      );
    }
    expect(current.sqlite.prepare(`PRAGMA index_list('job')`).all()).toEqual(
      fresh.sqlite.prepare(`PRAGMA index_list('job')`).all(),
    );

    const repaired = names.map((name) =>
      current.sqlite.prepare(`PRAGMA index_xinfo('${name}')`).all(),
    );
    await migrateDatabase(current.sqlite);
    expect(
      names.map((name) => current.sqlite.prepare(`PRAGMA index_xinfo('${name}')`).all()),
    ).toEqual(repaired);
  });

  it('repairs a missing public history key column at the current schema hash', async () => {
    const current = createDatabaseWithHandle(':memory:');
    const fresh = createDatabaseWithHandle(':memory:');
    await migrateDatabase(current.sqlite);
    await migrateDatabase(fresh.sqlite);

    const hasPublicKey = (
      current.sqlite.prepare(`PRAGMA table_info('job')`).all() as { name: string }[]
    ).some(({ name }) => name === 'public_history_key');
    if (hasPublicKey) {
      current.sqlite.exec(`
        DROP INDEX IF EXISTS job_public_history_key_unique;
        ALTER TABLE job DROP COLUMN public_history_key;
      `);
    }
    current.sqlite
      .prepare(
        `INSERT INTO job (id, type, status, progress, attempt, created_at)
         VALUES ('preserved-legacy-job', 'analysis', 'completed', 1, 0, ?)`,
      )
      .run('2026-07-23T12:00:00.000Z');

    await migrateDatabase(current.sqlite);

    const currentColumn = (
      current.sqlite.prepare(`PRAGMA table_info('job')`).all() as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }[]
    ).find(({ name }) => name === 'public_history_key');
    const freshColumn = (
      fresh.sqlite.prepare(`PRAGMA table_info('job')`).all() as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }[]
    ).find(({ name }) => name === 'public_history_key');
    expect(currentColumn).toEqual(freshColumn);
    expect(
      current.sqlite
        .prepare(
          `SELECT id, public_history_key AS publicHistoryKey
           FROM job WHERE id = 'preserved-legacy-job'`,
        )
        .get(),
    ).toEqual({
      id: 'preserved-legacy-job',
      publicHistoryKey: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
    });
    expect(current.sqlite.prepare(`PRAGMA index_list('job')`).all()).toEqual(
      fresh.sqlite.prepare(`PRAGMA index_list('job')`).all(),
    );
  });

  it('atomically repairs invalid and duplicate public keys and a malformed unique index', async () => {
    const current = createDatabaseWithHandle(':memory:');
    const fresh = createDatabaseWithHandle(':memory:');
    await migrateDatabase(current.sqlite);
    await migrateDatabase(fresh.sqlite);
    const columns = current.sqlite.prepare(`PRAGMA table_info('job')`).all() as { name: string }[];
    if (!columns.some(({ name }) => name === 'public_history_key')) {
      current.sqlite.exec('ALTER TABLE job ADD COLUMN public_history_key TEXT');
    }
    current.sqlite.exec('DROP INDEX IF EXISTS job_public_history_key_unique');
    const insert = current.sqlite.prepare(
      `INSERT INTO job (
         id, type, status, progress, attempt, created_at, public_history_key
       ) VALUES (?, 'analysis', 'completed', 1, 0, ?, ?)`,
    );
    const preservedKey = 'V'.repeat(32);
    insert.run('valid-key-job', '2026-07-23T12:00:00.000Z', preservedKey);
    insert.run('duplicate-key-job', '2026-07-23T12:00:01.000Z', preservedKey);
    insert.run('empty-key-job', '2026-07-23T12:00:02.000Z', '');
    insert.run('null-key-job', '2026-07-23T12:00:03.000Z', null);
    current.sqlite.exec(`
      CREATE INDEX job_public_history_key_unique
        ON job(id) WHERE status = 'completed';
    `);

    await migrateDatabase(current.sqlite);

    const rows = current.sqlite
      .prepare(
        `SELECT id, public_history_key AS publicHistoryKey
         FROM job ORDER BY id`,
      )
      .all() as { id: string; publicHistoryKey: string }[];
    expect(rows).toHaveLength(4);
    expect(rows.find(({ id }) => id === 'valid-key-job')?.publicHistoryKey).toBe(preservedKey);
    expect(new Set(rows.map(({ publicHistoryKey }) => publicHistoryKey))).toHaveLength(4);
    expect(rows.every(({ publicHistoryKey }) => /^[A-Za-z0-9_-]{32}$/.test(publicHistoryKey))).toBe(
      true,
    );
    expect(
      current.sqlite.prepare(`PRAGMA index_xinfo('job_public_history_key_unique')`).all(),
    ).toEqual(fresh.sqlite.prepare(`PRAGMA index_xinfo('job_public_history_key_unique')`).all());
    expect(
      (
        current.sqlite.prepare(`PRAGMA index_list('job')`).all() as {
          name: string;
          unique: number;
          partial: number;
        }[]
      ).find(({ name }) => name === 'job_public_history_key_unique'),
    ).toEqual(expect.objectContaining({ unique: 1, partial: 0 }));

    const afterRepair = rows;
    await migrateDatabase(current.sqlite);
    expect(
      current.sqlite
        .prepare(`SELECT id, public_history_key AS publicHistoryKey FROM job ORDER BY id`)
        .all(),
    ).toEqual(afterRepair);
  });

  it('rebuilds a malformed public history key column to the exact fresh signature', async () => {
    const current = createDatabaseWithHandle(':memory:');
    const fresh = createDatabaseWithHandle(':memory:');
    await migrateDatabase(current.sqlite);
    await migrateDatabase(fresh.sqlite);
    const insert = current.sqlite.prepare(
      `INSERT INTO job (
         id, type, status, progress, attempt, created_at, public_history_key
       ) VALUES (?, 'analysis', 'completed', 1, 0, ?, ?)`,
    );
    const firstKey = 'A'.repeat(32);
    const secondKey = 'B'.repeat(32);
    insert.run('preserved-first', '2026-07-23T12:00:00.000Z', firstKey);
    insert.run('preserved-second', '2026-07-23T12:00:01.000Z', secondKey);

    const canonicalSql = (
      current.sqlite
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'job'`)
        .get() as { sql: string }
    ).sql;
    const malformedSql = canonicalSql.replace(
      '`public_history_key` text',
      '`public_history_key` INTEGER DEFAULT 7',
    );
    expect(malformedSql).not.toBe(canonicalSql);
    const indexSql = (
      current.sqlite
        .prepare(
          `SELECT sql FROM sqlite_master
           WHERE type = 'index' AND tbl_name = 'job' AND sql IS NOT NULL
           ORDER BY name`,
        )
        .all() as { sql: string }[]
    ).map(({ sql }) => sql);
    const columnNames = (
      current.sqlite.prepare(`PRAGMA table_info('job')`).all() as { name: string }[]
    )
      .map(({ name }) => `"${name}"`)
      .join(', ');
    current.sqlite.exec(`
      ALTER TABLE job RENAME TO malformed_job;
      ${malformedSql};
      INSERT INTO job (${columnNames}) SELECT ${columnNames} FROM malformed_job;
      DROP TABLE malformed_job;
      ${indexSql.join(';\n')};
    `);

    await migrateDatabase(current.sqlite);

    expect(tableSignature(current.sqlite, 'job')).toEqual(tableSignature(fresh.sqlite, 'job'));
    expect(
      current.sqlite
        .prepare(
          `SELECT id, public_history_key AS publicHistoryKey
           FROM job ORDER BY id`,
        )
        .all(),
    ).toEqual([
      { id: 'preserved-first', publicHistoryKey: firstKey },
      { id: 'preserved-second', publicHistoryKey: secondKey },
    ]);

    const repaired = tableSignature(current.sqlite, 'job');
    await migrateDatabase(current.sqlite);
    expect(tableSignature(current.sqlite, 'job')).toEqual(repaired);
  });

  it('migrates an empty database twice', async () => {
    const { sqlite } = createDatabaseWithHandle(':memory:');

    await assertAutomationSchema(sqlite);
  });

  it('transactionally rebuilds a genuine Task 2 budget table to the fresh schema twice', async () => {
    const legacy = createDatabaseWithHandle(':memory:');
    legacy.sqlite.exec(`
      CREATE TABLE app_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE ai_budget_reservation (
        id TEXT PRIMARY KEY NOT NULL,
        dispatch_intent_id TEXT NOT NULL,
        schedule_id TEXT,
        billing_month TEXT NOT NULL,
        reserved_cost_usd REAL NOT NULL,
        actual_cost_usd REAL,
        reserved_at TEXT NOT NULL,
        reconciled_at TEXT
      );
      CREATE UNIQUE INDEX ai_budget_reservation_dispatch_intent_id_unique
        ON ai_budget_reservation(dispatch_intent_id);
      CREATE INDEX ai_budget_reservation_month_idx
        ON ai_budget_reservation(schedule_id, billing_month);
      INSERT INTO ai_budget_reservation (
        id, dispatch_intent_id, schedule_id, billing_month,
        reserved_cost_usd, actual_cost_usd, reserved_at, reconciled_at
      ) VALUES (
        'legacy-reservation', 'legacy-intent', 'legacy-schedule', '2026-07',
        0.25, 0.2, '2026-07-01T00:00:00.000Z', '2026-07-01T00:01:00.000Z'
      );
    `);
    const fresh = createDatabaseWithHandle(':memory:');

    await migrateDatabase(fresh.sqlite);
    await migrateDatabase(legacy.sqlite);
    await migrateDatabase(legacy.sqlite);

    expect(tableSignature(legacy.sqlite, 'ai_budget_reservation')).toEqual(
      tableSignature(fresh.sqlite, 'ai_budget_reservation'),
    );
    expect(
      legacy.sqlite
        .prepare(
          `SELECT id, request_key AS requestKey, owner_token AS ownerToken,
                  model, status, reserved_cost_usd AS reservedCostUsd,
                  actual_cost_usd AS actualCostUsd
           FROM ai_budget_reservation`,
        )
        .get(),
    ).toEqual({
      id: 'legacy-reservation',
      requestKey: 'legacy-reservation',
      ownerToken: 'legacy',
      model: 'unknown',
      status: 'reconciled',
      reservedCostUsd: 0.25,
      actualCostUsd: 0.2,
    });
    expect(() =>
      legacy.sqlite
        .prepare(
          `INSERT INTO ai_budget_reservation (
            id, dispatch_intent_id, schedule_id, request_key, owner_token,
            billing_month, model, prompt_tokens, max_output_tokens,
            input_per_token, output_per_token, reserved_cost_usd,
            status, reserved_at
          ) VALUES (
            'bad-status', 'intent-2', NULL, 'key-2', 'owner-2',
            '2026-07', 'known', 1, 1, 0.1, 0.1, 0.2,
            'invalid', '2026-07-01T00:00:00.000Z'
          )`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);
  });
});

it('adds the covering OCR word-count index to a released database only once', async () => {
  const { sqlite } = createDatabaseWithHandle(':memory:');
  try {
    sqlite.exec(v015Fixture);
    const indexName = 'document_content_document_word_count_idx';
    const indexRow = () =>
      sqlite.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(indexName);
    expect(indexRow()).toBeUndefined();
    await migrateDatabase(sqlite);
    expect(indexRow()).toEqual({ sql: expect.stringContaining(indexName) });
    const schema = tableSignature(sqlite, 'document_content');
    const schemaVersion = sqlite.pragma('schema_version', { simple: true });
    await migrateDatabase(sqlite);
    expect(tableSignature(sqlite, 'document_content')).toEqual(schema);
    expect(sqlite.pragma('schema_version', { simple: true })).toBe(schemaVersion);
    const plan = sqlite
      .prepare('EXPLAIN QUERY PLAN SELECT avg(word_count) FROM document_content')
      .all();
    expect(JSON.stringify(plan)).toContain(`USING COVERING INDEX ${indexName}`);
  } finally {
    sqlite.close();
  }
});

it('adds nullable file facts to an existing released document without data loss or repeat DDL', async () => {
  const { sqlite } = createDatabaseWithHandle(':memory:');
  try {
    sqlite.exec(v015Fixture);
    // Bring the released fixture forward, then emulate a pre-file-facts schema
    // without an incremental snapshot. This avoids unrelated legacy upgrades.
    await migrateDatabase(sqlite);
    for (const name of ['original_file_name', 'archive_serial_number', 'page_count', 'mime_type']) {
      sqlite.exec(`ALTER TABLE document DROP COLUMN ${name}`);
    }
    // Older installations may have the schema hash but no incremental DDL snapshot.
    sqlite.prepare("DELETE FROM app_config WHERE key = 'schema_ddl_snapshot'").run();
    sqlite
      .prepare(
        `INSERT INTO document (id, paperless_id, title, processing_status, synced_at) VALUES ('file-facts-legacy', 99999, 'Synthetic legacy document', 'completed', '2024-01-01T00:00:00Z')`,
      )
      .run();
    const columns = () =>
      (sqlite.prepare('PRAGMA table_info(document)').all() as { name: string }[]).map(
        ({ name }) => name,
      );
    expect(columns()).not.toContain('original_file_name');
    await migrateDatabase(sqlite);
    expect(columns()).toEqual(
      expect.arrayContaining([
        'original_file_name',
        'archive_serial_number',
        'page_count',
        'mime_type',
      ]),
    );
    const row = sqlite
      .prepare(
        `SELECT title, processing_status, original_file_name, archive_serial_number, page_count, mime_type FROM document WHERE id = 'file-facts-legacy'`,
      )
      .get();
    expect(row).toEqual({
      title: 'Synthetic legacy document',
      processing_status: 'completed',
      original_file_name: null,
      archive_serial_number: null,
      page_count: null,
      mime_type: null,
    });
    const version = sqlite.pragma('schema_version', { simple: true });
    await migrateDatabase(sqlite);
    expect(sqlite.pragma('schema_version', { simple: true })).toBe(version);
  } finally {
    sqlite.close();
  }
});

it('adds nullable stored sizes to an existing database and preserves rows on repeat migration', async () => {
  const { sqlite } = createDatabaseWithHandle(':memory:');
  try {
    sqlite.exec(v015Fixture);
    await migrateDatabase(sqlite);
    const columns = () =>
      (sqlite.prepare('PRAGMA table_info(document)').all() as { name: string }[]).map(
        ({ name }) => name,
      );
    for (const name of ['original_size', 'archive_size']) {
      if (columns().includes(name)) sqlite.exec(`ALTER TABLE document DROP COLUMN ${name}`);
    }
    sqlite.prepare("DELETE FROM app_config WHERE key = 'schema_ddl_snapshot'").run();
    sqlite
      .prepare(
        "INSERT INTO document (id, paperless_id, title, processing_status, synced_at) VALUES ('legacy-sizes', 99998, 'Synthetic legacy file', 'completed', '2024-01-01')",
      )
      .run();
    expect(columns()).not.toContain('original_size');
    await migrateDatabase(sqlite);
    expect(columns()).toEqual(expect.arrayContaining(['original_size', 'archive_size']));
    expect(
      sqlite
        .prepare(
          "SELECT title, processing_status, original_size, archive_size FROM document WHERE id = 'legacy-sizes'",
        )
        .get(),
    ).toEqual({
      title: 'Synthetic legacy file',
      processing_status: 'completed',
      original_size: null,
      archive_size: null,
    });
    const version = sqlite.pragma('schema_version', { simple: true });
    await migrateDatabase(sqlite);
    expect(sqlite.pragma('schema_version', { simple: true })).toBe(version);
  } finally {
    sqlite.close();
  }
});

it('adds pair decisions to the released database without losing documents', async () => {
  const { sqlite } = createDatabaseWithHandle(':memory:');
  try {
    sqlite.exec(v015Fixture);
    sqlite
      .prepare(
        "INSERT INTO document (id,paperless_id,title,synced_at) VALUES ('legacy-pair-document',99997,'Synthetic retained document','2024-01-01')",
      )
      .run();
    expect(
      sqlite.prepare("SELECT name FROM sqlite_master WHERE name='duplicate_pair_decision'").get(),
    ).toBeUndefined();
    await migrateDatabase(sqlite);
    expect(
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='duplicate_pair_decision'",
        )
        .get(),
    ).toEqual({ name: 'duplicate_pair_decision' });
    expect(
      sqlite
        .prepare("SELECT paperless_id,title FROM document WHERE id='legacy-pair-document'")
        .get(),
    ).toEqual({ paperless_id: 99997, title: 'Synthetic retained document' });
    sqlite
      .prepare(
        "INSERT INTO duplicate_pair_decision (id,paperless_id_low,paperless_id_high,decision,source,created_at) VALUES ('retained',1,2,'not_duplicate','manual','2026-01-01')",
      )
      .run();
    const version = sqlite.pragma('schema_version', { simple: true });
    await migrateDatabase(sqlite);
    expect(sqlite.pragma('schema_version', { simple: true })).toBe(version);
    expect(sqlite.prepare('SELECT id FROM duplicate_pair_decision').all()).toEqual([
      { id: 'retained' },
    ]);
  } finally {
    sqlite.close();
  }
});

it('adds auto primary provenance to existing groups and preserves manual choices on repeat migration', async () => {
  const { sqlite } = createDatabaseWithHandle(':memory:');
  try {
    sqlite.exec(v015Fixture);
    sqlite
      .prepare(
        "INSERT INTO duplicate_group (id,confidence_score,algorithm_version,status,created_at,updated_at) VALUES ('legacy-primary',1,'test','pending','2024-01-01','2024-01-01')",
      )
      .run();
    expect(
      (sqlite.prepare('PRAGMA table_info(duplicate_group)').all() as { name: string }[]).some(
        (column) => column.name === 'primary_source',
      ),
    ).toBe(false);
    await migrateDatabase(sqlite);
    expect(
      sqlite
        .prepare("SELECT status,primary_source FROM duplicate_group WHERE id='legacy-primary'")
        .get(),
    ).toEqual({ status: 'pending', primary_source: 'auto' });
    const column = (
      sqlite.prepare('PRAGMA table_info(duplicate_group)').all() as {
        name: string;
        notnull: number;
        dflt_value: string;
      }[]
    ).find((column) => column.name === 'primary_source');
    expect(column).toMatchObject({ notnull: 1, dflt_value: "'auto'" });
    sqlite
      .prepare("UPDATE duplicate_group SET primary_source='manual' WHERE id='legacy-primary'")
      .run();
    const before = tableSignature(sqlite, 'duplicate_group');
    await migrateDatabase(sqlite);
    expect(tableSignature(sqlite, 'duplicate_group')).toEqual(before);
    expect(
      sqlite.prepare("SELECT primary_source FROM duplicate_group WHERE id='legacy-primary'").get(),
    ).toEqual({ primary_source: 'manual' });
  } finally {
    sqlite.close();
  }
});

it('adds created-date columns to pre-change AI result and revision tables via pre-DDL migration', async () => {
  const { sqlite } = createDatabaseWithHandle(':memory:');
  try {
    // Build a pre-#1335 database with ai_processing_result and ai_result_revision
    // lacking the new created-date columns.
    sqlite.exec(`
      CREATE TABLE document (
        id TEXT PRIMARY KEY,
        paperless_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        fingerprint TEXT,
        original_file_name TEXT,
        archive_serial_number INTEGER,
        page_count INTEGER,
        mime_type TEXT,
        original_size INTEGER,
        archive_size INTEGER,
        correspondent TEXT,
        document_type TEXT,
        tags_json TEXT,
        custom_fields_json TEXT,
        created_date TEXT,
        added_date TEXT,
        modified_date TEXT,
        processing_status TEXT DEFAULT 'pending',
        synced_at TEXT NOT NULL,
        inserted_by_sync_job_id TEXT,
        inserted_by_sync_generation_id TEXT,
        last_changed_by_sync_job_id TEXT,
        last_changed_by_sync_generation_id TEXT
      );
      CREATE TABLE ai_processing_result (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES document(id),
        paperless_id INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        suggested_title TEXT,
        suggested_correspondent TEXT,
        suggested_document_type TEXT,
        suggested_tags_json TEXT,
        suggested_custom_fields_json TEXT,
        confidence_json TEXT,
        current_title TEXT,
        current_correspondent TEXT,
        current_document_type TEXT,
        current_tags_json TEXT,
        current_custom_fields_json TEXT,
        applied_status TEXT DEFAULT 'pending_review',
        applied_at TEXT,
        applied_fields_json TEXT,
        evidence TEXT,
        failure_type TEXT,
        raw_response_json TEXT,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        error_message TEXT,
        processing_time_ms INTEGER,
        created_at TEXT NOT NULL,
        pre_apply_title TEXT,
        pre_apply_correspondent_id INTEGER,
        pre_apply_correspondent_name TEXT,
        pre_apply_document_type_id INTEGER,
        pre_apply_document_type_name TEXT,
        pre_apply_tag_ids_json TEXT,
        pre_apply_tag_names_json TEXT,
        pre_apply_custom_fields_json TEXT,
        applied_title TEXT,
        applied_correspondent_id INTEGER,
        applied_document_type_id INTEGER,
        applied_tag_ids_json TEXT,
        applied_custom_fields_json TEXT,
        reverted_at TEXT,
        feedback_json TEXT,
        estimated_cost_usd REAL,
        sync_generation_id TEXT
      );
      CREATE TABLE ai_result_revision (
        id TEXT PRIMARY KEY,
        result_id TEXT NOT NULL REFERENCES ai_processing_result(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        suggested_title TEXT,
        suggested_correspondent TEXT,
        suggested_document_type TEXT,
        suggested_tags_json TEXT,
        suggested_custom_fields_json TEXT,
        confidence_json TEXT,
        evidence TEXT,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        applied_status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    sqlite
      .prepare(
        `INSERT INTO document (id, paperless_id, title, synced_at) VALUES ('doc-legacy', 77, 'Legacy Invoice', '2026-01-01T00:00:00Z')`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO ai_processing_result (
          id, document_id, paperless_id, provider, model, suggested_title, current_title,
          applied_status, created_at
        ) VALUES ('res-legacy', 'doc-legacy', 77, 'openai', 'gpt-5.4-mini', 'Suggested Legacy', 'Legacy Invoice', 'pending_review', '2026-01-01T00:00:00Z')`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO ai_result_revision (
          id, result_id, revision, provider, model, suggested_title, applied_status, created_at
        ) VALUES ('rev-legacy', 'res-legacy', 1, 'openai', 'gpt-5.4-mini', 'Prior Title', 'pending_review', '2025-12-31T00:00:00Z')`,
      )
      .run();

    const beforeResultCols = (
      sqlite.prepare('PRAGMA table_info(ai_processing_result)').all() as { name: string }[]
    ).map((c) => c.name);
    expect(beforeResultCols).not.toContain('suggested_created');
    expect(beforeResultCols).not.toContain('current_created');
    expect(beforeResultCols).not.toContain('pre_apply_created');
    expect(beforeResultCols).not.toContain('applied_created');

    const beforeRevisionCols = (
      sqlite.prepare('PRAGMA table_info(ai_result_revision)').all() as { name: string }[]
    ).map((c) => c.name);
    expect(beforeRevisionCols).not.toContain('suggested_created');

    await migrateDatabase(sqlite);

    const afterResultCols = (
      sqlite.prepare('PRAGMA table_info(ai_processing_result)').all() as { name: string }[]
    ).map((c) => c.name);
    expect(afterResultCols).toEqual(
      expect.arrayContaining([
        'suggested_created',
        'current_created',
        'pre_apply_created',
        'applied_created',
      ]),
    );

    const afterRevisionCols = (
      sqlite.prepare('PRAGMA table_info(ai_result_revision)').all() as { name: string }[]
    ).map((c) => c.name);
    expect(afterRevisionCols).toContain('suggested_created');

    // Existing rows survive with NULL in the new columns
    expect(
      sqlite
        .prepare(
          `SELECT id, suggested_title, current_title, suggested_created, current_created, pre_apply_created, applied_created
           FROM ai_processing_result WHERE id = 'res-legacy'`,
        )
        .get(),
    ).toEqual({
      id: 'res-legacy',
      suggested_title: 'Suggested Legacy',
      current_title: 'Legacy Invoice',
      suggested_created: null,
      current_created: null,
      pre_apply_created: null,
      applied_created: null,
    });
    expect(
      sqlite
        .prepare(
          `SELECT id, suggested_title, suggested_created FROM ai_result_revision WHERE id = 'rev-legacy'`,
        )
        .get(),
    ).toEqual({
      id: 'rev-legacy',
      suggested_title: 'Prior Title',
      suggested_created: null,
    });

    // New columns accept reads and writes and survive repeat migration idempotently
    sqlite
      .prepare(
        `UPDATE ai_processing_result
         SET suggested_created = '2024-03-15', current_created = '2024-01-01',
             pre_apply_created = '2024-01-01', applied_created = '2024-03-15'
         WHERE id = 'res-legacy'`,
      )
      .run();
    sqlite
      .prepare(
        `UPDATE ai_result_revision SET suggested_created = '2024-02-01' WHERE id = 'rev-legacy'`,
      )
      .run();

    const sigResult = tableSignature(sqlite, 'ai_processing_result');
    const sigRevision = tableSignature(sqlite, 'ai_result_revision');
    await migrateDatabase(sqlite);
    expect(tableSignature(sqlite, 'ai_processing_result')).toEqual(sigResult);
    expect(tableSignature(sqlite, 'ai_result_revision')).toEqual(sigRevision);

    expect(
      sqlite
        .prepare(
          `SELECT suggested_created, current_created, pre_apply_created, applied_created
           FROM ai_processing_result WHERE id = 'res-legacy'`,
        )
        .get(),
    ).toEqual({
      suggested_created: '2024-03-15',
      current_created: '2024-01-01',
      pre_apply_created: '2024-01-01',
      applied_created: '2024-03-15',
    });
    expect(
      sqlite
        .prepare(`SELECT suggested_created FROM ai_result_revision WHERE id = 'rev-legacy'`)
        .get(),
    ).toEqual({ suggested_created: '2024-02-01' });
  } finally {
    sqlite.close();
  }
});
