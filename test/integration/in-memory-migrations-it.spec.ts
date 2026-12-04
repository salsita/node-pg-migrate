import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type {
  MigrationBuilderActions,
  MigrationMap,
  MigrationModule,
  RunnerOption,
  RunnerOptionMigrations,
} from '../../src';
import { getMigrationStatus, PG_MIGRATE_LOCK_ID, runner } from '../../src';
import {
  cleanupDatabase,
  INTEGRATION_TIMEOUT,
  PG_VERSIONS,
  setupPostgresDatabase,
} from './utils';

describe.each(PG_VERSIONS)(
  'in-memory migrations (PG %s)',
  { timeout: INTEGRATION_TIMEOUT },
  (version) => {
    let container: StartedPostgreSqlContainer;
    let client: pg.Client;

    beforeAll(async () => {
      container = await setupPostgresDatabase(
        `postgres:${version}-alpine`,
        'memory_migrations'
      );
      client = new pg.Client(container.getConnectionUri());
      await client.connect();
    }, INTEGRATION_TIMEOUT);

    afterAll(async () => {
      if (client) {
        await client.end();
      }
      if (container) {
        await container.stop();
      }
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await cleanupDatabase(container);
    });

    function migrate(
      migrations: MigrationMap,
      options: Partial<RunnerOptionMigrations> = {}
    ): Promise<Awaited<ReturnType<typeof runner>>> {
      return runner({
        databaseUrl: container.getConnectionUri(),
        migrations,
        migrationsSchema: 'public',
        migrationsTable: 'pgmigrations',
        direction: 'up',
        log: () => {},
        ...options,
      });
    }

    async function history(): Promise<string[]> {
      return (
        await client.query<{ name: string }>(
          'SELECT name FROM public.pgmigrations ORDER BY id'
        )
      ).rows.map(({ name }) => name);
    }

    async function tables(schema = 'public'): Promise<string[]> {
      return (
        await client.query<{ tablename: string }>(
          'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
          [schema]
        )
      ).rows.map(({ tablename }) => tablename);
    }

    function tableMigrations(): MigrationMap {
      return {
        'bundled/002_items.js': () => ({
          up: (pgm) => {
            pgm.createTable('items', { id: 'record_id' });
          },
        }),
        'bundled/001_users.js': {
          shorthands: { record_id: { type: 'integer', notNull: true } },
          up: (pgm) => {
            pgm.createTable('users', { id: 'record_id' });
          },
        },
      };
    }

    async function expectLockReleased(): Promise<void> {
      const result = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [PG_MIGRATE_LOCK_ID]
      );
      try {
        expect(result.rows).toEqual([{ acquired: true }]);
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [
          PG_MIGRATE_LOCK_ID,
        ]);
      }
    }

    it('applies sorted maps with cumulative shorthands and inferred down actions', async () => {
      const migrations = tableMigrations();

      const applied = await migrate(migrations);
      expect(applied.map(({ name }) => name)).toEqual([
        '001_users',
        '002_items',
      ]);
      expect(await history()).toEqual(['001_users', '002_items']);
      expect(await tables()).toEqual(['items', 'pgmigrations', 'users']);
      expect(await migrate(migrations)).toEqual([]);

      const reverted = await migrate(migrations, {
        direction: 'down',
        count: Number.POSITIVE_INFINITY,
      });
      expect(reverted.map(({ name }) => name)).toEqual([
        '002_items',
        '001_users',
      ]);
      expect(await history()).toEqual([]);
      expect(await tables()).toEqual(['pgmigrations']);
    });

    it('accepts applied migrations after a backwards clock jump', async () => {
      const migrations = tableMigrations();
      await migrate(migrations);

      const { rowCount } = await client.query(
        `UPDATE public.pgmigrations AS later
         SET run_on = earlier.run_on - INTERVAL '1 microsecond'
         FROM public.pgmigrations AS earlier
         WHERE earlier.name = $1 AND later.name = $2`,
        ['001_users', '002_items']
      );
      expect(rowCount).toBe(1);

      await expect(migrate(migrations)).resolves.toEqual([]);

      const status = await getMigrationStatus({
        databaseUrl: container.getConnectionUri(),
        migrations,
        migrationsSchema: 'public',
        migrationsTable: 'pgmigrations',
        log: () => {},
      });
      expect(status.map(({ name }) => name)).toEqual([
        '001_users',
        '002_items',
      ]);

      const reverted = await migrate(migrations, {
        direction: 'down',
        count: 1,
      });
      expect(reverted.map(({ name }) => name)).toEqual(['002_items']);
      expect(await history()).toEqual(['001_users']);
    });

    it('accepts a quoted identity history during a dry run', async () => {
      await client.query(`
        CREATE SCHEMA "History""Schema";
        CREATE TABLE "History""Schema"."History""Table" (
          id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
          name varchar(255) NOT NULL,
          run_on timestamp NOT NULL
        );
        INSERT INTO "History""Schema"."History""Table" (name, run_on) VALUES
          ('001_users', TIMESTAMP '2026-10-22 12:34:56'),
          ('002_items', TIMESTAMP '2026-10-22 12:34:55.999999');
      `);

      await expect(
        migrate(tableMigrations(), {
          migrationsSchema: 'History"Schema',
          migrationsTable: 'History"Table',
          decamelize: true,
          dryRun: true,
        })
      ).resolves.toEqual([]);
    });

    it('uses the existing count, timestamp and file filters', async () => {
      const migrations = tableMigrations();
      await migrate(migrations, { count: 1 });
      expect(await history()).toEqual(['001_users']);
      await migrate(migrations, { file: '002_items' });
      expect(await history()).toEqual(['001_users', '002_items']);
      await migrate(migrations, {
        direction: 'down',
        timestamp: true,
        count: 2,
      });
      expect(await history()).toEqual(['001_users']);
      expect(await tables()).toEqual(['pgmigrations', 'users']);
    });

    it('uses literal application and history schemas for up, redo and down', async () => {
      const schema = 'Vendas "São Paulo".北';
      const migrationsSchema = 'Histórico, "EU"';
      const options = {
        dbClient: client,
        migrations: tableMigrations(),
        migrationsTable: 'pgmigrations',
        schema: [schema, 'public'],
        createSchema: true,
        migrationsSchema,
        createMigrationsSchema: true,
        log: () => {},
      };
      const searchPath = async () =>
        (await client.query<{ search_path: string }>('SHOW search_path'))
          .rows[0].search_path;
      const before = await searchPath();

      await runner({ ...options, direction: 'up' });
      expect(await searchPath()).toBe(before);
      expect(await tables(schema)).toEqual(['items', 'users']);
      expect(await tables(migrationsSchema)).toEqual(['pgmigrations']);

      const redone = await runner({ ...options, direction: 'redo', count: 1 });
      expect(redone.map(({ name }) => name)).toEqual([
        '002_items',
        '002_items',
      ]);
      expect(await searchPath()).toBe(before);
      expect(await tables(schema)).toEqual(['items', 'users']);

      await runner({
        ...options,
        direction: 'down',
        count: Number.POSITIVE_INFINITY,
      });
      expect(await searchPath()).toBe(before);
      expect(await tables(schema)).toEqual([]);
      expect(await tables(migrationsSchema)).toEqual(['pgmigrations']);
    });

    it('accepts quoted schema names in a dry run without creating them', async () => {
      const schema = 'Vendas "São Paulo".北';
      const migrationsSchema = 'Histórico, "EU"';
      await migrate(tableMigrations(), {
        schema: [schema, 'public'],
        migrationsSchema,
        createSchema: true,
        createMigrationsSchema: true,
        dryRun: true,
      });
      const schemas = await client.query(
        'SELECT nspname FROM pg_namespace WHERE nspname = ANY($1::text[])',
        [[schema, migrationsSchema]]
      );
      expect(schemas.rows).toEqual([]);
    });

    it('leaves the search_path of a supplied client as it was', async () => {
      const searchPath = async () =>
        (await client.query<{ search_path: string }>('SHOW search_path'))
          .rows[0].search_path;
      const run = (migrations: MigrationMap) =>
        runner({
          dbClient: client,
          migrations,
          schema: 'app',
          createSchema: true,
          migrationsSchema: 'public',
          migrationsTable: 'pgmigrations',
          direction: 'up',
          log: () => {},
        });
      const before = await searchPath();

      await run(tableMigrations());
      expect(await searchPath()).toBe(before);

      await expect(
        run({
          ...tableMigrations(),
          '003_fails': {
            up: (pgm) => {
              pgm.sql('SELECT 1/0');
            },
          },
        })
      ).rejects.toThrow('division by zero');
      expect(await searchPath()).toBe(before);

      await run({
        ...tableMigrations(),
        '003_changes_path': {
          up: (pgm) => {
            pgm.sql('SET search_path TO pg_catalog');
          },
        },
      });
      expect(await searchPath()).toBe(before);

      await client.query('DROP SCHEMA app CASCADE');
    });

    const expectSuccess = (run: Promise<unknown>) =>
      expect(run).resolves.toBeDefined();
    const expectDivisionByZero = (run: Promise<unknown>) =>
      expect(run).rejects.toThrow('division by zero');

    it.each([
      ['empty', expectSuccess],
      ['success', expectSuccess],
      ['failure', expectDivisionByZero],
      ['dry run', expectSuccess],
    ] as const)(
      'restores search_path despite a session transaction probe set to on (%s)',
      async (outcome, assertOutcome) => {
        const searchPath = async () =>
          (await client.query<{ search_path: string }>('SHOW search_path'))
            .rows[0].search_path;
        const before = await searchPath();
        await client.query(
          "SELECT set_config('node_pg_migrate.in_transaction', 'on', false)"
        );
        try {
          const run = runner({
            dbClient: client,
            migrations:
              outcome === 'empty'
                ? {}
                : {
                    '001_probe': {
                      up: (pgm) => {
                        if (outcome === 'failure') {
                          pgm.sql('SELECT 1/0');
                        } else {
                          pgm.createTable('probe_table', { id: 'integer' });
                        }
                      },
                    },
                  },
            schema: 'app',
            createSchema: true,
            migrationsSchema: 'public',
            migrationsTable: 'pgmigrations',
            direction: 'up',
            dryRun: outcome === 'dry run',
            log: () => {},
          });

          await assertOutcome(run);

          expect(await searchPath()).toBe(before);
          const { rows } = await client.query<{ setting: string }>(
            "SELECT current_setting('node_pg_migrate.in_transaction') AS setting"
          );
          expect(rows).toEqual([{ setting: 'on' }]);
        } finally {
          await client.query("SELECT set_config('search_path', $1, false)", [
            before,
          ]);
          await client.query('RESET node_pg_migrate.in_transaction');
        }
      }
    );

    it('does not keep the local search_path of a caller when it refuses to run', async () => {
      const searchPath = async () =>
        (await client.query<{ search_path: string }>('SHOW search_path'))
          .rows[0].search_path;
      const before = await searchPath();
      const holder = new pg.Client(container.getConnectionUri());
      await holder.connect();
      try {
        await holder.query('SELECT pg_advisory_lock($1)', [PG_MIGRATE_LOCK_ID]);
        await client.query('BEGIN');
        await client.query('SET LOCAL search_path TO local_tenant, public');

        await expect(
          runner({
            dbClient: client,
            migrations: tableMigrations(),
            schema: 'app',
            migrationsSchema: 'public',
            migrationsTable: 'pgmigrations',
            direction: 'up',
            log: () => {},
          })
        ).rejects.toThrow('Another migration is already running');

        await client.query('COMMIT');
        expect(await searchPath()).toBe(before);
      } finally {
        await holder.end();
      }
    });

    it('does not keep the local search_path of a caller when its transaction is rolled back', async () => {
      const searchPath = async () =>
        (await client.query<{ search_path: string }>('SHOW search_path'))
          .rows[0].search_path;
      const run = (options: Partial<RunnerOptionMigrations>) =>
        runner({
          dbClient: client,
          migrations: tableMigrations(),
          schema: 'app',
          migrationsSchema: 'public',
          migrationsTable: 'pgmigrations',
          direction: 'up',
          log: () => {},
          ...options,
        });

      // The last one is the path the runner itself sets.
      for (const sessionPath of ['DEFAULT', 'tenant, public', '"app"']) {
        await client.query(`SET search_path TO ${sessionPath}`);
        const before = await searchPath();

        await client.query('BEGIN');
        await client.query('SET LOCAL search_path TO local_tenant, public');
        await expect(
          run({
            migrations: {
              '001_fails': {
                up: (pgm) => {
                  pgm.sql('SELECT 1/0');
                },
              },
            },
          })
        ).rejects.toThrow('division by zero');
        expect(await searchPath()).toBe(before);
        await client.query('ROLLBACK');
        expect(await searchPath()).toBe(before);

        await client.query('BEGIN');
        await client.query('SET LOCAL search_path TO local_tenant, public');
        await run({ dryRun: true });
        expect(await searchPath()).toBe(before);
        await client.query('ROLLBACK');
        expect(await searchPath()).toBe(before);
      }

      await client.query('SET search_path TO DEFAULT');
      expect(await tables()).toEqual([]);
    });

    it('does not keep the local search_path of a caller when the run commits its transaction', async () => {
      const searchPath = async () =>
        (await client.query<{ search_path: string }>('SHOW search_path'))
          .rows[0].search_path;

      await client.query('BEGIN');
      await client.query('SET LOCAL search_path TO local_tenant, public');
      await runner({
        dbClient: client,
        migrations: tableMigrations(),
        schema: 'app',
        createSchema: true,
        migrationsSchema: 'public',
        migrationsTable: 'pgmigrations',
        direction: 'up',
        log: () => {},
      });
      expect(await history()).toEqual(['001_users', '002_items']);
      expect(await searchPath()).not.toContain('local_tenant');

      await client.query('SET search_path TO DEFAULT');
      await client.query('DROP SCHEMA app CASCADE');
    });

    it('checks ordering against the same history names as file migrations', async () => {
      const migrations = tableMigrations();
      await migrate(migrations, { file: '002_items' });

      await expect(migrate(migrations)).rejects.toThrow(
        'Not run migration 001_users is preceding already run migration 002_items'
      );
      expect(await history()).toEqual(['002_items']);
      expect(await tables()).toEqual(['items', 'pgmigrations']);
      await expectLockReleased();
    });

    it('reloads factories for both redo phases and reuses an external client', async () => {
      const actions: MigrationBuilderActions = {
        up: (pgm) => {
          pgm.createTable('items', { id: 'integer' });
        },
      };
      const factory = vi.fn(() => Promise.resolve(actions));
      const migrations = { '001_items': factory };
      await migrate(migrations);
      expect(await migrate(migrations)).toEqual([]);
      expect(factory).toHaveBeenCalledTimes(2);
      const end = vi.spyOn(client, 'end');
      const options: RunnerOption = {
        dbClient: client,
        migrations,
        migrationsSchema: 'public',
        migrationsTable: 'pgmigrations',
        direction: 'redo',
        singleTransaction: true,
        log: () => {},
      };

      const result = await runner(options);

      expect(result.map(({ name }) => name)).toEqual([
        '001_items',
        '001_items',
      ]);
      expect(factory).toHaveBeenCalledTimes(4);
      expect(end).not.toHaveBeenCalled();
      expect(await history()).toEqual(['001_items']);
      expect(await tables()).toEqual(['items', 'pgmigrations']);
    });

    it('accepts an empty bundled map as an empty migration set', async () => {
      expect(await migrate({})).toEqual([]);
      expect(await history()).toEqual([]);
      expect(await tables()).toEqual(['pgmigrations']);
    });

    it.each(['direct', 'factory'])(
      'applies and reverses a %s default-only module after an earlier migration',
      async (source) => {
        const actions: MigrationBuilderActions & { tableName: string } = {
          tableName: 'items',
          up(pgm) {
            pgm.createTable(this.tableName, { id: 'integer' });
          },
        };
        const namespace: MigrationModule = { default: actions };
        const migrations: MigrationMap = {
          '001_users': {
            up: (pgm) => {
              pgm.createTable('users', { id: 'integer' });
            },
          },
          '002_items.mjs':
            source === 'direct' ? namespace : () => Promise.resolve(namespace),
        };

        const applied = await migrate(migrations);
        expect(applied.map(({ path }) => path)).toEqual([
          '001_users',
          '002_items.mjs',
        ]);
        expect(await history()).toEqual(['001_users', '002_items']);
        expect(await tables()).toEqual(['items', 'pgmigrations', 'users']);

        await migrate(migrations, {
          direction: 'down',
          count: Number.POSITIVE_INFINITY,
        });
        expect(await history()).toEqual([]);
        expect(await tables()).toEqual(['pgmigrations']);
      }
    );

    it('fakes both directions without executing the supplied actions', async () => {
      const action = vi.fn(() => {
        throw new Error('must not execute');
      });
      const migrations: MigrationMap = {
        '001_fake': { up: action, down: action },
      };

      await migrate(migrations, { fake: true });
      expect(await history()).toEqual(['001_fake']);
      await migrate(migrations, { fake: true, direction: 'down' });
      expect(await history()).toEqual([]);
      expect(await tables()).toEqual(['pgmigrations']);
      expect(action).not.toHaveBeenCalled();
    });

    it('cleans up a rejecting factory without creating history or applying earlier actions', async () => {
      const action = vi.fn(() => {});
      const failure = new Error('factory failed');
      const migrations: MigrationMap = {
        '001_loaded': { up: action },
        '002_failed': () => Promise.reject(failure),
      };

      await expect(migrate(migrations)).rejects.toMatchObject({
        message: 'Error loading migrations: factory failed',
        cause: failure,
      });
      expect(action).not.toHaveBeenCalled();
      expect(await tables()).toEqual([]);
      await expectLockReleased();
      await migrate(tableMigrations());
      expect(await history()).toEqual(['001_users', '002_items']);
    });

    it('rejects a malformed factory result before committing earlier migrations', async () => {
      const action = vi.fn(() => {});
      const migrations: MigrationMap = {
        '001_loaded': { up: action },
        '002_typo': () =>
          Promise.resolve({ upp: () => {} } as unknown as MigrationModule),
      };

      await expect(migrate(migrations)).rejects.toThrow(
        'Error loading migrations: Migration factory 002_typo must return migration actions'
      );
      expect(action).not.toHaveBeenCalled();
      expect(await tables()).toEqual([]);
      await expectLockReleased();
    });

    it('rolls back shared redo when a factory fails during reapplication', async () => {
      const migrations = tableMigrations();
      await migrate(migrations);
      await client.query('INSERT INTO items (id) VALUES (42)');
      const before = (
        await client.query('SELECT * FROM pgmigrations ORDER BY id')
      ).rows;
      let loads = 0;
      const factory: MigrationMap = {
        ...migrations,
        'bundled/002_items.js': () => {
          loads += 1;
          if (loads === 2) {
            throw new Error('reload failed');
          }
          return {
            up: (pgm) => {
              pgm.createTable('items', { id: 'integer' });
            },
          };
        },
      };

      await expect(
        migrate(factory, { direction: 'redo', singleTransaction: true })
      ).rejects.toThrow('Error loading migrations: reload failed');

      expect((await client.query('SELECT id FROM items')).rows).toEqual([
        { id: 42 },
      ]);
      expect(
        (await client.query('SELECT * FROM pgmigrations ORDER BY id')).rows
      ).toEqual(before);
      await expectLockReleased();
    });

    it.each([false, true])(
      'leaves a fresh database unchanged on dry run with fake: %s',
      async (fake) => {
        const query = vi.spyOn(client, 'query');
        const options: RunnerOption = {
          dbClient: client,
          migrations: tableMigrations(),
          migrationsTable: 'pgmigrations',
          direction: 'up',
          createMigrationsSchema: true,
          migrationsSchema: 'preview',
          dryRun: true,
          fake,
          log: () => {},
        };

        await runner(options);

        const statements = query.mock.calls.map(([statement]) => statement);
        expect(statements).toContain('SET TRANSACTION READ ONLY');
        expect(statements).toContain('ROLLBACK');
        expect(statements.some((sql) => sql.includes('advisory'))).toBe(false);
        expect(await tables()).toEqual([]);
        expect(
          (
            await client.query(
              "SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'preview'"
            )
          ).rows
        ).toEqual([]);
      }
    );

    it('preserves existing data and history during dry redo', async () => {
      const migrations = tableMigrations();
      await migrate(migrations);
      await client.query('INSERT INTO items (id) VALUES (42)');
      const before = (
        await client.query('SELECT * FROM pgmigrations ORDER BY id')
      ).rows;

      const result = await migrate(migrations, {
        direction: 'redo',
        dryRun: true,
      });

      expect(result.map(({ name }) => name)).toEqual([
        '002_items',
        '002_items',
      ]);
      expect((await client.query('SELECT id FROM items')).rows).toEqual([
        { id: 42 },
      ]);
      expect(
        (await client.query('SELECT * FROM pgmigrations ORDER BY id')).rows
      ).toEqual(before);
    });

    it('rejects direct database writes inside a dry-run action', async () => {
      const migrations: MigrationMap = {
        '001_write': {
          up: async (pgm) => {
            await pgm.db.query('CREATE TABLE escaped (id integer)');
          },
        },
      };

      await expect(migrate(migrations, { dryRun: true })).rejects.toThrow(
        'This migration writes to the database directly'
      );
      expect(await tables()).toEqual([]);
    });
  }
);
