import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import type { MigrationStatus } from '../../src';
import { getMigrationStatus } from '../../src';
import { INTEGRATION_TIMEOUT } from './utils';

const cockroachUrl = process.env.COCKROACH_URL ?? '';
const migrationsTable = 'status_history';

describe.runIf(cockroachUrl)(
  'migration status (CockroachDB)',
  { timeout: INTEGRATION_TIMEOUT },
  () => {
    let observer: pg.Client;
    let dir: string;
    let schema: string;

    beforeAll(async () => {
      observer = new pg.Client(cockroachUrl);
      await observer.connect();
    });

    afterAll(async () => {
      await observer?.end();
    });

    beforeEach(async () => {
      schema = `status_${randomUUID().replaceAll('-', '')}`;
      dir = await mkdtemp(join(tmpdir(), 'pgm-status-'));
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
      await observer.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    });

    function connection(source: 'api' | 'cli') {
      const url = new URL(cockroachUrl);
      url.searchParams.set('application_name', `${schema}_${source}`);
      url.searchParams.set(
        'options',
        '-c default_transaction_read_only=on -c timezone=UTC'
      );
      return url.href;
    }

    function api(migrationsSchema?: string) {
      return getMigrationStatus({
        databaseUrl: connection('api'),
        dir,
        migrationsTable,
        migrationsSchema,
        log: () => {},
      });
    }

    function cli(...args: string[]) {
      return spawnSync(
        process.execPath,
        [
          resolve('bin/node-pg-migrate.js'),
          'status',
          '-m',
          dir,
          '-t',
          migrationsTable,
          '--json',
          ...args,
        ],
        {
          encoding: 'utf8',
          env: { DATABASE_URL: connection('cli'), TZ: 'America/Sao_Paulo' },
          timeout: INTEGRATION_TIMEOUT,
        }
      );
    }

    async function expectStatus(
      expected: ReadonlyArray<MigrationStatus>,
      code: 0 | 2,
      migrationsSchema?: string
    ) {
      await expect(api(migrationsSchema)).resolves.toStrictEqual(expected);
      const args = migrationsSchema
        ? ['--migrations-schema', migrationsSchema]
        : [];
      const { status, stdout, stderr } = cli('--exit-code', ...args);
      expect(status, stderr).toBe(code);
      expect(JSON.parse(stdout)).toStrictEqual(
        expected.map(({ name, status, runOn }) =>
          runOn
            ? { name, status, runOn: runOn.toISOString() }
            : { name, status }
        )
      );
    }

    async function migration(name: string) {
      await writeFile(
        join(dir, `${name}.cjs`),
        "exports.up = exports.down = () => { throw new Error('status ran an action'); };\n"
      );
    }

    async function createHistory() {
      await observer.query(`CREATE SCHEMA ${schema}`);
      // A descending primary key exposes a missing id tie-break for equal timestamps.
      await observer.query(
        `CREATE TABLE ${schema}.${migrationsTable} (
           id SERIAL, name STRING NOT NULL, run_on TIMESTAMP NOT NULL, PRIMARY KEY (id DESC)
         )`
      );
    }

    async function history() {
      return (
        await observer.query(
          `SELECT id, name, run_on::text FROM ${schema}.${migrationsTable} ORDER BY id`
        )
      ).rows;
    }

    it('reports empty and pending sources without creating a schema or history table', async () => {
      await expectStatus([], 0);
      await migration('001_pending');
      const pending: MigrationStatus[] = [
        { name: '001_pending', status: 'pending' },
      ];
      await expectStatus(pending, 2);
      await expectStatus(pending, 2, schema);
      const { rows } = await observer.query(
        'SELECT 1 FROM pg_namespace WHERE nspname = $1 UNION ALL SELECT 1 FROM pg_tables WHERE tablename = $2',
        [schema, migrationsTable]
      );
      expect(rows).toEqual([]);
    });

    it('preserves milliseconds and breaks timestamp ties by id without taking locks', async () => {
      await migration('001_pending');
      await migration('002_present');
      await migration('004_last');
      await createHistory();
      await observer.query(
        `INSERT INTO ${schema}.${migrationsTable} VALUES
           (1, '003_removed', '2026-10-22 12:34:56.789999'),
           (2, '002_present', '2026-10-22 12:34:56.789999'),
           (3, '004_last', '2026-10-22 12:34:57.000123')`
      );
      const before = await history();
      // CockroachDB returns the first epoch in scientific notation (1.792672496789e+12).
      const runOn = new Date('2026-10-22T12:34:56.789Z');
      const expected: MigrationStatus[] = [
        { name: '003_removed', status: 'missing', runOn },
        { name: '002_present', status: 'applied', runOn },
        {
          name: '004_last',
          status: 'applied',
          runOn: new Date('2026-10-22T12:34:57.000Z'),
        },
        { name: '001_pending', status: 'pending' },
      ];
      await expectStatus(expected, 2, schema);
      expect(cli('--migrations-schema', schema)).toMatchObject({
        status: 0,
        stdout: `${JSON.stringify(expected)}\n`,
      });
      expect(await history()).toEqual(before);

      // pg_try_advisory_lock can succeed on CockroachDB without taking a lock.
      // Check the SQL the server saw for both the API and the CLI.
      const { rows } = await observer.query<{ statements: string }>(
        `SELECT string_agg(key, ' ') AS statements
         FROM crdb_internal.node_statement_statistics
         WHERE application_name IN ($1, $2) GROUP BY application_name`,
        [`${schema}_api`, `${schema}_cli`]
      );
      expect(rows).toHaveLength(2);
      for (const { statements } of rows) {
        expect(statements).toContain(migrationsTable);
        expect(statements).not.toMatch(/advisory_/i);
      }
    });

    it('distinguishes applied and missing migrations from a history location error', async () => {
      await migration('001_first');
      await createHistory();
      await observer.query(
        `INSERT INTO ${schema}.${migrationsTable} (name, run_on) VALUES ('001_first', '2026-10-22 12:34:56.123456')`
      );
      const before = await history();
      const first = {
        name: '001_first',
        runOn: new Date('2026-10-22T12:34:56.123Z'),
      };
      await expectStatus([{ ...first, status: 'applied' }], 0, schema);
      await rm(join(dir, '001_first.cjs'));
      await expectStatus([{ ...first, status: 'missing' }], 2, schema);

      await expect(api()).rejects.toThrow('Cannot determine status');
      expect(cli('--exit-code')).toMatchObject({
        status: 1,
        stdout: '',
        stderr: expect.stringContaining('Cannot determine status'),
      });
      expect(await history()).toEqual(before);
    });
  }
);
