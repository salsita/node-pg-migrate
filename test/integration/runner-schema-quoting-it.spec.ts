import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { ClientConfig } from 'pg';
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

    it('creates schemas and the migrations table with quoted identifiers', async () => {
      const databaseUrl: ClientConfig = {
        host: pgContainer.getHost(),
        port: pgContainer.getPort(),
        user: pgContainer.getUsername(),
        password: pgContainer.getPassword(),
        database: pgContainer.getDatabase(),
      };
      const schemas = ['App "West"', 'tenant space'];
      const migrationsSchema = 'History "Archive"';

      await runner({
        databaseUrl,
        migrationsTable: 'pgmigrations',
        dir: 'test/cockroach',
        direction: 'up',
        count: 0,
        noLock: true,
        schema: schemas,
        createSchema: true,
        migrationsSchema,
        createMigrationsSchema: true,
      });

      const client = new pg.Client(databaseUrl);
      await client.connect();
      try {
        const result = await client.query(
          `
            SELECT table_schema
            FROM information_schema.tables
            WHERE table_schema = ANY($1::text[])
              AND table_name = 'pgmigrations'
            ORDER BY table_schema
          `,
          [[migrationsSchema]]
        );

        expect(result.rows).toEqual([{ table_schema: migrationsSchema }]);
      } finally {
        await client.end();
      }
    });
  }
);
