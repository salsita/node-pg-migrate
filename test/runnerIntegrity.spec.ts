import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { ClientBase, QueryConfig } from 'pg';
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
  canInspect?: boolean;
  history?: Array<{ name: string; hash: string | null }>;
  failOn?: string;
}

function setup({
  tableExists = true,
  hashColumn = true,
  canInspect = true,
  history = [],
  failOn,
}: Fixture = {}) {
  const sqlText = (query: string | QueryConfig) =>
    typeof query === 'string' ? query : query.text;
  const query = vi.fn((request: string | QueryConfig, values?: unknown[]) => {
    const sql = sqlText(request);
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
    } else if (
      sql.startsWith('SELECT 1 WHERE pg_catalog.has_table_privilege')
    ) {
      rows = canInspect ? [{}] : [];
    } else if (sql.startsWith('SELECT 1 FROM pg_catalog.pg_attribute')) {
      rows = hashColumn ? [{}] : [];
    } else if (sql.startsWith('SELECT 1 FROM pg_catalog.pg_constraint')) {
      rows = [{}];
    } else if (sql.startsWith('UPDATE') && values) {
      const [names, hashes] = values as [string[], string[]];
      rows = names.map((name, i) => ({ name, hash: hashes[i] }));
    } else if (sql.startsWith('SELECT name')) {
      rows = sql.includes('migration_hash')
        ? history
        : history.map(({ name }) => ({ name }));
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

  const statements = () => query.mock.calls.map(([sql]) => sqlText(sql));
  const writes = () =>
    statements().filter((sql) =>
      /^(ALTER|CREATE|UPDATE|INSERT|DELETE) /.test(sql)
    );
  return { base, run, query, statements, writes, logger, upFirst, upSecond };
}

describe('runner migration integrity', () => {
  it.each([true, false])(
    'warns on each unchecked insert without generating a baseline (fake: %s)',
    async (fake) => {
      const { run, writes, statements, logger, upFirst, upSecond } = setup();
      await run({ checkIntegrity: false, fake });
      expect(upFirst).toHaveBeenCalledTimes(fake ? 0 : 1);
      expect(upSecond).toHaveBeenCalledTimes(fake ? 0 : 1);
      expect(logger.warn.mock.calls).toEqual(
        [first, second].map((name) => [
          expect.stringMatching(
            new RegExp(`${name}.*migration_hash.*rehash --dry-run`)
          ),
        ])
      );
      expect(writes()).toHaveLength(2);
      expect(writes().join('\n')).not.toContain('migration_hash');
      expect(
        statements().filter((sql) =>
          sql.includes('FROM pg_catalog.pg_attribute')
        )
      ).toHaveLength(1);
    }
  );

  it.each([
    { hashColumn: false },
    { tableExists: false },
    { canInspect: false },
  ])(
    'allows an unchecked run without a visible hash column %j',
    async (fixture) => {
      const { run, writes, logger, statements } = setup(fixture);
      await run({ checkIntegrity: false, count: 1 });
      expect(logger.warn).not.toHaveBeenCalled();
      expect(writes().at(-1)).toContain('INSERT INTO');
      expect(
        statements().join('\n').includes('FROM pg_catalog.pg_attribute')
      ).toBe('hashColumn' in fixture);
    }
  );

  it('does not warn when an unchecked migration is skipped, previewed or fails to insert', async () => {
    const { run, logger } = setup({ failOn: 'INSERT' });
    await run({ checkIntegrity: false, count: 0 });
    await run({ checkIntegrity: false, dryRun: true });
    await expect(run({ checkIntegrity: false })).rejects.toThrow(
      'database rejected statement'
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each(['up', 'down', 'redo'] as const)(
    'reports invalid hashes and direct database access together before a selected %s action',
    async (direction) => {
      const { run, writes, statements } = setup({
        history: [
          { name: first, hash: compactHash('old') },
          { name: second, hash: compactHash(secondSql) },
          { name: '003_third', hash: compactHash('changed') },
          { name: '004_fourth', hash: 'v2:unknown' },
          { name: '005_fifth', hash: null },
        ],
      });
      const down = vi.fn();
      const pending = vi.fn();
      const applied = {
        up: (pgm: MigrationBuilder) => {
          pgm.sql('SELECT 1;');
        },
        down,
      };
      const migrations = {
        [first]: applied,
        [second]: {
          up: async (pgm: MigrationBuilder) => {
            await pgm.db.query('SELECT direct_access');
          },
          down,
        },
        '003_third': applied,
        '004_fourth': applied,
        '005_fifth': applied,
        '006_pending': { up: pending },
      };
      const result = run({ direction, count: 1 }, migrations);
      for (const diagnostic of [
        `Integrity hash mismatch for migration ${first}`,
        `Migration ${second} used pgm.db during up`,
        'Integrity hash mismatch for migration 003_third',
        'Unsupported integrity hash format for migration 004_fourth',
        'Missing integrity hash for migration 005_fifth',
        'rehash --dry-run',
      ]) {
        await expect(result).rejects.toThrow(diagnostic);
      }
      expect(down).not.toHaveBeenCalled();
      expect(pending).not.toHaveBeenCalled();
      expect(statements()).not.toContain('SELECT direct_access');
      expect(writes()).toEqual([]);
      expect(statements().at(-1)).toMatch(/pg_advisory_unlock/);
    }
  );

  it('propagates unexpected errors from applied up actions unchanged', async () => {
    const { run, writes, upFirst, upSecond } = setup({
      history: [
        { name: first, hash: compactHash(firstSql) },
        { name: second, hash: compactHash(secondSql) },
      ],
    });
    const error = new Error(`Migration ${first} used pgm.db during up`);
    upFirst.mockImplementation(() => {
      throw error;
    });
    await expect(run()).rejects.toBe(error);
    expect(upSecond).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it.each([true, false])(
    'previews each hash state and prints only changed up SQL when verbose=%s',
    async (verbose) => {
      const { run, writes, logger, statements, upFirst, upSecond } = setup({
        history: [
          { name: first, hash: compactHash('old') },
          { name: second, hash: compactHash(secondSql) },
          { name: '003_new', hash: null },
          { name: '004_unknown', hash: 'not-a-v1-hash' },
        ],
      });
      const result = await run(
        { direction: 'rehash', dryRun: true, verbose },
        {
          [first]: { up: upFirst },
          [second]: { up: upSecond },
          '003_new': {
            up: (pgm) => {
              pgm.sql('SELECT 3;');
            },
          },
          '004_unknown': {
            up: (pgm) => {
              pgm.sql('SELECT 4;');
            },
          },
        }
      );
      const output = logger.info.mock.calls.flat().join('\n');
      expect(output).toContain(`Changed: ${first}`);
      expect(output).toContain(`Unchanged: ${second}`);
      expect(output).toContain('Missing hash: 003_new');
      expect(output).toContain('Unsupported hash format: 004_unknown');
      expect(output.includes(firstSql)).toBe(verbose);
      expect(output).not.toMatch(/SELECT [234];/);
      expect(upFirst).toHaveBeenCalledOnce();
      expect(upSecond).toHaveBeenCalledOnce();
      expect(result).toHaveLength(4);
      expect(writes()).toEqual([]);
      expect(statements().join('\n')).not.toMatch(/advisory_lock/);
    }
  );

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
      const unsupported = expect.stringContaining(
        `Unsupported hash format: ${second}`
      );
      expect(logger.warn.mock.calls).toEqual(hashColumn ? [[unsupported]] : []);
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining([first, second].join(', '))
      );
      expect(writes()).toEqual([
        ...(hashColumn
          ? []
          : [`ALTER TABLE ${table} ADD COLUMN migration_hash text`]),
        expect.stringContaining(`UPDATE ${table}`),
      ]);
      const update = query.mock.calls.find(
        ([sql]) => typeof sql === 'string' && sql.startsWith('UPDATE')
      );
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
      expect.stringContaining(`Missing hash: ${first}`)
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

  it('reports all direct access before creating the column or accepting any reference', async () => {
    const { run, writes, statements, upFirst } = setup({
      hashColumn: false,
      history: [
        { name: first, hash: null },
        { name: second, hash: null },
        { name: '003_third', hash: null },
      ],
    });
    const direct = async (pgm: MigrationBuilder) => {
      await pgm.db.query('SELECT direct_access');
    };
    const result = run(
      { direction: 'rehash' },
      {
        [first]: { up: upFirst },
        [second]: { up: direct },
        '003_third': { up: direct },
      }
    );
    await expect(result).rejects.toThrow(/002_second.*pgm\.db/);
    await expect(result).rejects.toThrow(/003_third.*pgm\.db/);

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
