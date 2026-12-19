import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { MigrationMap } from 'node-pg-migrate';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  INTEGRATION_SETUP_TIMEOUT,
  INTEGRATION_TIMEOUT,
  PG_VERSIONS,
  setupPostgresDatabase,
} from './utils';

const locations = { schema: 'fleet', name: 'locations' };
const bookings = { schema: 'fleet', name: 'bookings' };
const uniqueComment = 'Driver\'s "reference" $pga$ 表';

const migrations: MigrationMap = {
  '1000000000000_bookings': {
    up: (pgm) => {
      pgm.createSchema('fleet');
      pgm.createTable(
        locations,
        { 'code"表': 'text', tenantId: 'integer', label: 'text' },
        {
          constraints: [
            {
              type: 'PRIMARY KEY',
              name: 'locationKey',
              columns: ['tenantId', 'code"表'],
              index: {
                include: ['label'],
                storageParameters: { fillfactor: 80 },
              },
            },
          ],
        }
      );
      pgm.createTable(
        bookings,
        {
          code: 'text',
          tenant: 'integer',
          timeSlot: 'int4range',
          ticket: {
            type: 'integer',
            constraints: [
              {
                type: 'UNIQUE',
                name: 'ticket "表"',
                comment: uniqueComment,
                deferrable: true,
                deferred: false,
              },
              {
                type: 'CHECK',
                name: 'positiveTicket',
                deferrable: false,
                deferred: false,
                expression: (c) => `${c} > 0`,
              },
            ],
          },
        },
        {
          constraints: [
            {
              type: 'FOREIGN KEY',
              name: 'destination',
              columns: ['tenant', 'code'],
              references: { ...locations, columns: ['tenantId', 'code"表'] },
              match: 'FULL',
              onDelete: 'CASCADE',
              onUpdate: 'CASCADE',
              deferrable: true,
              deferred: true,
              comment: 'Location in the same tenant',
            },
          ],
        }
      );
    },
  },
  '1000000000001_time_slots': {
    up: (pgm) => {
      pgm.addColumns(bookings, {
        slotLabel: {
          type: 'text',
          constraints: [
            {
              type: 'CHECK',
              name: 'nonemptyLabel',
              expression: (c) => `${c} <> ''`,
            },
            // Dropping slotLabel alone would leave this constraint on timeSlot.
            {
              type: 'EXCLUDE',
              name: 'noOverlap',
              expression: 'USING gist (time_slot WITH &&)',
              deferrable: true,
            },
          ],
        },
      });
      pgm.addConstraint(bookings, {
        type: 'CHECK',
        name: 'nonemptySlot',
        expression: 'NOT isempty(time_slot)',
        comment: 'Bookings need a nonempty slot',
      });
    },
  },
};

describe.each(PG_VERSIONS)(
  'structured constraints (PG %s)',
  { timeout: INTEGRATION_TIMEOUT },
  (version) => {
    let container: StartedPostgreSqlContainer;
    let client: pg.Client;

    beforeAll(async () => {
      container = await setupPostgresDatabase(`postgres:${version}-alpine`);
      client = new pg.Client(container.getConnectionUri());
      await client.connect();
    }, INTEGRATION_SETUP_TIMEOUT);

    afterAll(async () => {
      try {
        await client?.end();
      } finally {
        await container?.stop();
      }
    });

    it('preserves constraint identities, column order and enforcement across up, redo and down', async () => {
      const options = {
        databaseUrl: container.getConnectionUri(),
        migrations,
        migrationsTable: 'pgmigrations',
        migrationsSchema: 'public',
        decamelize: true,
        pretty: true,
        log: () => {},
      };
      type CatalogRow = [string, string, boolean, boolean, string | null];
      const catalog = async () =>
        (
          await client.query<CatalogRow>({
            rowMode: 'array',
            text: `
            SELECT conname, contype, condeferrable, condeferred,
                   obj_description(oid, 'pg_constraint') AS comment
            FROM pg_constraint
            WHERE connamespace = 'fleet'::regnamespace AND contype <> 'n'
            ORDER BY conname COLLATE "C"
          `,
          })
        ).rows;

      await runner({ ...options, direction: 'up' });
      const applied = await catalog();
      expect(applied).toEqual([
        ['destination', 'f', true, true, 'Location in the same tenant'],
        ['location_key', 'p', false, false, null],
        ['no_overlap', 'x', true, false, null],
        ['nonempty_label', 'c', false, false, null],
        ['nonempty_slot', 'c', false, false, 'Bookings need a nonempty slot'],
        ['positive_ticket', 'c', false, false, null],
        ['ticket "表"', 'u', true, false, uniqueComment],
      ]);
      expect(
        (
          await client.query(`
            SELECT a.attname AS local, b.attname AS referenced
            FROM pg_constraint c
            CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(src, dst, i)
            JOIN pg_attribute a ON (a.attrelid, a.attnum) = (c.conrelid, k.src)
            JOIN pg_attribute b ON (b.attrelid, b.attnum) = (c.confrelid, k.dst)
            WHERE c.conrelid = 'fleet.bookings'::regclass AND c.conname = 'destination'
            ORDER BY k.i
          `)
        ).rows
      ).toEqual([
        { local: 'tenant', referenced: 'tenant_id' },
        { local: 'code', referenced: 'code"表' },
      ]);

      expect(
        (
          await client.query(`
            SELECT i.indnkeyatts, i.indnatts, c.reloptions
            FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            WHERE c.oid = 'fleet.location_key'::regclass
          `)
        ).rows
      ).toEqual([
        { indnkeyatts: 2, indnatts: 3, reloptions: ['fillfactor=80'] },
      ]);

      const insert =
        'INSERT INTO fleet.bookings (tenant, code, ticket, time_slot) VALUES ($1, $2, $3, $4)';
      await client.query('BEGIN');
      await client.query(insert, [1, 'A', 1, '[1,2)']);
      await client.query(
        'INSERT INTO fleet.locations ("code""表", tenant_id) VALUES ($1, $2)',
        ['A', 1]
      );
      await client.query('COMMIT');

      await client.query('BEGIN');
      await client.query(insert, [1, 'missing', 2, null]);
      await expect(client.query('COMMIT')).rejects.toMatchObject({
        code: '23503',
        constraint: 'destination',
      });
      for (const [values, code, constraint] of [
        [[1, null, 2, null], '23503', 'destination'],
        [[1, 'A', 0, null], '23514', 'positive_ticket'],
        [[1, 'A', 1, null], '23505', 'ticket "表"'],
        [[1, 'A', 2, 'empty'], '23514', 'nonempty_slot'],
        [[1, 'A', 2, '[1,3)'], '23P01', 'no_overlap'],
      ] as const) {
        await expect(client.query(insert, [...values])).rejects.toMatchObject({
          code,
          constraint,
        });
      }
      await expect(
        client.query("UPDATE fleet.bookings SET slot_label = ''")
      ).rejects.toMatchObject({ code: '23514', constraint: 'nonempty_label' });
      await client.query('UPDATE fleet.locations SET tenant_id = 2');
      expect(
        (await client.query('SELECT tenant FROM fleet.bookings')).rows
      ).toEqual([{ tenant: 2 }]);
      await client.query('DELETE FROM fleet.locations');
      expect((await client.query('SELECT * FROM fleet.bookings')).rows).toEqual(
        []
      );

      await runner({ ...options, direction: 'redo', count: 1 });
      expect(await catalog()).toEqual(applied);
      await runner({ ...options, direction: 'down', count: 1 });
      expect((await catalog()).map(([name]) => name)).toEqual([
        'destination',
        'location_key',
        'positive_ticket',
        'ticket "表"',
      ]);
      await runner({ ...options, direction: 'down', count: 1 });
      expect(
        (await client.query("SELECT to_regnamespace('fleet') AS name")).rows
      ).toEqual([{ name: null }]);
    });

    it('keeps long generated names and distinguishes inline and table index options', async () => {
      const table = '表'.repeat(20);
      const index = {
        storageParameters: { fillfactor: 80 },
        tablespace: 'pg_default',
      };
      const migrations: MigrationMap = {
        '1000000000000_keys': {
          up: (pgm) => {
            pgm.createTable(table, {
              id: { type: 'integer', primaryKey: { index } },
              code: 'text',
            });
          },
        },
        '1000000000001_more_keys': {
          up: (pgm) => {
            pgm.addColumns(table, {
              alias: {
                type: 'text',
                constraints: [
                  { type: 'UNIQUE', index },
                  { check: "alias <> ''", deferrable: false, comment: 'alias' },
                ],
              },
            });
            pgm.addConstraint(table, {
              unique: 'code',
              index: { include: 'id' },
            });
          },
        },
      };
      const options = {
        databaseUrl: container.getConnectionUri(),
        migrations,
        migrationsTable: 'key_migrations',
        migrationsSchema: 'public',
        log: () => {},
      };
      const catalog = async () =>
        (
          await client.query({
            rowMode: 'array',
            text: `SELECT c.conname, i.indnatts, r.reloptions, obj_description(c.oid, 'pg_constraint')
                 FROM pg_constraint c
                 LEFT JOIN pg_index i ON i.indexrelid = c.conindid
                 LEFT JOIN pg_class r ON r.oid = c.conindid
                 WHERE c.conrelid = $1::regclass AND c.contype IN ('p','u','c')
                 ORDER BY c.contype, i.indnatts`,
            values: [table],
          })
        ).rows;
      await runner({ ...options, direction: 'up' });
      const applied = await catalog();
      expect(applied).toEqual([
        [expect.stringMatching(/_chck_[a-f0-9]{8}$/), null, null, 'alias'],
        [
          expect.stringMatching(/_pkey_[a-f0-9]{8}$/),
          1,
          ['fillfactor=80'],
          null,
        ],
        [
          expect.stringMatching(/_uniq_[a-f0-9]{8}$/),
          1,
          ['fillfactor=80'],
          null,
        ],
        [expect.stringMatching(/_uniq_[a-f0-9]{8}$/), 2, null, null],
      ]);
      await runner({ ...options, direction: 'redo', count: 1 });
      expect(await catalog()).toEqual(applied);
      await runner({ ...options, direction: 'down', count: 1 });
      expect(await catalog()).toEqual([applied[1]]);
      await runner({ ...options, direction: 'down', count: 1 });
    });

    it('keeps the names and comments of equivalent exclusion constraints', async () => {
      const exclusion = (name: string) => ({
        type: 'EXCLUDE' as const,
        expression: 'USING gist (span WITH &&)',
        name,
        comment: `Comment on ${name}`,
      });
      const migrations: MigrationMap = {
        '1000000000000_create_ranges': {
          up: (pgm) => {
            pgm.createTable(
              'ranges',
              {
                span: { type: 'int4range', constraints: [exclusion('x1')] },
              },
              { constraints: [exclusion('x2')] }
            );
          },
        },
        '1000000000001_add_label': {
          up: (pgm) => {
            pgm.addColumns('ranges', {
              label: {
                type: 'text',
                constraints: [exclusion('x3'), exclusion('x4')],
              },
            });
          },
        },
      };
      const options = {
        databaseUrl: container.getConnectionUri(),
        migrations,
        migrationsTable: 'range_migrations',
        migrationsSchema: 'public',
        log: () => {},
      };
      const catalog = async () =>
        (
          await client.query({
            rowMode: 'array',
            text: `SELECT conname, obj_description(oid, 'pg_constraint')
                 FROM pg_constraint WHERE conrelid = to_regclass('ranges')
                 AND contype = 'x' ORDER BY conname`,
          })
        ).rows;
      const expected = ['x1', 'x2', 'x3', 'x4'].map((name) => [
        name,
        `Comment on ${name}`,
      ]);
      await runner({ ...options, direction: 'up' });
      expect(await catalog()).toEqual(expected);
      await runner({ ...options, direction: 'down', count: 1 });
      expect(await catalog()).toEqual(expected.slice(0, 2));
      await runner({ ...options, direction: 'down', count: 1 });
      expect(await catalog()).toEqual([]);
    });

    it('attaches the existing unique index and preserves it on an unsafe automatic down', async () => {
      await client.query(`
        CREATE TABLE ledger (entry integer);
        CREATE UNIQUE INDEX old_index ON ledger (entry);
      `);
      const [{ oid }] = (
        await client.query<{ oid: string }>(
          "SELECT 'old_index'::regclass::oid::text AS oid"
        )
      ).rows;
      const migrations: MigrationMap = {
        '1000000000000_attach_index': {
          up: (pgm) => {
            pgm.addConstraint('ledger', {
              type: 'UNIQUE',
              name: 'ledger_entry_key',
              usingIndex: 'old_index',
            });
          },
        },
      };
      const options = {
        databaseUrl: container.getConnectionUri(),
        migrations,
        migrationsTable: 'index_migrations',
        migrationsSchema: 'public',
        log: () => {},
      };
      const catalog = async () =>
        (
          await client.query(
            "SELECT conname, conindid::text AS oid FROM pg_constraint WHERE conrelid = 'ledger'::regclass AND contype = 'u'"
          )
        ).rows;
      await runner({ ...options, direction: 'up' });
      expect(await catalog()).toEqual([{ conname: 'ledger_entry_key', oid }]);
      await expect(
        runner({ ...options, direction: 'down', count: 1 })
      ).rejects.toThrow(/USING INDEX/);
      expect(await catalog()).toEqual([{ conname: 'ledger_entry_key', oid }]);
    });
  }
);
