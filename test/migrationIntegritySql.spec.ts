import { createHash } from 'node:crypto';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { MigrationBuilder } from '../src';
import type { DB, DBConnection } from '../src/db';
import type { LogFn } from '../src/logger';
import type { MigrationAction } from '../src/migration';
import { isMigrationHash, Migration } from '../src/migration';
import type { RunnerOption } from '../src/runner';

function subject(
  up: MigrationAction,
  options: Partial<RunnerOption> = {},
  down?: MigrationAction
) {
  const query = vi.fn<DBConnection['query']>();
  const select = vi.fn<DBConnection['select']>();
  const migration = new Migration(
    { query, select } as unknown as DBConnection,
    '0001_test.sql',
    { up, down },
    {
      direction: 'up',
      migrationsTable: 'pgmigrations',
      checkIntegrity: true,
      ...options,
    } as RunnerOption,
    undefined,
    { info: vi.fn<LogFn>(), warn: vi.fn<LogFn>(), error: vi.fn<LogFn>() }
  );
  return { migration, query, select };
}

describe('migration SQL integrity', () => {
  it('keeps the disconnected builder internal', () => {
    expectTypeOf<
      ConstructorParameters<typeof MigrationBuilder>[0]
    >().toEqualTypeOf<DB>();
  });

  it.each([true, false])(
    'hashes exactly the applied up commands with pretty=%s',
    async (pretty) => {
      const raw = String.raw`SELECT ' é  😀 ', "a"" B", E'x\\y', $fn$-- A
  b$fn$;`;
      const action = vi.fn<MigrationAction>((pgm) => {
        pgm.createTable('ledger', { id: 'integer', name: 'text' });
        pgm.sql(raw);
      });
      const { migration, query } = subject(action, { pretty });

      await migration.apply('up');

      const [begin, create, select, history, commit] = query.mock.calls.map(
        ([sql]) => sql
      );
      expect(action).toHaveBeenCalledTimes(1);
      expect(begin).toBe('BEGIN;');
      expect(commit).toBe('COMMIT;');
      expect(create).toBe(
        pretty
          ? 'CREATE TABLE "ledger" (\n  "id" integer,\n  "name" text\n);'
          : 'CREATE TABLE "ledger" ("id" integer, "name" text);'
      );
      expect(select).toBe(raw);
      const digest = createHash('sha256')
        .update(JSON.stringify([create, select]))
        .digest('hex');
      const hash = `v1:sha256:${pretty ? 'pretty' : 'compact'}:${digest}`;
      expect(history).toContain(hash);

      const secondRun = subject(action, { pretty: !pretty });
      expect(await secondRun.migration.prepareIntegrityUp(hash)).toBe(hash);
      expect(secondRun.query).not.toHaveBeenCalled();
    }
  );

  it('preserves raw SQL boundaries, order, comments, quoting and whitespace', async () => {
    const sql = String.raw`SELECT E'a\\b', "A b", 'a  b', $x$-- Keep
a  b$x$; -- comment
;`;
    const fingerprint = (...steps: string[]) => {
      const { migration } = subject((pgm) => {
        for (const step of steps) {
          pgm.sql(step);
        }
      });
      return migration.prepareIntegrityUp();
    };
    const variants = [
      [sql, 'SELECT 2;'],
      [`${sql}\nSELECT 2;`],
      ['SELECT 2;', sql],
      ...[
        sql.replace("'a  b'", "'a b'"),
        sql.replace('"A b"', '"a b"'),
        sql.replace(String.raw`a\\b`, String.raw`a\b`),
        sql.replace('a  b$x$', 'a b$x$'),
        sql.replace('-- comment', '-- COMMENT'),
      ].map((changed) => [changed, 'SELECT 2;']),
    ];
    const hashes = await Promise.all(
      variants.map((steps) => fingerprint(...steps))
    );
    expect(new Set(hashes).size).toBe(variants.length);
  });

  it.each(['apply', 'markAsRun'] as const)(
    'reuses the verified SQL snapshot for %s redo',
    async (method) => {
      let value = 1;
      const up = vi.fn<MigrationAction>((pgm) => {
        pgm.sql(`SELECT ${value};`);
      });
      const { migration, query } = subject(up);
      const hash = await migration.prepareIntegrityUp(undefined, true);
      value = 2;

      await migration[method]('up');

      expect(up).toHaveBeenCalledTimes(1);
      const history = expect.stringContaining(hash);
      expect(query.mock.calls.map(([sql]) => sql)).toEqual(
        method === 'apply'
          ? ['BEGIN;', 'SELECT 1;', history, 'COMMIT;']
          : [history]
      );

      // Retention is limited to one execution. A later up uses its own SQL.
      query.mockClear();
      await migration[method]('up');
      expect(up).toHaveBeenCalledTimes(2);
      expect(
        query.mock.calls.at(method === 'apply' ? -2 : -1)?.[0]
      ).not.toContain(hash);
    }
  );

  it.each(['apply', 'markAsRun'] as const)(
    'propagates forbidden direct access from async callback actions in %s',
    async (method) => {
      const { migration, query, select } = subject(async (pgm, done) => {
        await Promise.resolve();
        await pgm.db.query('SELECT 1;');
        done?.();
      });
      await expect(migration[method]('up')).rejects.toMatchObject({
        name: 'IntegrityDbAccessError',
        message: expect.stringContaining('0001_test used pgm.db during up'),
      });
      expect(query).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
    }
  );

  it.each(['up', 'down', 'verify'] as const)(
    'rejects suppressed direct access in an up action during %s',
    async (operation) => {
      const action: MigrationAction = (pgm) => {
        try {
          void pgm.db.select('SELECT 1;');
        } catch {
          pgm.createTable('fallback', { id: 'integer' });
        }
      };
      const { migration, query, select } = subject(action);
      await expect(
        operation === 'verify'
          ? migration.prepareIntegrityUp()
          : migration.apply(operation)
      ).rejects.toThrow(
        `0001_test used pgm.db during ${operation === 'down' ? 'down' : 'up'}`
      );
      expect(query).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();
    }
  );

  it('uses the connected builder for explicit down actions', async () => {
    const { migration, query, select } = subject(
      () => {},
      {},
      async (pgm) => {
        const [{ value }] = await pgm.db.select('SELECT 42 AS value');
        await pgm.db.query('SELECT $1::int', [value]);
        pgm.sql('SELECT 2;');
      }
    );
    select.mockResolvedValueOnce([{ value: 42 }]);
    await migration.apply('down');
    expect(select).toHaveBeenCalledWith('SELECT 42 AS value');
    expect(query.mock.calls).toEqual([
      ['SELECT $1::int', [42]],
      ['BEGIN;'],
      ['SELECT 2;'],
      [expect.stringContaining('DELETE FROM')],
      ['COMMIT;'],
    ]);
  });

  it('ignores transaction controls when computing the fingerprint', async () => {
    const sql = 'SELECT 1;';
    const plain = await subject((pgm) => {
      pgm.sql(sql);
    }).migration.prepareIntegrityUp();
    const outside = subject(
      (pgm) => {
        pgm.noTransaction();
        pgm.sql(sql);
      },
      { singleTransaction: true }
    );
    expect(await outside.migration.prepareIntegrityUp(undefined, true)).toBe(
      plain
    );
    await outside.migration.apply('up');
    expect(outside.query.mock.calls.map(([step]) => step)).toEqual([
      'COMMIT;',
      sql,
      expect.stringContaining(plain),
      'BEGIN;',
    ]);
  });

  it('recognizes only complete v1 SHA-256 fingerprints', async () => {
    const hash = await subject(() => {}).migration.prepareIntegrityUp();
    expect(isMigrationHash(hash)).toBe(true);
    for (const invalid of [
      null,
      false,
      '',
      hash.replace('v1', 'v2'),
      hash.replace('compact', 'unknown'),
      hash.slice(0, -1),
      `${hash}0`,
      `${hash}\n`,
    ]) {
      expect(isMigrationHash(invalid)).toBe(false);
    }
  });
});
