import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MigrationMap, RunnerOptionMigrations } from '../../src';
import { runner } from '../../src';
import {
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
    }, INTEGRATION_TIMEOUT);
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
