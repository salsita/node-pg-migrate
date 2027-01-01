import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  MigrationBuilder,
  MigrationMap,
  RunnerOptionMigrations,
} from '../../src';
import { getMigrationStatus, runner } from '../../src';
import {
  INTEGRATION_SETUP_TIMEOUT,
  INTEGRATION_TIMEOUT,
  PG_VERSIONS,
  setupPostgresDatabase,
} from './utils';

describe.each(PG_VERSIONS)(
  'migration integrity (PG %s)',
  { timeout: INTEGRATION_TIMEOUT },
  (version) => {
    let container: StartedPostgreSqlContainer;
    let client: pg.Client;
    const table = '"app""data"."history entries"';

    beforeAll(async () => {
      container = await setupPostgresDatabase(`postgres:${version}-alpine`);
      client = new pg.Client(container.getConnectionUri());
      await client.connect();
    }, INTEGRATION_SETUP_TIMEOUT);
    beforeEach(async () => {
      await client.query('DROP SCHEMA IF EXISTS "app""data" CASCADE');
    });
    afterAll(async () => {
      await client?.end();
      await container?.stop();
    });

    function run(
      migrations: MigrationMap,
      options: Partial<RunnerOptionMigrations> = {}
    ) {
      return runner({
        migrations,
        dbClient: client,
        migrationsTable: 'history entries',
        schema: 'app"data',
        createSchema: true,
        direction: 'up',
        checkIntegrity: true,
        log: () => {},
        ...options,
      });
    }

    async function history() {
      return (
        await client.query<{
          id: number;
          name: string;
          applied: string;
          hash: string | null;
        }>(
          `SELECT id, name, run_on::text AS applied, migration_hash AS hash FROM ${table} ORDER BY id`
        )
      ).rows;
    }

    it('hashes and runs the same prepared commands and refuses helper drift before filtered up, down and redo', async () => {
      let value = 1;
      let calls = 0;
      const migrations: MigrationMap = {
        '001_values': () => ({
          up: (pgm) => {
            calls++;
            pgm.sql('CREATE TABLE observed (value integer)');
            pgm.sql(`INSERT INTO observed VALUES (${value})`);
          },
          down: (pgm) => {
            pgm.dropTable('observed');
          },
        }),
        '002_pending': {
          up: (pgm) => {
            pgm.sql('CREATE TABLE pending (id integer)');
          },
        },
      };
      await run(migrations, { count: 1 });
      expect(calls).toBe(1);
      const digest = createHash('sha256')
        .update(
          JSON.stringify([
            'CREATE TABLE observed (value integer);',
            'INSERT INTO observed VALUES (1);',
          ])
        )
        .digest('hex');
      const initial = await history();
      expect(initial[0].hash).toBe(`v1:sha256:compact:${digest}`);
      await run(migrations, { count: 0, pretty: true });
      expect(calls).toBe(2);

      value++;
      for (const direction of ['up', 'down', 'redo'] as const) {
        await expect(
          run(migrations, { direction, file: '002_pending' })
        ).rejects.toThrow(/mismatch.*001_values/i);
      }
      const data = await client.query('SELECT value FROM "app""data".observed');
      expect(data.rows).toEqual([{ value: 1 }]);
      expect(await history()).toEqual(initial);

      // A second connection can acquire the lock while the refused runner's client stays open.
      await expect(
        run(migrations, {
          dbClient: undefined,
          databaseUrl: container.getConnectionUri(),
          direction: 'rehash',
        })
      ).resolves.toHaveLength(1);
      await run(migrations, { direction: 'redo', singleTransaction: true });
      expect(
        (await client.query('SELECT value FROM "app""data".observed')).rows
      ).toEqual([{ value: 2 }]);
      expect((await history()).map(({ name }) => name)).toEqual([
        '001_values',
        '002_pending',
      ]);
    });

    it('connects down actions only after verification and runs standalone previews read-only', async () => {
      const reads: string[] = [];
      const migrations: MigrationMap = {
        '001_data': {
          up: (pgm) => {
            pgm.sql('CREATE TABLE data AS SELECT 7 AS value');
          },
          down: async (pgm) => {
            const [{ value, mode }] = await pgm.db.select(
              "SELECT value, current_setting('transaction_read_only') AS mode FROM data"
            );
            reads.push(mode);
            const locks = await pgm.db.select(
              "SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'"
            );
            expect(locks).toHaveLength(mode === 'on' ? 0 : 1);
            if (value === 7) {
              pgm.dropTable('data');
            }
          },
        },
      };
      await run(migrations);
      const initial = await history();
      await run(migrations, { direction: 'redo', dryRun: true });
      expect(reads).toEqual(['on']);
      expect(await history()).toEqual(initial);
      await run(migrations, { direction: 'redo', singleTransaction: true });
      expect(reads).toEqual(['on', 'off']);
      expect((await history())[0].hash).toBe(initial[0].hash);
      await run(migrations, { direction: 'down' });
      expect(reads).toEqual(['on', 'off', 'off']);
      expect(await history()).toEqual([]);
    });

    it('protects the caller and rejects direct writes during checked down and redo previews', async () => {
      const up = (pgm: MigrationBuilder) => {
        pgm.sql('CREATE TABLE data AS SELECT 1 AS value');
      };
      const migrations: MigrationMap = {
        '001_values': {
          up,
          down: async (pgm) => {
            await pgm.db.query('UPDATE data SET value = 2');
          },
        },
      };
      await run(migrations);
      const initial = await history();
      await expect(
        run(migrations, { direction: 'down', dryRun: true })
      ).rejects.toThrow(/read-only transaction/);
      await client.query('BEGIN');
      try {
        await client.query('SET LOCAL search_path TO pg_catalog');
        await client.query('CREATE TEMP TABLE caller_data (value integer)');
        await client.query('INSERT INTO caller_data VALUES (7)');
        for (const direction of ['down', 'redo'] as const) {
          await expect(
            run(migrations, { direction, dryRun: true })
          ).rejects.toThrow(/pgm\.db.*caller/i);
          expect((await client.query('SHOW search_path')).rows).toEqual([
            { search_path: 'pg_catalog' },
          ]);
          expect(
            (await client.query('SELECT * FROM caller_data')).rows
          ).toEqual([{ value: 7 }]);
        }
        const queued: MigrationMap = {
          '001_values': {
            up,
            down: (pgm) => {
              pgm.dropTable('data');
            },
          },
        };
        await run(queued, { direction: 'redo', dryRun: true });
        expect(await history()).toEqual(initial);
        expect(
          (await client.query('SELECT value FROM "app""data".data')).rows
        ).toEqual([{ value: 1 }]);
        await client.query('INSERT INTO caller_data VALUES (8)');
      } finally {
        await client.query('ROLLBACK');
      }
      expect(await history()).toEqual(initial);
      expect(
        (
          await client.query(
            "SELECT to_regclass('pg_temp.caller_data') AS name"
          )
        ).rows
      ).toEqual([{ name: null }]);
    });

    it('warns on an unchecked insert, then requires explicit recovery of the missing hash', async () => {
      const messages: string[] = [];
      const log = (message: string) => {
        messages.push(message);
      };
      const migrations: MigrationMap = {
        '001_first': {
          up: (pgm) => {
            pgm.sql('SELECT 1');
          },
        },
        '002_second': {
          up: (pgm) => {
            pgm.sql('SELECT 2');
          },
        },
      };
      await run(migrations, { count: 1 });
      const [first] = await history();
      const unchecked = { checkIntegrity: false, log };
      await run(migrations, { ...unchecked, dryRun: true });
      expect(messages.join('\n')).not.toContain('rehash');
      await run(migrations, unchecked);
      expect(messages.join('\n')).toMatch(
        /002_second.*migration_hash.*rehash --dry-run/
      );
      const recorded = await history();
      expect(recorded[0]).toEqual(first);
      expect(recorded[1].hash).toBeNull();
      await expect(run(migrations)).rejects.toThrow(
        /Missing integrity hash.*002_second/
      );
      await run(migrations, { direction: 'rehash', dryRun: true, log });
      expect(messages.join('\n')).toContain('Missing hash: 002_second');
      expect(await history()).toEqual(recorded);
      await run(migrations, { direction: 'rehash' });
      await expect(run(migrations)).resolves.toEqual([]);
      expect((await history())[0]).toEqual(first);

      messages.length = 0;
      await run(migrations, { ...unchecked, direction: 'redo', fake: true });
      expect(
        messages.filter((message) => message.includes('rehash --dry-run'))
      ).toEqual([expect.stringMatching(/002_second.*migration_hash/)]);
      expect((await history())[1].hash).toBeNull();
    });

    it('allows unchecked writes with restricted catalog and hash column access', async () => {
      await run({}, { count: 0 });
      await client.query('BEGIN');
      try {
        await client.query(`
          CREATE ROLE limited_writer;
          GRANT USAGE ON SCHEMA "app""data" TO limited_writer;
          GRANT SELECT (id, name, run_on), INSERT (name, run_on) ON ${table} TO limited_writer;
          GRANT USAGE ON ALL SEQUENCES IN SCHEMA "app""data" TO limited_writer;
          SET LOCAL ROLE limited_writer;
        `);
        const messages: string[] = [];
        const unchecked = {
          checkIntegrity: false,
          createSchema: false,
          fake: true,
          log: (message: string) => {
            messages.push(message);
          },
        };
        const actions = { up: () => {} };
        await run({ '001_first': actions }, unchecked);
        expect(messages.join('\n')).toMatch(/001_first.*migration_hash/);
        await client.query(`
          RESET ROLE;
          REVOKE SELECT ON pg_catalog.pg_attribute FROM PUBLIC;
          SET LOCAL ROLE limited_writer;
        `);
        messages.length = 0;
        await run({ '001_first': actions, '002_second': actions }, unchecked);
        expect(messages.join('\n')).not.toContain('rehash');
        await client.query('RESET ROLE');
        expect(await history()).toMatchObject([
          { name: '001_first', hash: null },
          { name: '002_second', hash: null },
        ]);
      } finally {
        await client.query('ROLLBACK');
      }
      expect(await history()).toEqual([]);
    });

    it('uses the same history order for status, unchecked and checked rollback after a backwards clock jump', async () => {
      const migrations: MigrationMap = {
        '001_first': {
          up: (pgm) => {
            pgm.createTable('first', { id: 'id' });
          },
        },
        '002_second': {
          up: (pgm) => {
            pgm.createTable('second', { id: 'id' });
          },
        },
      };
      await run(migrations);
      await client.query(`UPDATE ${table} AS later
        SET run_on = earlier.run_on - INTERVAL '1 microsecond'
        FROM ${table} AS earlier
        WHERE earlier.name = '001_first' AND later.name = '002_second'`);
      const status = await getMigrationStatus({
        dbClient: client,
        migrations,
        migrationsTable: 'history entries',
        migrationsSchema: 'app"data',
        log: () => {},
      });
      expect(status.map(({ name }) => name)).toEqual([
        '001_first',
        '002_second',
      ]);
      const before = await history();
      for (const checkIntegrity of [false, true]) {
        const reverted = await run(migrations, {
          direction: 'down',
          count: 1,
          dryRun: true,
          checkOrder: false,
          checkIntegrity,
        });
        expect(reverted.map(({ name }) => name)).toEqual(['002_second']);
      }
      expect(await history()).toEqual(before);
    });

    it('preserves legacy records and replaces all references atomically even without singleTransaction', async () => {
      const migrations: MigrationMap = {
        '001_one': {
          up: (pgm) => {
            pgm.sql('SELECT 1');
          },
        },
        '002_two': {
          up: (pgm) => {
            pgm.sql('SELECT 2');
          },
        },
      };
      await run(migrations, { checkIntegrity: false });
      const getLegacy = async () =>
        (
          await client.query(
            `SELECT id, name, run_on::text FROM ${table} ORDER BY id`
          )
        ).rows;
      const original = await getLegacy();
      await expect(run(migrations)).rejects.toThrow(/missing integrity hash/i);
      await expect(
        run(migrations, { direction: 'rehash', dryRun: true })
      ).resolves.toHaveLength(2);
      expect(
        (
          await client.query(
            "SELECT 1 FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name='migration_hash'",
            ['app"data', 'history entries']
          )
        ).rows
      ).toEqual([]);
      await run(migrations, { direction: 'rehash' });
      const before = await history();
      expect(before).toHaveLength(2);
      expect(await getLegacy()).toEqual(original);
      await client.query(
        `ALTER TABLE ${table} ADD CHECK (name <> '002_two' OR migration_hash = '${before[1].hash}')`
      );
      const changed: MigrationMap = {
        '001_one': {
          up: (pgm) => {
            pgm.sql('SELECT 3');
          },
        },
        '002_two': {
          up: (pgm) => {
            pgm.sql('SELECT 4');
          },
        },
      };
      await expect(run(changed, { direction: 'rehash' })).rejects.toMatchObject(
        { code: '23514' }
      );
      expect(await history()).toEqual(before);
      await expect(run(migrations)).resolves.toEqual([]);
    });

    it('rolls back a suppressed hash update without ending its caller’s transaction', async () => {
      const migrations: MigrationMap = {
        '001_one': {
          up: (pgm) => {
            pgm.sql('SELECT 1');
          },
        },
        '002_two': {
          up: (pgm) => {
            pgm.sql('SELECT 2');
          },
        },
      };
      await run(migrations, { checkIntegrity: false });
      await client.query('BEGIN');
      try {
        // Preview and adoption must preserve work that precedes the call.
        await client.query('CREATE TEMP TABLE caller_work (value int)');
        await run(migrations, { direction: 'rehash', dryRun: true });
        await run(migrations, { direction: 'rehash' });
        const initial = await history();
        await run(migrations, { dryRun: true });
        await client.query(`CREATE FUNCTION pg_temp.skip_second() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN
          IF OLD.name = '002_two' THEN RETURN NULL; END IF; RETURN NEW; END $$`);
        await client.query(`CREATE TRIGGER skip_second BEFORE UPDATE ON ${table}
          FOR EACH ROW EXECUTE FUNCTION pg_temp.skip_second()`);
        migrations['001_one'] = {
          up: (pgm) => {
            pgm.sql('SELECT 3');
          },
        };
        await expect(run(migrations, { direction: 'rehash' })).rejects.toThrow(
          'Could not store every requested migration hash'
        );
        expect(await history()).toEqual(initial);
        await client.query('INSERT INTO caller_work VALUES (1)');
      } finally {
        await client.query('ROLLBACK');
      }
      expect(
        (
          await client.query(
            "SELECT to_regclass('pg_temp.caller_work') AS name"
          )
        ).rows
      ).toEqual([{ name: null }]);
      await expect(run(migrations)).rejects.toThrow('Missing integrity hash');
    });

    it('prevents direct database access even if an action swallows the error, and rolls back an interrupted shared run', async () => {
      const migrations: MigrationMap = {
        '001_ok': {
          up: (pgm) => {
            pgm.createTable('work', { id: 'integer' });
          },
        },
        '002_direct': {
          up: async (pgm) => {
            try {
              await pgm.db.query('CREATE TABLE leaked (id integer)');
            } catch {
              /* ignored by migration */
            }
            pgm.sql('SELECT 2');
          },
        },
      };
      await expect(
        run(migrations, { singleTransaction: true })
      ).rejects.toThrow(/002_direct.*pgm.db/);
      expect(await history()).toEqual([]);
      expect(
        (
          await client.query(
            'SELECT tablename FROM pg_tables WHERE schemaname = $1',
            ['app"data']
          )
        ).rows
      ).toEqual([{ tablename: 'history entries' }]);
      await run(migrations, { checkIntegrity: false });
      await expect(run(migrations, { direction: 'rehash' })).rejects.toThrow(
        /002_direct.*pgm.db/
      );
      expect((await history()).map(({ hash }) => hash)).toEqual([null, null]);
    });
  }
);
