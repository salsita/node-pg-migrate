import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { ClientBase } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { MigrationBuilder, MigrationMap } from '../src';
import { runner } from '../src';
import type { RunnerOptionConfig } from '../src/runner';

const first = '001_first';
const second = '002_second';
const table = '"audit"."history"';
const firstSql = 'SELECT 1;';
const secondSql = 'SELECT 2;';

function compactHash(...statements: string[]): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(statements))
    .digest('hex');
  return `v1:sha256:compact:${digest}`;
}

interface Fixture {
  tableExists?: boolean;
  hashColumn?: boolean;
  history?: Array<{ name: string; hash: string | null }>;
  failOn?: string;
}

function setup({
  tableExists = true,
  hashColumn = true,
  history = [],
  failOn,
}: Fixture = {}) {
  const query = vi.fn((sql: string, values?: unknown[]) => {
    if (failOn && sql.startsWith(failOn)) {
      return Promise.reject(new Error('database rejected statement'));
    }
    let rows: unknown[] = [];
    if (sql.includes('pg_try_advisory_lock')) {
      rows = [{ lockObtained: true }];
    } else if (sql.includes('pg_advisory_unlock')) {
      rows = [{ lockReleased: true }];
    } else if (sql.startsWith('SELECT 1 FROM pg_catalog.pg_class')) {
      rows = tableExists ? [{}] : [];
    } else if (sql.startsWith('SELECT 1 FROM pg_catalog.pg_attribute')) {
      rows = hashColumn ? [{}] : [];
    } else if (sql.startsWith('SELECT 1 FROM pg_catalog.pg_constraint')) {
      rows = [{}];
    } else if (sql.startsWith('UPDATE') && values) {
      const [names, hashes] = values as [string[], string[]];
      rows = names.map((name, i) => ({ name, hash: hashes[i] }));
    } else if (sql.startsWith('SELECT name')) {
      rows = history;
    }
    return Promise.resolve({ rows });
  });
  const dbClient = { query } as unknown as ClientBase;
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const upFirst = vi.fn((pgm: MigrationBuilder) => {
    pgm.sql(firstSql);
  });
  const upSecond = vi.fn((pgm: MigrationBuilder) => {
    pgm.sql(secondSql);
  });
  const definitions = { [first]: { up: upFirst }, [second]: { up: upSecond } };

  const base = {
    dbClient,
    logger,
    migrationsTable: 'history',
    migrationsSchema: 'audit',
  };
  const run = (
    options: Partial<
      Omit<RunnerOptionConfig, 'dir' | 'useGlob' | 'ignorePattern'>
    > = {},
    migrations: MigrationMap = definitions
  ) =>
    runner({
      ...base,
      migrations,
      direction: 'up',
      checkIntegrity: true,
      ...options,
    });

  const statements = () => query.mock.calls.map(([sql]) => sql);
  const writes = () =>
    statements().filter((sql) =>
      /^(ALTER|CREATE|UPDATE|INSERT|DELETE) /.test(sql)
    );
  return { base, run, query, statements, writes, logger, upFirst, upSecond };
}

describe('runner migration integrity', () => {
  it.each([true, false])(
    'establishes a hash for an empty history (table exists: %s)',
    async (tableExists) => {
      const { run, writes, statements, upFirst, upSecond } = setup({
        tableExists,
        hashColumn: false,
      });

      await run({ count: 1 });

      const ddl = tableExists
        ? `ALTER TABLE ${table}`
        : `CREATE TABLE ${table}`;
      expect(writes()).toEqual([
        expect.stringContaining(ddl),
        expect.stringContaining(compactHash(firstSql)),
      ]);
      expect(writes()[0]).toContain('migration_hash text');
      expect(statements()).toContain(firstSql);
      expect(upFirst).toHaveBeenCalledOnce();
      expect(upSecond).not.toHaveBeenCalled();
    }
  );

  it('checks applied SQL before recording a fake up without submitting either action’s SQL', async () => {
    const { run, writes, statements, upFirst, upSecond } = setup({
      history: [{ name: first, hash: compactHash(firstSql) }],
    });
    await run({ fake: true });

    expect(upFirst).toHaveBeenCalledOnce();
    expect(upSecond).toHaveBeenCalledOnce();
    expect(statements()).not.toContain(firstSql);
    expect(statements()).not.toContain(secondSql);
    expect(writes()).toEqual([expect.stringContaining(compactHash(secondSql))]);
  });

  it.each([
    { history: [{ name: first, hash: null }], error: 'Missing integrity hash' },
    {
      history: [{ name: first, hash: 'v2:sha512:unknown' }],
      error: 'Unsupported integrity hash format',
    },
    {
      history: [{ name: first, hash: compactHash('SELECT changed;') }],
      error: 'Integrity hash mismatch',
    },
    {
      history: [{ name: '001_removed', hash: compactHash(firstSql) }],
      error: 'missing definition',
    },
    {
      history: Array.from({ length: 2 }, () => ({
        name: first,
        hash: compactHash(firstSql),
      })),
      error: 'duplicate history',
    },
  ])(
    'refuses a filtered run before any writes for $error',
    async ({ history, error }) => {
      const { run, writes, statements, upSecond } = setup({ history });

      await expect(run({ file: second, checkOrder: false })).rejects.toThrow(
        error
      );

      expect(writes()).toEqual([]);
      expect(statements()).not.toContain(firstSql);
      expect(upSecond).not.toHaveBeenCalled();
      expect(statements().at(-1)).toMatch(/pg_advisory_unlock/);
    }
  );

  it('refuses colliding names from a custom directory loader', async () => {
    const { base, writes } = setup();
    await expect(
      runner({
        ...base,
        direction: 'up',
        checkIntegrity: true,
        dir: join(import.meta.dirname, 'dry-run-migrations'),
        migrationLoaderStrategies: [
          {
            extensions: ['.js'],
            loader: (files) =>
              Promise.resolve(
                ['.ts', '.js'].map((ext) => ({
                  id: first + ext,
                  filePaths: files,
                  actions: { up: () => {} },
                }))
              ),
          },
        ],
      })
    ).rejects.toThrow(`Ambiguous migration definition: ${first}`);
    expect(writes()).toEqual([]);
  });

  it.each([true, false])(
    'rehashes all applied rows together (has hash column: %s)',
    async (hashColumn) => {
      const { run, writes, query, statements, logger } = setup({
        hashColumn,
        history: [
          { name: first, hash: null },
          { name: second, hash: 'old-format' },
        ],
      });
      const result = await run({ direction: 'rehash', checkIntegrity: false });

      expect(result.map(({ name }) => name)).toEqual([first, second]);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining([first, second].join(', '))
      );
      expect(writes()).toEqual([
        ...(hashColumn
          ? []
          : [`ALTER TABLE ${table} ADD COLUMN migration_hash text`]),
        expect.stringContaining(`UPDATE ${table}`),
      ]);
      const update = query.mock.calls.find(([sql]) => sql.startsWith('UPDATE'));
      expect(update?.[1]).toEqual([
        [first, second],
        [compactHash(firstSql), compactHash(secondSql)],
      ]);
      expect(statements()).not.toContain(firstSql);
      expect(statements()).not.toContain(secondSql);
      expect(statements().at(-1)).toMatch(/pg_advisory_unlock/);
    }
  );

  it('previews acceptance of uninitialized history inside a read-only transaction', async () => {
    const { run, writes, statements, upFirst, upSecond, logger } = setup({
      hashColumn: false,
      history: [{ name: first, hash: null }],
    });
    const result = await run({ direction: 'rehash', dryRun: true });

    expect(result.map(({ name }) => name)).toEqual([first]);
    expect(upFirst).toHaveBeenCalledOnce();
    expect(upSecond).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    expect(statements()).toContain('SET TRANSACTION READ ONLY');
    expect(statements().at(-1)).toBe('ROLLBACK');
    expect(statements().join('\n')).not.toMatch(/advisory_lock/);
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining(`Would accept current up SQL for: ${first}`)
    );
  });

  it('returns an empty rehash without creating a history or running pending actions', async () => {
    const { run, writes, upFirst, upSecond } = setup({ tableExists: false });

    await expect(run({ direction: 'rehash' })).resolves.toEqual([]);

    expect(writes()).toEqual([]);
    expect(upFirst).not.toHaveBeenCalled();
    expect(upSecond).not.toHaveBeenCalled();
  });

  it('releases the lock and propagates an atomic update failure', async () => {
    const { run, writes, statements } = setup({
      history: [
        { name: first, hash: null },
        { name: second, hash: null },
      ],
      failOn: 'UPDATE',
    });

    await expect(run({ direction: 'rehash' })).rejects.toThrow(
      'database rejected statement'
    );

    expect(writes()).toEqual([expect.stringContaining(`UPDATE ${table}`)]);
    expect(statements().at(-1)).toMatch(/pg_advisory_unlock/);
  });

  it('finishes collection before creating the column or accepting any reference', async () => {
    const { run, writes, statements, upFirst } = setup({
      hashColumn: false,
      history: [
        { name: first, hash: null },
        { name: second, hash: null },
      ],
    });
    await expect(
      run(
        { direction: 'rehash' },
        {
          [first]: { up: upFirst },
          [second]: {
            up: async (pgm) => {
              await pgm.db.query('SELECT direct_access');
            },
          },
        }
      )
    ).rejects.toThrow(/002_second.*pgm\.db/);

    expect(upFirst).toHaveBeenCalledOnce();
    expect(writes()).toEqual([]);
    expect(statements()).not.toContain('SELECT direct_access');
    expect(statements().at(-1)).toMatch(/pg_advisory_unlock/);
  });

  it.each([{ fake: true }, { count: 0 }, { file: first }, { timestamp: true }])(
    'rejects rehash with %j before database access',
    async (option) => {
      const { run, query } = setup();
      await expect(run({ direction: 'rehash', ...option })).rejects.toThrow(
        /rehash.*cannot be combined/
      );
      expect(query).not.toHaveBeenCalled();
    }
  );
});
