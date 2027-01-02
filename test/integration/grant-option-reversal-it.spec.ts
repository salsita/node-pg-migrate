import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { runner } from '../../src';
import {
  INTEGRATION_SETUP_TIMEOUT,
  INTEGRATION_TIMEOUT,
  PG_VERSIONS,
  setupPostgresDatabase,
} from './utils';

const migrationName = '1000000000000_grant_option';

const grantCases = [
  {
    method: 'grantOnTables',
    otherGrantor: `
      GRANT USAGE ON SCHEMA grant_option TO issuer;
      GRANT SELECT ON grant_option.selected TO issuer WITH GRANT OPTION;
      SET ROLE issuer;
      GRANT SELECT ON grant_option.selected TO grantee WITH GRANT OPTION;
      RESET ROLE
    `,
    existing:
      'GRANT SELECT ON grant_option.selected TO grantee WITH GRANT OPTION',
    grant: (withOption: boolean) =>
      `pgm.grantOnTables({
        tables: { schema: 'grant_option', name: 'selected' }, privileges: 'SELECT',
        roles: 'grantee', withGrantOption: ${withOption}, onlyGrantOption: true
      })`,
    held: `has_table_privilege('grantee', 'grant_option.selected', 'SELECT')`,
    option: `has_table_privilege('grantee', 'grant_option.selected', 'SELECT WITH GRANT OPTION')`,
  },
  {
    method: 'grantOnSequences',
    otherGrantor: `
      GRANT USAGE ON SCHEMA grant_option TO issuer;
      GRANT USAGE ON SEQUENCE grant_option.numbers TO issuer WITH GRANT OPTION;
      SET ROLE issuer;
      GRANT USAGE ON SEQUENCE grant_option.numbers TO grantee WITH GRANT OPTION;
      RESET ROLE
    `,
    existing:
      'GRANT USAGE ON SEQUENCE grant_option.numbers TO grantee WITH GRANT OPTION',
    grant: (withOption: boolean) =>
      `pgm.grantOnSequences({
        sequences: { schema: 'grant_option', name: 'numbers' }, privileges: 'USAGE',
        roles: 'grantee', withGrantOption: ${withOption}, onlyGrantOption: true
      })`,
    held: `has_sequence_privilege('grantee', 'grant_option.numbers', 'USAGE')`,
    option: `has_sequence_privilege('grantee', 'grant_option.numbers', 'USAGE WITH GRANT OPTION')`,
  },
  {
    method: 'grantOnSchemas',
    otherGrantor: `
      GRANT USAGE ON SCHEMA granted TO issuer WITH GRANT OPTION;
      SET ROLE issuer;
      GRANT USAGE ON SCHEMA granted TO grantee WITH GRANT OPTION;
      RESET ROLE
    `,
    existing: 'GRANT USAGE ON SCHEMA granted TO grantee WITH GRANT OPTION',
    grant: (withOption: boolean) =>
      `pgm.grantOnSchemas({
        schemas: 'granted', privileges: 'USAGE',
        roles: 'grantee', withGrantOption: ${withOption}, onlyGrantOption: true
      })`,
    held: `has_schema_privilege('grantee', 'granted', 'USAGE')`,
    option: `has_schema_privilege('grantee', 'granted', 'USAGE WITH GRANT OPTION')`,
  },
  {
    method: 'grantRoles',
    otherGrantor: `
      GRANT parent TO issuer WITH ADMIN OPTION;
      SET ROLE issuer;
      GRANT parent TO grantee WITH ADMIN OPTION;
      RESET ROLE
    `,
    existing: 'GRANT parent TO grantee WITH ADMIN OPTION',
    grant: (withOption: boolean) =>
      `pgm.grantRoles('parent', 'grantee', {
        withAdminOption: ${withOption}, onlyAdminOption: true
      })`,
    held: `pg_has_role('grantee', 'parent', 'MEMBER')`,
    option: `pg_has_role('grantee', 'parent', 'MEMBER WITH ADMIN OPTION')`,
  },
];

describe.each(PG_VERSIONS)(
  'automatic reversal of only the grant or admin option (PG %s)',
  { timeout: INTEGRATION_TIMEOUT },
  (version) => {
    let container: StartedPostgreSqlContainer;
    let client: pg.Client;
    let dir: string;

    beforeAll(async () => {
      container = await setupPostgresDatabase(
        `postgres:${version}-alpine`,
        'grant_option'
      );
      client = new pg.Client(container.getConnectionUri());
      await client.connect();
    }, INTEGRATION_SETUP_TIMEOUT);

    afterAll(async () => {
      try {
        if (client) {
          await client.end();
        }
      } finally {
        if (container) {
          await container.stop();
        }
      }
    });

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'pgm-grant-option-'));
      await client.query(`
        CREATE ROLE grantee;
        CREATE ROLE issuer;
        CREATE ROLE colleague;
        CREATE ROLE parent;
        CREATE SCHEMA grant_option;
        CREATE SCHEMA granted;
        CREATE TABLE grant_option.selected (id integer);
        CREATE SEQUENCE grant_option.numbers
      `);
    });

    afterEach(async () => {
      try {
        if (client) {
          await client.query(`
            DROP SCHEMA IF EXISTS grant_option CASCADE;
            DROP SCHEMA IF EXISTS granted CASCADE;
            DROP ROLE IF EXISTS colleague;
            DROP ROLE IF EXISTS grantee;
            DROP ROLE IF EXISTS issuer;
            DROP ROLE IF EXISTS parent
          `);
        }
      } finally {
        if (dir) {
          await rm(dir, { recursive: true, force: true });
        }
      }
    });

    async function migrate(direction: 'up' | 'down') {
      return runner({
        databaseUrl: container.getConnectionUri(),
        dir,
        migrationsSchema: 'grant_option',
        migrationsTable: 'pgmigrations',
        count: 1,
        direction,
        log: () => {},
      });
    }

    describe.each(grantCases)(
      '$method',
      ({ method, existing, otherGrantor, grant, held, option }) => {
        async function state() {
          return (
            await client.query<{ held: boolean; option: boolean }>(
              `SELECT ${held} AS held, ${option} AS option`
            )
          ).rows[0];
        }

        it.each([
          { name: 'removes only the option', withOption: true },
          {
            name: 'keeps access when up did not grant the option',
            withOption: false,
          },
        ])('$name', async ({ withOption }) => {
          await writeFile(
            join(dir, `${migrationName}.mjs`),
            `export function up(pgm) { ${grant(withOption)}; }`
          );

          await migrate('up');
          expect(await state()).toEqual({ held: true, option: withOption });

          await migrate('down');
          expect(await state()).toEqual({ held: true, option: false });
        });

        it('revokes an existing option even when up did not grant it', async () => {
          await client.query(existing);
          await writeFile(
            join(dir, `${migrationName}.mjs`),
            `export function up(pgm) { ${grant(false)}; }`
          );

          await migrate('up');
          expect(await state()).toEqual({ held: true, option: true });

          await migrate('down');
          expect(await state()).toEqual({ held: true, option: false });
        });

        it('handles an option from another grantor', async () => {
          await client.query(otherGrantor);
          await writeFile(
            join(dir, `${migrationName}.mjs`),
            `export function up(pgm) { ${grant(false)}; }`
          );

          await migrate('up');
          await migrate('down');

          // Role grants are tracked per grantor only since PostgreSQL 16
          const remains = method !== 'grantRoles' || Number(version) >= 16;
          expect(await state()).toEqual({ held: true, option: remains });
        });
      }
    );

    describe.each([true, false])(
      'grantRoles dependent memberships (onlyAdminOption: %s)',
      (onlyAdminOption) => {
        async function grantOnwards(cascade: boolean) {
          await writeFile(
            join(dir, `${migrationName}.mjs`),
            `export function up(pgm) {
              pgm.grantRoles('parent', 'grantee', {
                withAdminOption: true, onlyAdminOption: ${onlyAdminOption},
                cascade: ${cascade}
              });
            }`
          );
          await migrate('up');
          await client.query(`
            SET ROLE grantee;
            GRANT parent TO colleague;
            RESET ROLE
          `);
        }

        async function isMember() {
          return (
            await client.query<{ member: boolean }>(
              `SELECT pg_has_role('colleague', 'parent', 'MEMBER') AS member`
            )
          ).rows[0].member;
        }

        // PostgreSQL tracks dependent role grants only since version 16
        it('revokes them with cascade on PostgreSQL 16+', async () => {
          await grantOnwards(true);

          await migrate('down');

          expect(await isMember()).toBe(Number(version) < 16);
        });

        it('refuses to revert without cascade on PostgreSQL 16+', async () => {
          await grantOnwards(false);

          const outcome = await migrate('down').then(
            () => 'reverted',
            (error: Error) => error.message
          );

          expect(outcome).toContain(
            Number(version) >= 16 ? 'dependent privileges exist' : 'reverted'
          );

          expect(await isMember()).toBe(true);
        });
      }
    );
  }
);
