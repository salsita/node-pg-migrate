import { randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';
import type { ClientBase, ClientConfig } from 'pg';
import type { DBConnection } from './db';
import { db as Db } from './db';
import type { LogFn, Logger } from './logger';
import type { RunMigration } from './migration';
import {
  getMigrationFilePaths,
  Migration,
  migrationHashColumn,
} from './migration';
import type { HistoryEntry } from './migrationIntegrity';
import { checkMigrationHashes, rehashMigrations } from './migrationIntegrity';
import type { MigrationLoaderConfig, MigrationUnit } from './migrationLoader';
import { loadMigrationUnits } from './migrationLoader';
import type { ColumnDefinitions } from './operations/tables';
import type { MigrationBuilderActions } from './sqlMigration';
import {
  compareMigrationFileNames,
  escapeValue,
  getMigrationTableName,
  getMigrationTableSchema,
  getNumericPrefix,
  getSchemas,
  quote,
  toArray,
} from './utils';

type AdvisoryLockMode = 'fail' | 'wait';

export interface RunnerOptionConfig {
  /**
   * The table storing which migrations have been run.
   * Required; must be a non-empty string. The programmatic API has no default.
   */
  migrationsTable: string;

  /**
   * The schema storing table which migrations have been run.
   *
   * (defaults to same value as `schema`)
   */
  migrationsSchema?: string;

  /**
   * The schema on which migration will be run.
   *
   * @default 'public'
   */
  schema?: string | string[];

  /**
   * Marks `schema` as a fallback filled in by the caller rather than a schema the user chose,
   * as the CLI does when `--schema` is not given. It still sets the `search_path`, but it does
   * not vouch for where the migration history lives: if the migrations table is missing or
   * empty there while another schema already holds one, the run is refused.
   *
   * Without `schema` this changes nothing: `public` is then already only a fallback.
   *
   * @default false
   */
  schemaIsDefault?: boolean;

  /**
   * The directory containing your migration files. This path is resolved from `cwd()`.
   * Alternatively, provide a [glob](https://www.npmjs.com/package/glob) pattern or
   * an array of glob patterns and set `useGlob = true`
   *
   * Note: enabling glob will read both, `dir` _and_ `ignorePattern` as glob patterns
   */
  dir: string | string[];

  /**
   * Use [glob](https://www.npmjs.com/package/glob) to find migration files.
   * This will use `dir` _and_ `ignorePattern` to glob-search for migration files.
   *
   * Note: enabling glob will read both, `dir` _and_ `ignorePattern` as glob patterns
   *
   * @default false
   */
  useGlob?: boolean;

  /**
   * Check order of migrations before running them.
   */
  checkOrder?: boolean;

  /**
   * Direction of migration-run. `redo` reverts the selected migrations, then applies all
   * pending migrations using the same connection and advisory lock.
   */
  direction: MigrationDirection | 'redo' | 'rehash';

  /**
   * Verify all applied migrations' generated up SQL before running up, down or redo.
   * Use direction 'rehash' to explicitly accept current definitions for existing history.
   * Up actions must be deterministic and must not access pgm.db.
   * Explicit down actions may use pgm.db after verification.
   * @default false
   */
  checkIntegrity?: boolean;

  /**
   * Number of migration to run.
   */
  count?: number;

  /**
   * Treats `count` as timestamp.
   */
  timestamp?: boolean;

  /**
   * Regex pattern for file names to ignore (ignores files starting with `.` by default).
   * Alternatively, provide a [glob](https://www.npmjs.com/package/glob) pattern or
   * an array of glob patterns and set `isGlob = true`
   *
   * Note: enabling glob will read both, `dir` _and_ `ignorePattern` as glob patterns
   */
  ignorePattern?: string | string[];

  /**
   * Run only migration with this name.
   */
  file?: string;

  /**
   * Print the SQL that would be run without applying anything.
   *
   * An integrity-checked preview in a caller-owned transaction uses a savepoint and blocks direct database access.
   * Otherwise the session runs inside a read-only transaction, so nothing is created, recorded
   * or written - not the migrations schema, not the migrations table, and not any statement
   * a migration issues itself through `pgm.db.query(...)`. No advisory lock is taken.
   *
   * @default false
   */
  dryRun?: boolean;

  /**
   * Creates the configured schema if it doesn't exist.
   */
  createSchema?: boolean;

  /**
   * Creates the configured migration schema if it doesn't exist.
   */
  createMigrationsSchema?: boolean;

  /**
   * Runs the migrations in a shared transaction, including both phases of `redo`.
   * On PostgreSQL, a failure rolls back the attempted changes unless a migration calls
   * `pgm.noTransaction()`. The runner disables CockroachDB DDL autocommit, but schema
   * changes can still fail at commit after other changes have committed (XXA00).
   *
   * @default false
   */
  singleTransaction?: boolean;

  /**
   * Disables locking mechanism and checks.
   */
  noLock?: boolean;

  /**
   * Value to use for the lock.
   */
  lockValue?: number;

  /**
   * Mark migrations as run without actually performing them (use with caution!).
   */
  fake?: boolean;

  /**
   * Runs [`decamelize`](https://github.com/sindresorhus/decamelize) on table/column/etc. names.
   */
  decamelize?: boolean;

  /**
   * Format the generated SQL statements with linebreaks and indentation for
   * better readability. When `false`, each statement is emitted as a single
   * line.
   *
   * @default false
   */
  pretty?: boolean;

  /**
   * Redirect log messages to this function, rather than `console`.
   */
  log?: LogFn;

  /**
   * Redirect messages to this logger object, rather than `console`.
   */
  logger?: Logger;

  /**
   * Print all debug messages like DB queries run (if you switch it on, it will disable `logger.debug` method).
   */
  verbose?: boolean;

  /**
   * Controls behavior when the migration advisory lock is already held by another process. Use `fail` to throw immediately or wait to block until the lock becomes available. Default to `fail`
   */
  advisoryLockMode?: AdvisoryLockMode;
}

export interface RunnerOptionUrl {
  /**
   * Connection string or client config which is passed to [new pg.Client](https://node-postgres.com/api/client#constructor)
   */
  databaseUrl: string | ClientConfig;
}

export interface RunnerOptionClient {
  /**
   * Instance of [new pg.Client](https://node-postgres.com/api/client).
   *
   * Instance should be connected to DB and after finishing migration, user is responsible to close connection.
   */
  dbClient: ClientBase;
}

/**
 * Migration actions or a module namespace containing default-exported actions.
 * The namespace member documents default-export support even though it is
 * structurally assignable to MigrationBuilderActions, whose fields are optional.
 */
export type MigrationModule =
  | MigrationBuilderActions
  | (MigrationBuilderActions & { default: MigrationBuilderActions });

/**
 * A migration module, or a factory that loads it without filesystem discovery.
 */
export type MigrationSource =
  | MigrationModule
  | (() => MigrationModule | Promise<MigrationModule>);

/**
 * Migration identifiers mapped to their actions or lazy factories.
 */
export type MigrationMap = Record<string, MigrationSource>;

/**
 * Complete runner options for filesystem migrations.
 */
export type RunnerOptionDirectory = RunnerOptionConfig &
  MigrationLoaderConfig &
  (RunnerOptionClient | RunnerOptionUrl) & { migrations?: never };

export type RunnerOptionMigrations = Omit<
  RunnerOptionConfig,
  'dir' | 'useGlob' | 'ignorePattern'
> & {
  migrations: MigrationMap;
  dir?: never;
  useGlob?: never;
  ignorePattern?: never;
  migrationLoaderStrategies?: never;
  tsconfigPaths?: never;
} & (RunnerOptionClient | RunnerOptionUrl);

export type RunnerOption = RunnerOptionDirectory | RunnerOptionMigrations;

type MigrationStatusOptionKeys =
  | 'dir'
  | 'migrations'
  | 'useGlob'
  | 'ignorePattern'
  | 'migrationLoaderStrategies'
  | 'tsconfigPaths'
  | 'migrationsTable'
  | 'migrationsSchema'
  | 'schema'
  | 'schemaIsDefault'
  | 'log'
  | 'logger'
  | 'verbose';

/** Connection, history location and migration source used to inspect status. */
export type MigrationStatusOptions = (
  | Pick<RunnerOptionDirectory, MigrationStatusOptionKeys>
  | Pick<RunnerOptionMigrations, MigrationStatusOptionKeys>
) &
  (RunnerOptionClient | RunnerOptionUrl);

export interface MigrationStatus {
  name: string;
  /** `missing` means recorded as applied, but absent from the configured source. */
  status: 'applied' | 'pending' | 'missing';
  /** The recorded application time for applied or missing migrations. */
  runOn?: Date;
}

/**
 * Random but well-known identifier shared by all instances of `node-pg-migrate`.
 */
export const PG_MIGRATE_LOCK_ID = 7_241_865_325_823_964;

const idColumn = 'id';
const nameColumn = 'name';
const runOnColumn = 'run_on';

function isMigrationActions(value: unknown): value is MigrationBuilderActions {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (('up' in value && value.up !== undefined) ||
      ('down' in value && value.down !== undefined) ||
      ('shorthands' in value && value.shorthands !== undefined)) &&
    (!('up' in value) ||
      value.up === undefined ||
      value.up === false ||
      typeof value.up === 'function') &&
    (!('down' in value) ||
      value.down === undefined ||
      value.down === false ||
      typeof value.down === 'function') &&
    (!('shorthands' in value) ||
      value.shorthands === undefined ||
      (typeof value.shorthands === 'object' &&
        value.shorthands !== null &&
        !Array.isArray(value.shorthands))) &&
    !('then' in value)
  );
}

function normalizeMigrationActions(
  value: unknown
): MigrationBuilderActions | undefined {
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !('then' in value) &&
    'default' in value &&
    isMigrationActions(value.default)
  ) {
    // Match filesystem default interop: named exports take precedence over defaults.
    const actions = { ...value.default, ...value };
    for (const direction of ['up', 'down'] as const) {
      const action = value.default[direction];
      if (!(direction in value) && typeof action === 'function') {
        actions[direction] = action.bind(value.default);
      }
    }
    return isMigrationActions(actions) ? actions : undefined;
  }

  return isMigrationActions(value) ? value : undefined;
}

function isMigrationMap(value: unknown): value is MigrationMap {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateMigrationSource(options: RunnerOption, logger: Logger): void {
  const hasDirectory = options.dir !== undefined;
  const hasMigrations = options.migrations !== undefined;

  if (hasDirectory === hasMigrations) {
    throw new TypeError('You must provide exactly one of dir or migrations');
  }

  if (!hasMigrations) {
    return;
  }

  const migrations = options.migrations;
  if (!isMigrationMap(migrations)) {
    throw new TypeError(
      'migrations must be an object mapping names to actions or factories'
    );
  }

  for (const option of [
    'useGlob',
    'ignorePattern',
    'migrationLoaderStrategies',
    'tsconfigPaths',
  ] as const) {
    if (options[option] !== undefined) {
      throw new TypeError(`${option} requires a dir source`);
    }
  }

  const names = new Set<string>();
  for (const [id, source] of Object.entries(migrations)) {
    const name = basename(id, extname(id));
    if (name.length === 0) {
      throw new TypeError('Migration identifiers must have a non-empty name');
    }
    if (
      !/^\d+/.test(name) ||
      !Number.isFinite(getNumericPrefix(name, logger))
    ) {
      throw new TypeError(`Migration ${id} must have a valid numeric prefix`);
    }
    if (names.has(name)) {
      throw new TypeError(`Duplicate migration name: ${name}`);
    }
    names.add(name);

    if (typeof source !== 'function' && !normalizeMigrationActions(source)) {
      throw new TypeError(`Migration ${id} must contain actions or a factory`);
    }
  }
}

async function loadMemoryMigrationUnits(
  migrations: MigrationMap,
  logger: Logger
): Promise<MigrationUnit[]> {
  const entries = Object.entries(migrations).toSorted(([a], [b]) =>
    compareMigrationFileNames(basename(a), basename(b), logger)
  );
  const units: MigrationUnit[] = [];
  for (const [id, source] of entries) {
    const actions = normalizeMigrationActions(
      typeof source === 'function' ? await source() : source
    );
    if (!actions) {
      throw new TypeError(
        `Migration factory ${id} must return migration actions`
      );
    }
    units.push({ id, filePaths: [], actions });
  }
  return units;
}

export async function loadMigrations(
  db: DBConnection,
  options: RunnerOption,
  logger: Logger
): Promise<Migration[]> {
  try {
    let shorthands: ColumnDefinitions = {};
    const migrations: Migration[] = [];

    const migrationUnits =
      options.migrations === undefined
        ? await loadMigrationUnits(
            options,
            await getMigrationFilePaths(options.dir, {
              ignorePattern: options.ignorePattern,
              useGlob: options.useGlob,
              logger,
            }),
            options.checkIntegrity || options.direction === 'rehash'
          )
        : await loadMemoryMigrationUnits(options.migrations, logger);
    for (const { id: filePath, actions } of migrationUnits) {
      shorthands = { ...shorthands, ...actions.shorthands };

      migrations.push(
        new Migration(
          db,
          filePath,
          actions,
          options,
          {
            ...shorthands,
          },
          logger
        )
      );
    }

    return migrations;
  } catch (error: unknown) {
    const source =
      options.migrations === undefined ? 'migration files' : 'migrations';
    if (error instanceof Error) {
      throw new TypeError(`Error loading ${source}: ${error.message}`, {
        cause: error,
      });
    }

    throw new Error(`Error loading ${source}: Unknown error`, {
      cause: error,
    });
  }
}

async function lock(
  db: DBConnection,
  lockValue: number = PG_MIGRATE_LOCK_ID,
  advisoryLockMode: AdvisoryLockMode = 'fail'
): Promise<void> {
  if (advisoryLockMode === 'wait') {
    await db.query('SELECT pg_advisory_lock($1)', [lockValue]);
    return;
  }

  const [result] = await db.select(
    'SELECT pg_try_advisory_lock($1) AS "lockObtained"',
    [lockValue]
  );

  if (!result.lockObtained) {
    throw new Error(
      "Another migration is already running. Advisory lock mode is set to 'fail'."
    );
  }
}

async function unlock(
  db: DBConnection,
  lockValue: number = PG_MIGRATE_LOCK_ID
): Promise<void> {
  const [result] = await db.select(
    'SELECT pg_advisory_unlock($1) AS "lockReleased"',
    [lockValue]
  );

  if (!result.lockReleased) {
    throw new Error('Failed to release migration lock');
  }
}

/**
 * `read_only_sql_transaction` - raised when a statement tries to write inside the read-only
 * transaction a dry run wraps itself in.
 */
const READ_ONLY_SQLSTATE = '25006';

/** CockroachDB schema changes failed after other transaction changes committed. */
const PARTIALLY_COMMITTED_SQLSTATE = 'XXA00';

const AUTOCOMMIT_BEFORE_DDL = 'autocommit_before_ddl';

/**
 * Read a session setting without failing when the server does not know it.
 */
async function getSetting(
  db: DBConnection,
  name: string
): Promise<string | undefined> {
  const [row] = await db.select(
    `SELECT current_setting('${name}', true) AS setting`
  );

  const setting: unknown = row?.setting;

  return typeof setting === 'string' && setting.length > 0
    ? setting.toLowerCase()
    : undefined;
}

function isSettingOff(value: string | undefined): boolean {
  return value === 'off' || value === 'false';
}

/**
 * Make sure DDL cannot end a dry-run or shared transaction early.
 *
 * CockroachDB v25 and newer default `autocommit_before_ddl` to `on`, which commits DDL
 * after committing the preceding transaction - including a read-only one. Measured
 * on v25.3.5: a `CREATE TABLE` inside `BEGIN; SET TRANSACTION READ ONLY;` was applied for
 * real. Turning the setting off restores the correct behavior, but a dry run that might not
 * be dry, or a shared transaction that DDL could end early, has to fail closed.
 *
 * Servers that do not know the setting at all (PostgreSQL, CockroachDB v23.2) keep DDL
 * inside the transaction and reject it in a read-only one, so there is nothing to do there.
 */
async function assertTransactionIsEnforceable(
  db: DBConnection,
  dryRun: boolean,
  setting: string | undefined
): Promise<void> {
  if (setting === undefined || isSettingOff(setting)) {
    return;
  }

  await db.query(`SET ${AUTOCOMMIT_BEFORE_DDL} = false`);

  const value = await getSetting(db, AUTOCOMMIT_BEFORE_DDL);

  // Once the server exposed the setting, require explicit confirmation that it is off.
  if (!isSettingOff(value)) {
    throw new Error(
      dryRun
        ? `Refusing to dry run: this server auto-commits DDL (${AUTOCOMMIT_BEFORE_DDL} = ${value}), so migrations could escape the read-only transaction and be applied for real.`
        : `Refusing to run with singleTransaction (--single-transaction): this server auto-commits DDL (${AUTOCOMMIT_BEFORE_DDL} = ${value}), so migrations could escape the shared transaction. Disable it for the role or database (e.g. ALTER ROLE ... SET ${AUTOCOMMIT_BEFORE_DDL} = false), or run without a shared transaction (singleTransaction: false / --no-single-transaction).`
    );
  }
}

async function getSearchPath(db: DBConnection): Promise<string | undefined> {
  const [row] = await db.select(
    "SELECT current_setting('search_path') AS setting"
  );

  const setting: unknown = row?.setting;

  return typeof setting === 'string' ? setting : undefined;
}

const TRANSACTION_STATUS = 'transaction_status';
const TRANSACTION_PROBE = 'node_pg_migrate.in_transaction';

/**
 * Whether a supplied client is inside a transaction of its caller.
 *
 * CockroachDB reports it in `transaction_status`. PostgreSQL has no such setting, so a
 * transaction-local one is set and read back: it only outlives its own statement inside
 * a transaction.
 */
async function isInTransaction(db: DBConnection): Promise<boolean> {
  const status = await getSetting(db, TRANSACTION_STATUS);

  if (status !== undefined) {
    return status !== 'notxn';
  }

  // A session-level value must not be mistaken for this transaction-local probe.
  const probeValue = randomUUID();
  await db.query(`SELECT set_config('${TRANSACTION_PROBE}', $1, true)`, [
    probeValue,
  ]);

  return (await getSetting(db, TRANSACTION_PROBE)) === probeValue;
}

async function createSchemas(
  db: DBConnection,
  schemas: ReadonlyArray<string>,
  dryRun: boolean,
  logger: Logger
): Promise<void> {
  if (dryRun) {
    for (const schema of schemas) {
      logger.info(`> Would create schema ${quote(schema)}`);
    }

    return;
  }

  await Promise.all(
    schemas.map((schema) =>
      db.query(`CREATE SCHEMA IF NOT EXISTS ${quote(schema)}`)
    )
  );
}

async function useSchemas(
  db: DBConnection,
  options: RunnerOption,
  dryRun: boolean,
  logger: Logger
): Promise<void> {
  if (!options.schema) {
    return;
  }

  const schemas = getSchemas(options.schema);
  if (options.createSchema) {
    await createSchemas(db, schemas, dryRun, logger);
  }
  await db.query(`SET search_path TO ${schemas.map(quote).join(', ')}`);
}

interface QueryParameters {
  values: unknown[];

  /**
   * Adds `value` to `values` and returns its placeholder.
   */
  bind: (value: unknown) => string;
}

/**
 * The values of a parameterized query. Each placeholder is handed out as its value is bound,
 * so the numbering always matches, however the conditions using them are ordered.
 */
function queryParameters(): QueryParameters {
  const values: unknown[] = [];

  return { values, bind: (value) => `$${values.push(value)}` };
}

/**
 * `FROM` and `WHERE` for the relations named `name` (a placeholder) that also meet
 * `conditions`, looked up in the system catalogs. Not in `information_schema`: it only shows
 * objects the connected role holds privileges on, so a role without a grant on an existing
 * migrations table would be told it does not exist, try to create it and fail with "already
 * exists" rather than a permissions error.
 */
function relationsNamed(name: string, ...conditions: string[]): string {
  const where = [`c.relname = ${name}`, ...conditions].join(' AND ');

  return `FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE ${where}`;
}

/**
 * The relation kinds `information_schema.tables` lists: tables, partitioned tables, views and
 * foreign tables.
 */
const LISTED_RELATION_KINDS = "c.relkind IN ('r', 'p', 'v', 'f')";

/**
 * The run's own migrations table, as `information_schema.tables` would list it.
 */
function ownMigrationsTable(
  options: RunnerOption,
  { bind }: QueryParameters
): string {
  return relationsNamed(
    bind(options.migrationsTable),
    LISTED_RELATION_KINDS,
    `n.nspname = ${bind(getMigrationTableSchema(options))}`
  );
}

/**
 * Whether the table storing which migrations have been run already exists.
 *
 * This is a plain `SELECT`, so it is also safe inside the read-only transaction a dry run
 * uses - unlike querying the table itself, which would raise `42P01` and poison the
 * transaction for every statement that follows.
 */
async function migrationsTableExists(
  db: DBConnection,
  options: RunnerOption
): Promise<boolean> {
  const parameters = queryParameters();
  const migrationTables = await db.select(
    `SELECT 1 ${ownMigrationsTable(options, parameters)}`,
    parameters.values
  );

  return migrationTables?.length === 1;
}

async function ensureMigrationsTable(
  db: DBConnection,
  options: RunnerOption,
  hasMigrationsTable: boolean,
  hasHashColumn: boolean
): Promise<void> {
  try {
    const fullTableName = getMigrationTableName(options);

    if (hasMigrationsTable) {
      const parameters = queryParameters();
      const primaryKeyConstraints = await db.select(
        `SELECT 1 FROM pg_catalog.pg_constraint WHERE contype = 'p' AND conrelid = (SELECT c.oid ${ownMigrationsTable(options, parameters)})`,
        parameters.values
      );

      if (!primaryKeyConstraints || primaryKeyConstraints.length !== 1) {
        await db.query(
          `ALTER TABLE ${fullTableName} ADD PRIMARY KEY (${idColumn})`
        );
      }
      if (options.checkIntegrity && !hasHashColumn) {
        await db.query(
          `ALTER TABLE ${fullTableName} ADD COLUMN ${migrationHashColumn} text`
        );
      }
    } else {
      const integrityColumn = options.checkIntegrity
        ? `, ${migrationHashColumn} text`
        : '';
      await db.query(
        `CREATE TABLE ${fullTableName} (${idColumn} SERIAL PRIMARY KEY, ${nameColumn} varchar(255) NOT NULL, ${runOnColumn} timestamp NOT NULL${integrityColumn})`
      );
    }
  } catch (error: any) {
    throw new Error(`Unable to ensure migrations table: ${error.stack}`, {
      cause: error,
    });
  }
}

/**
 * Use ID order only when PostgreSQL's backing sequence is configured to issue increasing
 * values across sessions. CockroachDB can expose identity columns and nextval defaults for
 * histories where ID order is unsafe, so keep its timestamp order.
 */
async function getMigrationHistoryOrderBy(
  db: DBConnection,
  options: RunnerOption
): Promise<string> {
  const timestampOrder = `ORDER BY ${runOnColumn}, ${idColumn}`;
  const types = { getTypeParser: () => (value: string) => value };
  // Check catalog access first to avoid permission errors that would abort a dry run or a
  // caller-owned transaction. The lookup needs no privilege on the sequence itself.
  const [inspection] = await db.select({
    text: `SELECT CASE WHEN pg_catalog.current_setting('${TRANSACTION_STATUS}', true) IS NULL THEN
  pg_catalog.has_table_privilege('pg_catalog.pg_attribute', 'SELECT')
  AND pg_catalog.has_table_privilege('pg_catalog.pg_attrdef', 'SELECT')
  AND pg_catalog.has_table_privilege('pg_catalog.pg_depend', 'SELECT')
  AND pg_catalog.has_table_privilege('pg_catalog.pg_sequence', 'SELECT')
  AND pg_catalog.has_function_privilege('pg_catalog.pg_get_expr(pg_catalog.pg_node_tree, pg_catalog.oid)', 'EXECUTE')
ELSE false END AS "canInspectSequence"`,
    types,
  });
  if (inspection?.canInspectSequence !== 't') {
    return timestampOrder;
  }

  const parameters = queryParameters();
  const table = ownMigrationsTable(options, parameters);
  // Identity sequences depend on their column. For a default, follow the expression's
  // dependency on the actual sequence, which may be unowned or differ from the owned one.
  const columns = await db.select({
    text: `SELECT a.attidentity AS identity, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS "defaultExpression",
       s.seqincrement AS increment, s.seqcache AS cache, s.seqcycle AS cycle
FROM pg_catalog.pg_attribute a
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
JOIN pg_catalog.pg_depend dep ON dep.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND (
  (a.attidentity IN ('a', 'd') AND dep.classid = dep.refclassid
    AND dep.refobjid = a.attrelid AND dep.refobjsubid = a.attnum AND dep.deptype IN ('a', 'i'))
  OR
  (a.attidentity = '' AND dep.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass
    AND dep.objid = d.oid AND dep.refobjsubid = 0 AND dep.deptype = 'n')
)
JOIN pg_catalog.pg_sequence s ON s.seqrelid = CASE WHEN a.attidentity = '' THEN dep.refobjid ELSE dep.objid END
WHERE a.attrelid = (SELECT c.oid ${table})
AND a.attname = ${parameters.bind(idColumn)} AND NOT a.attisdropped
AND a.atttypid IN ('pg_catalog.int2'::pg_catalog.regtype, 'pg_catalog.int4'::pg_catalog.regtype, 'pg_catalog.int8'::pg_catalog.regtype)
AND NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_depend f
  WHERE f.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass AND f.objid = d.oid
  AND f.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
)`,
    values: parameters.values,
    types,
  });
  if (columns.length !== 1) {
    return timestampOrder;
  }

  const [{ identity, defaultExpression, increment, cache, cycle }] = columns;
  // A direct nextval default deparses with a regclass literal. The query also excludes
  // defaults that depend on a user-defined function, including one named nextval.
  const usesSequence =
    identity === 'a' ||
    identity === 'd' ||
    (typeof defaultExpression === 'string' &&
      /^(?:pg_catalog\.)?nextval\(E?'(?:[^'\\]|''|\\[\s\S])*'::(?:pg_catalog\.)?regclass\)$/i.test(
        defaultExpression
      ));

  return usesSequence &&
    typeof increment === 'string' &&
    /^[1-9]\d*$/.test(increment) &&
    cache === '1' &&
    cycle === 'f'
    ? `ORDER BY ${idColumn}`
    : timestampOrder;
}

async function hasMigrationHashColumn(
  db: DBConnection,
  options: RunnerOption
): Promise<boolean> {
  const parameters = queryParameters();
  const column = await db.select(
    `SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = (SELECT c.oid ${ownMigrationsTable(options, parameters)}) AND attname = '${migrationHashColumn}' AND NOT attisdropped`,
    parameters.values
  );
  return column.length > 0;
}

async function shouldWarnAboutMissingHash(
  db: DBConnection,
  options: RunnerOption
): Promise<boolean> {
  // A failed catalog query can abort the caller's transaction. Unchecked
  // writers need no SELECT privilege on the hash column or its metadata.
  const access = await db.select(
    "SELECT 1 WHERE pg_catalog.has_table_privilege('pg_catalog.pg_attribute', 'SELECT')"
  );
  return access.length > 0 && hasMigrationHashColumn(db, options);
}

/** Use one ordering policy for status, execution, integrity checks and both redo phases. */
async function getRunMigrations(
  db: DBConnection,
  options: RunnerOption,
  details: 'name' | 'status' | 'hash' = 'name'
): Promise<HistoryEntry[]> {
  const orderBy = await getMigrationHistoryOrderBy(db, options);
  const from = `FROM ${getMigrationTableName(options)} ${orderBy}`;
  if (details === 'status') {
    return (
      await db.select({
        text: `SELECT ${nameColumn}, floor(extract(epoch FROM ${runOnColumn}::timestamptz) * 1000) AS "runOn" ${from}`,
        types: { getTypeParser: () => (value: string) => value },
      })
    ).map(({ name, runOn }: { name: string; runOn: string }) => ({
      name,
      runOn: new Date(Number(runOn)),
    }));
  }
  const hash = details === 'hash' ? `, ${migrationHashColumn} AS hash` : '';
  return db.select(`SELECT ${nameColumn}${hash} ${from}`);
}

/**
 * Whether the user pointed the run at a schema, rather than it falling back to the default.
 */
function isSchemaChosen(options: RunnerOption): boolean {
  return !options.schemaIsDefault && toArray(options.schema).some(Boolean);
}

interface MigrationsTableLocation {
  schema: string;

  /**
   * Whether the connected role may read the table, and so tell whether it records anything.
   */
  readable: boolean;
}

/**
 * The columns every migrations table has. A table in another schema only counts as a history
 * when it has all of them: an unrelated table that merely shares a generic name such as
 * `migrations` is not one, and pointing the run at it would fail.
 */
const MIGRATIONS_TABLE_COLUMNS = [idColumn, nameColumn, runOnColumn];

/**
 * Whether the migrations table in `schema` records anything. Unlike the catalog lookups, this
 * reads the table itself: the catalog has just shown that it exists and that this role may read
 * it, so it cannot raise the `42P01` that would poison a dry run's read-only transaction.
 */
async function recordsMigrations(
  db: DBConnection,
  options: RunnerOption,
  schema: string
): Promise<boolean> {
  const rows = await db.select(
    `SELECT 1 FROM ${getMigrationTableName(options, schema)} LIMIT 1`
  );

  return rows.length > 0;
}

/**
 * Look for the migration history this run would otherwise ignore: a table named like the
 * migrations table, in another schema, that already records migrations - or that this role
 * cannot read, and so might.
 *
 * Where to look depends on how the run was pointed at its own table. A `migrationsSchema`
 * is taken at its word. Without one, the table follows the first `schema`: when the user
 * chose those schemas, other schemas belong to other tenants and only the rest of the list
 * is searched (a reordered list moves the table); when the schema is only a fallback, any
 * schema may hold the history.
 */
async function findHistoryElsewhere(
  db: DBConnection,
  options: RunnerOption
): Promise<MigrationsTableLocation | undefined> {
  if (options.migrationsSchema !== undefined) {
    return undefined;
  }

  const schema = getMigrationTableSchema(options);
  const searched = isSchemaChosen(options)
    ? getSchemas(options.schema).filter((s) => s !== schema)
    : undefined;

  if (searched?.length === 0) {
    return undefined;
  }

  const parameters = queryParameters();
  const name = parameters.bind(options.migrationsTable);
  const conditions = [
    // Local tables only: a view is not a history, and a foreign table would be read on another
    // server, failing the run whenever that server is down.
    "c.relkind IN ('r', 'p')",
    `n.nspname <> ${parameters.bind(schema)}`,
    String.raw`n.nspname NOT LIKE 'pg\_%'`,
    "n.nspname NOT IN ('information_schema', 'crdb_internal')",
    `(SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = ANY(${parameters.bind(MIGRATIONS_TABLE_COLUMNS)}::text[]) AND NOT a.attisdropped) = ${MIGRATIONS_TABLE_COLUMNS.length}`,
  ];

  if (searched) {
    conditions.push(`n.nspname = ANY(${parameters.bind(searched)}::text[])`);
  }

  const tables: MigrationsTableLocation[] = await db.select(
    `SELECT n.nspname AS "schema", has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT') AS "readable" ${relationsNamed(name, ...conditions)} ORDER BY n.nspname`,
    parameters.values
  );

  for (const table of tables) {
    if (
      !table.readable ||
      (await recordsMigrations(db, options, table.schema))
    ) {
      return table;
    }
  }

  return undefined;
}

/**
 * Why a run that finds no history where it looks is refused, and which options point it at the
 * history found elsewhere - or start a new one on purpose.
 */
function describeHistoryElsewhere(
  options: RunnerOption,
  history: MigrationsTableLocation,
  hasMigrationsTable: boolean,
  purpose: 'run' | 'status'
): string {
  const schema = getMigrationTableSchema(options);
  const found = history.schema;
  // Starting a new history is offered through `--migrations-schema` in both cases: unlike
  // `--schema`, it does not also change the `search_path` a run without a schema leaves alone.
  const hint = isSchemaChosen(options)
    ? `The migrations table follows the first \`--schema\` entry, and "${found}" is further down that list. To continue that history, pass \`--migrations-schema ${found}\` (or list "${found}" first)`
    : `No schema was configured, so "${schema}" is only the fallback. To continue that history, pass \`--schema ${found}\` (or \`--migrations-schema ${found}\` if only the migrations table lives there)`;

  const lead =
    purpose === 'status' ? 'Cannot determine status' : 'Refusing to run';
  const reason =
    purpose === 'status'
      ? 'The configured location would give an incomplete migration status.'
      : 'Carrying on would start the history over and could apply migrations that have already run.';

  return `${lead}: the migrations table ${getMigrationTableName(options)} ${hasMigrationsTable ? 'is empty' : 'does not exist'}, but ${getMigrationTableName(options, found)} ${history.readable ? 'already records migrations' : 'exists and cannot be read by this role'}. ${reason} ${hint}; to start a new one in "${schema}", pass \`--migrations-schema ${schema}\`. From the API, use the \`schema\` and \`migrationsSchema\` options.`;
}

interface MigrationHistory {
  hasMigrationsTable: boolean;
  appliedMigrations: HistoryEntry[];
  hasHashColumn: boolean;
}

/**
 * Read which migrations have been run, once it is clear the history really is where the run
 * looks for it. That place only comes from configuration: when the migrations table there is
 * missing or empty while another schema holds a history, starting over would replay every
 * migration - failing half-way (`relation "…" does not exist`) or silently duplicating
 * objects into the wrong schema. The run is refused instead, before it has created anything.
 */
async function readMigrationHistory(
  db: DBConnection,
  options: RunnerOption,
  purpose: 'run' | 'status'
): Promise<MigrationHistory> {
  const hasMigrationsTable = await migrationsTableExists(db, options);
  const hasHashColumn =
    hasMigrationsTable &&
    purpose === 'run' &&
    (options.checkIntegrity || options.direction === 'rehash') &&
    (await hasMigrationHashColumn(db, options));
  const appliedMigrations = hasMigrationsTable
    ? await getRunMigrations(
        db,
        options,
        purpose === 'status' ? 'status' : hasHashColumn ? 'hash' : 'name'
      )
    : [];
  const history =
    appliedMigrations.length === 0
      ? await findHistoryElsewhere(db, options)
      : undefined;

  if (history) {
    throw new Error(
      describeHistoryElsewhere(options, history, hasMigrationsTable, purpose)
    );
  }

  return { hasMigrationsTable, appliedMigrations, hasHashColumn };
}

/**
 * Read the history and load the migration files together - loading touches no database - but
 * report the history check's verdict first: a refusal matters more than a migration file that
 * fails to load.
 */
async function readHistoryAndMigrations(
  db: DBConnection,
  options: RunnerOption,
  logger: Logger,
  purpose: 'run' | 'status',
  migrationDb: DBConnection = db
): Promise<[MigrationHistory, Migration[]]> {
  const [history, migrations] = await Promise.allSettled([
    readMigrationHistory(db, options, purpose),
    loadMigrations(migrationDb, options, logger),
  ]);

  if (history.status === 'rejected') {
    throw history.reason;
  }

  if (migrations.status === 'rejected') {
    throw migrations.reason;
  }

  return [history.value, migrations.value];
}

function getMigrationsToRun(
  options: RunnerOption,
  runNames: string[],
  migrations: Migration[]
): Migration[] {
  if (options.direction === 'down') {
    const downMigrations: Array<string | Migration> = runNames
      .filter(
        (migrationName) => !options.file || options.file === migrationName
      )
      .map(
        (migrationName) =>
          migrations.find(({ name }) => name === migrationName) || migrationName
      );

    const { count = 1 } = options;

    const toRun = (
      options.timestamp
        ? downMigrations.filter(
            (migration) =>
              typeof migration === 'object' && migration.timestamp >= count
          )
        : downMigrations.slice(-Math.abs(count))
    ).toReversed();

    const deletedMigrations = toRun.filter(
      (migration): migration is string => typeof migration === 'string'
    );

    if (deletedMigrations.length > 0) {
      const deletedMigrationsStr = deletedMigrations.join(', ');
      throw new Error(
        `Definitions of migrations ${deletedMigrationsStr} have been deleted.`
      );
    }

    return toRun.filter(
      (migration): migration is Migration => typeof migration === 'object'
    );
  }

  const upMigrations = migrations.filter(
    ({ name }) =>
      !runNames.includes(name) && (!options.file || options.file === name)
  );

  const { count = Number.POSITIVE_INFINITY } = options;

  return options.timestamp
    ? upMigrations.filter(({ timestamp }) => timestamp <= count)
    : upMigrations.slice(0, Math.abs(count));
}

function checkOrder(runNames: string[], migrations: Migration[]): void {
  const len = Math.min(runNames.length, migrations.length);

  for (let i = 0; i < len; i += 1) {
    const runName = runNames[i];
    const migrationName = migrations[i].name;

    if (runName !== migrationName) {
      throw new Error(
        `Not run migration ${migrationName} is preceding already run migration ${runName}`
      );
    }
  }
}

export type MigrationDirection = 'up' | 'down';

function hasSqlState(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

function getLogger(options: RunnerOption): Logger {
  const { log, logger, verbose } = options;

  let loggerObject: Logger = console;

  if (typeof logger === 'object') {
    loggerObject = logger;
  } else if (typeof log === 'function') {
    loggerObject = {
      debug: log,
      info: log,
      warn: log,
      error: log,
    };
  }

  return verbose
    ? loggerObject
    : {
        debug: undefined,
        info: loggerObject.info.bind(loggerObject),
        warn: loggerObject.warn.bind(loggerObject),
        error: loggerObject.error.bind(loggerObject),
      };
}

function getDatabase(options: RunnerOption, logger: Logger): DBConnection {
  const dbClient = 'dbClient' in options ? options.dbClient : undefined;
  const databaseUrl =
    'databaseUrl' in options ? options.databaseUrl : undefined;
  const connection = dbClient ?? databaseUrl;

  if (connection == null) {
    throw new Error('You must provide either a databaseUrl or a dbClient');
  }

  if (
    typeof options.migrationsTable !== 'string' ||
    options.migrationsTable.length === 0
  ) {
    throw new TypeError('migrationsTable must be a non-empty string');
  }

  if (options.migrationsSchema === '') {
    throw new TypeError(
      'migrationsSchema must be a non-empty string when supplied'
    );
  }

  validateMigrationSource(options, logger);

  return Db(connection, logger);
}

/**
 * Inspect history without running migration actions, setting up schemas or taking a lock.
 * Loaders (including module imports and in-memory factories) still run to identify migrations.
 */
export async function getMigrationStatus(
  options: MigrationStatusOptions
): Promise<MigrationStatus[]> {
  const runnerOptions: RunnerOption = { ...options, direction: 'up' };
  const logger = getLogger(runnerOptions);
  const db = getDatabase(runnerOptions, logger);

  try {
    await db.createConnection();
    const [{ appliedMigrations }, migrations] = await readHistoryAndMigrations(
      db,
      runnerOptions,
      logger,
      'status'
    );
    const available = new Set(migrations.map(({ name }) => name));
    const applied = new Set(appliedMigrations.map(({ name }) => name));

    return [
      ...appliedMigrations.map(({ name, runOn }): MigrationStatus => ({
        name,
        status: available.has(name) ? 'applied' : 'missing',
        runOn,
      })),
      ...migrations
        .filter(({ name }) => !applied.has(name))
        .map(({ name }): MigrationStatus => ({ name, status: 'pending' })),
    ];
  } finally {
    if (db.connected()) {
      await db.close();
    }
  }
}

export async function runner(options: RunnerOption): Promise<RunMigration[]> {
  const logger = getLogger(options);
  if (
    options.direction === 'rehash' &&
    (options.fake ||
      options.file !== undefined ||
      options.count !== undefined ||
      options.timestamp)
  ) {
    throw new Error(
      'rehash accepts all applied migrations and cannot be combined with fake, file, count or timestamp.'
    );
  }
  const db = getDatabase(options, logger);
  const dbClient = 'dbClient' in options ? options.dbClient : undefined;
  const dryRun = Boolean(options.dryRun);
  let readOnlyTransaction = false;
  let previewSavepoint = false;
  let lockAcquired = false;
  let ddlAutocommit: string | undefined;
  let searchPath: string | undefined;

  try {
    await db.createConnection();

    const rehash = options.direction === 'rehash';
    const callerTransaction = Boolean(
      dbClient &&
      (options.schema || rehash || (dryRun && options.checkIntegrity)) &&
      (await isInTransaction(db))
    );
    if (dbClient && options.schema && !rehash && !callerTransaction) {
      // A supplied client goes back to its caller, often a pool, so what runs on
      // it next must not end up in the schemas of the migrations.
      //
      // Inside a transaction of the caller the path may be a SET LOCAL one, with the
      // session's own path out of sight behind it. Putting that value back would make
      // it the session's once the transaction ends, so such a client is left alone.
      searchPath = await getSearchPath(db);
    }

    if (dryRun || options.singleTransaction || (rehash && callerTransaction)) {
      // Capture the caller's setting before SET, so even failed verification can restore it.
      ddlAutocommit = await getSetting(db, AUTOCOMMIT_BEFORE_DDL);
      await assertTransactionIsEnforceable(db, dryRun, ddlAutocommit);
    }

    let migrationDb = db;
    if (dryRun && callerTransaction && (options.checkIntegrity || rehash)) {
      // A savepoint restores local setup but cannot enforce read-only access.
      // Keep explicit down actions off the caller's connection as well.
      const refuseAccess = (): never => {
        throw new Error(
          'Cannot use pgm.db during an integrity preview in a caller-owned transaction. Use an idle client to preview a down action that reads the database.'
        );
      };
      migrationDb = { ...db, query: refuseAccess, select: refuseAccess };
      await db.query('SAVEPOINT pgm_integrity_preview');
      previewSavepoint = true;
    } else if (dryRun) {
      // From here on the database itself refuses every write, including the ones we do not
      // control: a migration reaching for `pgm.db.query('DROP TABLE ...')` is stopped by
      // the server rather than by our own honor system.
      await db.query('BEGIN');
      readOnlyTransaction = true;
      await db.query('SET TRANSACTION READ ONLY');
    }

    // A dry run never writes, so it has nothing to serialize against - and it must not be
    // able to block a real deployment while it prints.
    if (!options.noLock && !dryRun) {
      await lock(db, options.lockValue, options.advisoryLockMode);
      lockAcquired = true;
    }

    // Before anything is created: a run that is refused must leave the database as it was.
    const [
      { hasMigrationsTable, appliedMigrations, hasHashColumn },
      migrations,
    ] = await readHistoryAndMigrations(db, options, logger, 'run', migrationDb);
    const runNames = appliedMigrations.map(({ name }) => name);

    if (options.checkIntegrity || options.direction === 'rehash') {
      const hashes = await checkMigrationHashes(
        appliedMigrations,
        migrations,
        options,
        logger
      );
      if (options.direction === 'rehash') {
        return await rehashMigrations(
          db,
          options,
          logger,
          migrations,
          hashes,
          hasHashColumn,
          callerTransaction
        );
      }
    }

    await useSchemas(db, options, dryRun, logger);

    if (options.migrationsSchema && options.createMigrationsSchema) {
      await createSchemas(db, [options.migrationsSchema], dryRun, logger);
    }

    if (dryRun) {
      if (!hasMigrationsTable) {
        logger.info(
          `> Would create migrations table ${getMigrationTableName(options)}`
        );
      }
    } else {
      await ensureMigrationsTable(
        db,
        options,
        hasMigrationsTable,
        hasHashColumn
      );
    }

    if (options.checkOrder !== false) {
      checkOrder(runNames, migrations);
    }

    const direction = options.direction === 'redo' ? 'down' : options.direction;
    const toRun: Migration[] = getMigrationsToRun(
      { ...options, direction },
      runNames,
      migrations
    );

    if (toRun.length === 0 && options.direction !== 'redo') {
      logger.info('No migrations to run!');
      return [];
    }

    const method = options.fake ? 'markAsRun' : 'apply';
    const run = async (
      batch: Migration[],
      batchDirection: MigrationDirection
    ) => {
      if (batch.length === 0) {
        logger.info(
          options.direction === 'redo' && batchDirection === 'down'
            ? 'No migrations to revert!'
            : 'No migrations to run!'
        );
        return;
      }

      logger.info('> Migrating files:');
      for (const migration of batch) {
        logger.info(`> - ${migration.name}`);
      }
      const warnAboutHash =
        batchDirection === 'up' &&
        !dryRun &&
        !options.checkIntegrity &&
        hasMigrationsTable &&
        (await shouldWarnAboutMissingHash(db, options));
      for (const migration of batch) {
        await migration[method](batchDirection);
        if (warnAboutHash) {
          logger.warn(
            `> Recorded ${migration.name} without migration_hash. Review with rehash --dry-run before accepting a new baseline. Use --check-integrity on future runs.`
          );
        }
      }
    };

    const applyMigrations = async (): Promise<Migration[]> => {
      await run(toRun, direction);

      if (options.direction === 'redo') {
        // Keep the history location even if reverting emptied its table.
        const upOptions: RunnerOption = {
          ...options,
          direction: 'up',
          count: Number.POSITIVE_INFINITY,
          timestamp: false,
          migrationsSchema: getMigrationTableSchema(options),
          createMigrationsSchema: false,
        };
        await useSchemas(db, upOptions, dryRun, logger);
        const reverted = new Set(toRun.map(({ name }) => name));
        const remainingNames = dryRun
          ? runNames.filter((name) => !reverted.has(name))
          : (await getRunMigrations(db, upOptions)).map(({ name }) => name);
        // Reuse the definitions checked under the lock. Reverted rows must use their
        // verified up commands even when a factory returns different actions on reload.
        const upMigrations = options.checkIntegrity
          ? migrations
          : await loadMigrations(db, upOptions, logger);

        if (options.checkOrder !== false) {
          checkOrder(remainingNames, upMigrations);
        }

        const toApply = getMigrationsToRun(
          upOptions,
          remainingNames,
          upMigrations
        );
        await run(toApply, 'up');
        return [...toRun, ...toApply];
      }

      return toRun;
    };

    let applied: Migration[];
    try {
      if (
        (options.fake && options.direction !== 'redo') ||
        dryRun ||
        !options.singleTransaction
      ) {
        // Preserve fake up/down behavior; fake redo honors singleTransaction across both phases.
        //
        // A dry run is already inside its own read-only transaction; opening another one
        // and committing it would end exactly the guarantee it is there to provide.
        applied = await applyMigrations();
      } else {
        await db.query('BEGIN');

        try {
          applied = await applyMigrations();
          await db.query('COMMIT');
        } catch (error) {
          logger.warn(
            hasSqlState(error, PARTIALLY_COMMITTED_SQLSTATE)
              ? '> CockroachDB reported a partially committed transaction (XXA00). ROLLBACK cannot undo committed changes; inspect schema, data and migration history before retrying.'
              : '> Rolling back attempted migration ...'
          );
          await db.query('ROLLBACK').catch((rollbackError: unknown) => {
            logger.warn(
              rollbackError instanceof Error
                ? rollbackError.message
                : String(rollbackError)
            );
          });
          throw error;
        }
      }
    } catch (error) {
      if (dryRun && hasSqlState(error, READ_ONLY_SQLSTATE)) {
        throw new Error(
          'This migration writes to the database directly (e.g. through `pgm.db.query(...)`), which a dry run refuses: it holds a read-only transaction so that nothing can be applied. Run without `--dry-run` to apply it.',
          { cause: error }
        );
      }

      throw error;
    }

    return applied.map((m) => ({
      path: m.path,
      name: m.name,
      timestamp: m.timestamp,
    }));
  } finally {
    if (db.connected()) {
      if (previewSavepoint) {
        try {
          await db.query('ROLLBACK TO SAVEPOINT pgm_integrity_preview');
          await db.query('RELEASE SAVEPOINT pgm_integrity_preview');
        } catch (error) {
          logger.warn(String(error));
        }
      }
      if (readOnlyTransaction) {
        // Ends the read-only transaction. It cannot have changed anything, but leaving it
        // open would strand the session for an externally provided client.
        await db.query('ROLLBACK').catch((error: unknown) => {
          logger.warn(error instanceof Error ? error.message : String(error));
        });
      }

      if (lockAcquired) {
        await unlock(db, options.lockValue).catch((error: unknown) => {
          logger.warn(error instanceof Error ? error.message : String(error));
        });
      }

      if (searchPath !== undefined) {
        // The client was outside a transaction, so this is the session's own path:
        // setting it again is right whatever the run or a migration did to it.
        await db
          .query("SELECT set_config('search_path', $1, false)", [searchPath])
          .catch((error: unknown) => {
            logger.warn(
              `Unable to restore search_path: ${error instanceof Error ? error.message : String(error)}`
            );
          });
      }

      if (
        dbClient &&
        ddlAutocommit !== undefined &&
        !isSettingOff(ddlAutocommit)
      ) {
        await db
          .query(`SET ${AUTOCOMMIT_BEFORE_DDL} = ${escapeValue(ddlAutocommit)}`)
          .catch((error: unknown) => {
            logger.warn(
              `Unable to restore ${AUTOCOMMIT_BEFORE_DDL}: ${error instanceof Error ? error.message : String(error)}`
            );
          });
      }

      await db.close();
    }
  }
}
