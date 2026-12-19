import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { runner } from '../../src';
import {
  cleanupDatabase,
  INTEGRATION_TIMEOUT,
  PG_VERSIONS,
  setupPostgresDatabase,
} from './utils';

describe.each(PG_VERSIONS)(
  'runner schema identifier quoting (PostgreSQL %s)',
  { timeout: INTEGRATION_TIMEOUT },
  (postgresVersion) => {
    let pgContainer: StartedPostgreSqlContainer;

    beforeAll(async () => {
      pgContainer = await setupPostgresDatabase(
        `postgres:${postgresVersion}-alpine`,
        `schema_quoting_pg_${postgresVersion}`
      );
    }, INTEGRATION_TIMEOUT);

    afterEach(async () => {
      if (pgContainer) {
        await cleanupDatabase(pgContainer);
      }
    });

    afterAll(async () => {
      if (pgContainer) {
        await pgContainer.stop();
      }
    });

    it.each([
      {
        migrationsSchema: 'History "Archive"',
        migrationsTable: 'pgmigrations',
        decamelize: false,
      },
      {
        migrationsSchema: "Owner's archive",
        migrationsTable: 'run "log"',
        decamelize: false,
      },
      {
        migrationsSchema: undefined,
        migrationsTable: 'runLog',
        decamelize: true,
      },
    ])(
      'applies and reverts a migration with quoted schemas %o',
      async ({ migrationsSchema, migrationsTable, decamelize }) => {
        const client = new pg.Client(pgContainer.getConnectionUri());
        const schema = ['App "West"', 'tenant, "East"'];
        const options = {
          dbClient: client,
          migrationsTable,
          dir: 'test/cockroach',
          count: 1,
          noLock: true,
          schema,
          createSchema: true,
          migrationsSchema,
          createMigrationsSchema: true,
          decamelize,
        };

        await client.connect();
        try {
          const applied = await runner({ ...options, direction: 'up' });
          expect(applied.map(({ name }) => name)).toEqual(['004_table']);
          const path = await client.query(
            'SELECT current_schemas(false)::text[] AS schemas'
          );
          expect(path.rows).toEqual([{ schemas: schema }]);

          const tables = await client.query(
            `SELECT table_schema, table_name FROM information_schema.tables
             WHERE table_name IN ($1, 't1') ORDER BY table_name COLLATE "C"`,
            [migrationsTable]
          );
          expect(tables.rows).toEqual([
            {
              table_schema: migrationsSchema ?? schema[0],
              table_name: migrationsTable,
            },
            { table_schema: schema[0], table_name: 't1' },
          ]);

          const reverted = await runner({ ...options, direction: 'down' });
          expect(reverted).toEqual(applied);
          await expect(
            runner({ ...options, direction: 'down' })
          ).resolves.toEqual([]);
        } finally {
          await client.end();
        }
      }
    );
  }
);
