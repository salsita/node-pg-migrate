# Programmatic API

Alongside command line, you can use `node-pg-migrate` also programmatically. It exports runner function,
which takes options argument with the following structure (similar to [command line arguments](cli.md#configuration)):

## Example

For a directory structure of

```
.
├── migrations
│   ├── 00_init.sql
│   └── 01_foobar.sql
└── run_migrations.js
```

this will run migrations from `migrations/` directory:

```javascript
import { runner } from 'node-pg-migrate';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

await runner({
  databaseUrl: process.env.DATABASE_URL,
  dir: `${import.meta.dirname}/migrations`,
  migrationsTable: 'pgmigrations',
  direction: 'up',
  verbose: true,
});
```

For `direction: 'redo'`, the runner reverts the migrations selected by `count`, `timestamp`,
or `file`, then applies pending migrations on the same connection while retaining its
advisory lock. With `file`, reapplication remains limited to that migration; otherwise, it
includes all pending migrations. Set `singleTransaction: true` explicitly to wrap both phases in one
transaction. On PostgreSQL, a failure in either phase rolls back the attempted changes and
history updates.
The result lists reverted migrations followed by applied migrations.

With `singleTransaction: false` or an omitted option, migrations use individual transactions.
Calling `pgm.noTransaction()` also breaks a shared transaction. These modes can retain
committed changes after a later failure. See the [CLI transaction behavior](cli).

CockroachDB [does not provide full atomicity for DDL](https://www.cockroachlabs.com/docs/v25.3/online-schema-changes).
For `singleTransaction: true` and dry runs, the runner disables and verifies
`autocommit_before_ddl` before setup or migrations, refusing to continue if it cannot be disabled.
If the runner changes this setting on a supplied `dbClient`, it restores the enabled setting
after cleanup, on success or failure; restoration failures are logged without replacing the run's result or error.
This prevents DDL from ending the shared transaction early, but schema changes can still fail
at commit with `XXA00` after other changes have committed. The runner preserves that error and
warns that rollback cannot undo committed changes: inspect the schema, data and migration history
before retrying.

The shared transaction follows CockroachDB's [transactional DDL limitations](https://www.cockroachlabs.com/docs/v25.3/online-schema-changes#schema-changes-within-transactions).
For a table that existed before the transaction, an `UPDATE` cannot reference a column
added during that transaction, including by another migration in the same run. For this pattern, use
`pgm.noTransaction()`, or `singleTransaction: false` with `autocommit_before_ddl` enabled.
Both opt-outs can retain committed changes after a later failure.

Outside dry runs, `singleTransaction: false` or an omitted option leaves `autocommit_before_ddl`
unchanged. When enabled (the [v25 default](https://www.cockroachlabs.com/docs/v25.3/session-variables)),
DDL commits the preceding transaction before executing, even inside a migration's own
transaction; a failed run can retain changes and history updates.

Both phases share a session. Session-level `SET` statements in a down migration carry over
into reapplication, including changes to the role or `lock_timeout`. When `schema` is
configured, the runner reapplies its schema setup and `search_path` before the up phase;
otherwise, changes to `search_path` also carry over.

## Migration integrity

Set `checkIntegrity: true` on `runner()` to verify every applied migration and record
the generated SQL hash for each new up migration. For example:

```typescript
import { runner } from 'node-pg-migrate';

const options = {
  databaseUrl: 'postgres://localhost/myapp',
  dir: 'migrations',
  migrationsTable: 'pgmigrations',
};

await runner({ ...options, direction: 'up', checkIntegrity: true });
```

For an existing history, first review the current migrations and their helpers.
Use `rehash` to accept the generated up SQL for all applied migrations. A normal
checked run requires a matching reference for each of them.

```typescript
await runner({ ...options, direction: 'rehash', dryRun: true, verbose: true });
await runner({ ...options, direction: 'rehash' }); // Accept the baseline
```

The preview logs changed, missing, unsupported and unchanged hashes separately.
Set `verbose: true` to include current up SQL for changed migrations. The result of
`rehash` (including `dryRun`) lists the accepted or previewed migrations and returns
an empty array when there is no applied history. An unchecked insert leaves the
hash empty. See [Adopting or replacing the baseline](cli#adopting-or-replacing-the-baseline)
for recovery.

With a supplied client already in a transaction, `rehash` uses a savepoint
for the update. Commit the surrounding transaction to publish the new hashes.
On CockroachDB, initialize a legacy history using an idle connection so the new
column can commit before updating it.

Checking regenerates the up SQL of every applied migration. These actions must
be deterministic and cannot use `pgm.db`. Explicit down actions can use the
connection after verification. For a dry run that reads from a down action,
supply an idle client or a database URL so the runner can start a read-only
transaction. Inside an existing caller transaction a checked preview uses a
savepoint and blocks direct database access, including reads in down actions.

Use the same source and SQL-generation options as your deployments, including
`migrations` for an in-memory map or `migrationLoaderStrategies` for grouped SQL.
See [Migration integrity](cli#migration-integrity) for the hash format, deterministic
action contract, filters and transaction behavior.

## Migration status

`getMigrationStatus()` returns the same status information as the
[`status` command](cli#migration-status), without running migration actions:

```typescript
import { getMigrationStatus } from 'node-pg-migrate';

const migrations = await getMigrationStatus({
  databaseUrl: 'postgres://localhost/myapp',
  dir: 'migrations',
  migrationsTable: 'pgmigrations',
});
// [{ name: '001_init', status: 'applied',
//    runOn: new Date('2026-10-14T12:00:00.000Z') },
//  { name: '002_add_users', status: 'pending' }]
```

The exported `MigrationStatusOptions` type accepts connection (`databaseUrl` or
`dbClient`), history location (`migrationsTable`, `migrationsSchema`, `schema`,
`schemaIsDefault`), source (`dir` or `migrations`, plus the applicable discovery/loader
options), and logging options from `runner`. It requires no `direction` and accepts
no execution options such as `count`, `fake` or `dryRun`.

Each `MigrationStatus` contains `name` and `status`: `applied`, `pending`, or `missing`
(recorded as applied but absent from the source). Applied/missing entries also
include `runOn?: Date`, the application time recorded in the history table;
this remains a `Date` even when the application registers custom `pg` type parsers.
Pending entries have no date. The history table stores timestamps without a time
zone, so `runOn` interprets them using the database session's `TimeZone`; if this
differs from the session that recorded them, the original instant cannot be
recovered reliably.

Applied and missing entries follow
[history order](upgrading#applied-migration-history-order). PostgreSQL uses `id`
order when the role can verify that a built-in integer ID uses an identity or
direct `nextval()` sequence with a positive increment, `CACHE 1`, and `NO CYCLE`.
All other histories, including CockroachDB histories, use `run_on`, then `id`.
Pending entries follow in migration order. The function returns an empty array
when neither source nor history contains migrations.

The function shares the runner's history-location checks and loaders, including grouped
SQL and in-memory factories. It does not invoke migration actions or write to the database;
module-level code, custom loaders and factories still execute. Connections it creates are
closed on success or failure; a supplied `dbClient` remains open, and its transaction and
`search_path` are left unchanged. No advisory lock is taken.

## In-memory migrations

Use `migrations` instead of `dir` to supply migrations already imported by your
application, including applications that bundle their migration modules:

```typescript
import { runner } from 'node-pg-migrate';
import type { MigrationMap } from 'node-pg-migrate';
import * as createUsers from './migrations/001_create-users.js';

const migrations: MigrationMap = {
  '001_create-users.js': createUsers,
  '002_add-email.js': () => import('./migrations/002_add-email.js'),
};

await runner({
  databaseUrl: process.env.DATABASE_URL!,
  migrations,
  migrationsTable: 'pgmigrations',
  direction: 'up',
});
```

Each entry is a `MigrationSource`: a `MigrationModule` or a synchronous or
asynchronous factory returning one. A module is a `MigrationBuilderActions`
object (`up`, `down`, and optional `shorthands`) or a namespace with
default-exported actions. Named exports take precedence over properties of the
default export, including
`shorthands`, as with filesystem loading. String paths and promises supplied
directly as entries are not supported. Wrap an import in a factory as shown
above. An empty map is a valid empty migration set; an entry with no actions or
shorthands is rejected.

For [Vite glob imports](https://vite.dev/guide/features#glob-import), both lazy
factories and eagerly imported namespaces work with named or default-exported
actions:

```typescript
import type { MigrationMap, MigrationModule } from 'node-pg-migrate';

// Deferred imports: the runner invokes every factory when loading migrations.
const lazy: MigrationMap = import.meta.glob<MigrationModule>(
  './migrations/*.ts'
);

// Imported eagerly by Vite; the runner receives the module namespaces directly.
const eager: MigrationMap = import.meta.glob<MigrationModule>(
  './migrations/*.ts',
  { eager: true }
);

// Pass either map as the runner's `migrations` option.
```

Provide exactly one of `dir` or `migrations`. The runner rejects conflicting or
missing sources before accessing the database. `useGlob`, `ignorePattern`,
`migrationLoaderStrategies` and `tsconfigPaths` require `dir` and are rejected
with an in-memory map, even when supplied as `false` or an empty array. An
in-memory map never scans directories or passes entries to filesystem loaders.

Keys require a numeric prefix and use the same naming and ordering as migration
filenames. The basename without its final extension becomes the history name: both
`001_create-users.js` and `bundled/001_create-users.js` record
`001_create-users`. Invalid prefixes and duplicate history names are rejected
before accessing the database. Keep these names stable when switching an
existing migration from files to an in-memory map. The returned
`RunMigration.path` is the original map key, such as `bundled/001_create-users.js`;
it does not need to identify a file on disk.

Factories load sequentially in migration order, regardless of the insertion
order of the map. Shorthands accumulate in that order, just as with migration
files. Every factory runs before filtering or applying the loaded migrations,
including entries already recorded in history. Imports are deferred until the
runner loads migrations, rather than skipped for already applied entries.
Factories run each time migrations are loaded. By default this includes both phases of
`redo`. With `checkIntegrity: true`, both phases share the definitions that were
verified before the revert. Keep factories free of database writes and other side effects. The returned
actions use the usual history tracking, filters, inferred down actions, fake
runs, transactions, advisory locks, and read-only dry runs.

## Options

> [!NOTE]
> If you use `dbClient`, you should not use `databaseUrl` at the same time and vice versa.

With `schema` set, the runner restores the original `search_path` of a supplied
`dbClient` on success or failure if the client was outside a transaction at entry.
Inside a caller transaction, a previous `SET LOCAL` can hide the session path, so
the runner sets the migration path and leaves restoration to the caller.
PostgreSQL keeps that change on commit and undoes it on rollback. On CockroachDB
the change can [survive a rollback](https://www.cockroachlabs.com/docs/v25.3/known-limitations#set-does-not-rollback-in-a-transaction).
To return the client with its original path, save it before the transaction and
restore it after a commit on either database or after a rollback on CockroachDB.

`migrationsTable` is required and must be a non-empty string. Unlike the CLI,
the programmatic API does not default to `pgmigrations`. An omitted or invalid
value causes `runner()` to reject with a `TypeError` before connecting to the
database or issuing queries. See the [upgrade guide](upgrading.md#the-programmatic-api-validates-migrationstable)
if an earlier version created a table named `"undefined"`.

| Option                      | Type                                        | Description                                                                                                                                                                                                                                                                                                                                      |
| --------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `databaseUrl`               | `string or object`                          | Connection string or client config which is passed to [new pg.Client](https://node-postgres.com/api/client#constructor)                                                                                                                                                                                                                          |
| `dbClient`                  | `pg.Client`                                 | Instance of [new pg.Client](https://node-postgres.com/api/client). Instance should be connected to DB, and after finishing migration, user is responsible to close connection                                                                                                                                                                    |
| `migrationsTable`           | `string`                                    | The table storing which migrations have been run (required)                                                                                                                                                                                                                                                                                      |
| `migrationsSchema`          | `string`                                    | The schema storing table which migrations have been run (defaults to same value as `schema`). See [Migration History](cli#migration-history)                                                                                                                                                                                                     |
| `schema`                    | `string or array[string]`                   | The schema on which migration will be run (defaults to `public`)                                                                                                                                                                                                                                                                                 |
| `schemaIsDefault`           | `boolean`                                   | Only matters when `schema` is set: marks it as a default your code filled in, as the CLI does without `--schema`. It still sets the `search_path`, but a run that finds no history there is refused when another schema holds one. A call without `schema` is already treated this way. See [Migration History](cli#migration-history)           |
| `dir`                       | `string or array[string]`                   | The directory containing your migration files; required unless `migrations` is supplied. This path is resolved from `cwd()`. Alternatively, provide a [glob](https://www.npmjs.com/package/glob) pattern or an array of glob patterns and set `useGlob = true`. Note: enabling glob will read both, `dir` _and_ `ignorePattern` as glob patterns |
| `migrations`                | `MigrationMap`                              | In-memory migration actions or factories keyed by migration identifier. Supply instead of `dir`. See [In-memory migrations](#in-memory-migrations).                                                                                                                                                                                              |
| `useGlob`                   | `boolean`                                   | Use [glob](https://www.npmjs.com/package/glob) to find migration files. This will use `dir` _and_ `ignorePattern` to glob-search for migration files. Note: enabling glob will read both, `dir` _and_ `ignorePattern` as glob patterns                                                                                                           |
| `checkIntegrity`            | `boolean`                                   | Verify every applied migration's generated up SQL and record a hash when applying an up migration. Defaults to false.                                                                                                                                                                                                                            |
| `checkOrder`                | `boolean`                                   | Check order of migrations before running them                                                                                                                                                                                                                                                                                                    |
| `direction`                 | `enum`                                      | `up`, `down`, `redo`, or `rehash`                                                                                                                                                                                                                                                                                                                |
| `count`                     | `number`                                    | Amount of migration to run                                                                                                                                                                                                                                                                                                                       |
| `timestamp`                 | `boolean`                                   | Treats `count` as timestamp                                                                                                                                                                                                                                                                                                                      |
| `ignorePattern`             | `string or array[string]`                   | Regex pattern for file names to ignore (ignores files starting with `.` by default). Alternatively, provide a [glob](https://www.npmjs.com/package/glob) pattern or an array of glob patterns and set `isGlob = true`. Note: enabling glob will read both, `dir` _and_ `ignorePattern` as glob patterns                                          |
| `file`                      | `string`                                    | Run-only migration with this name                                                                                                                                                                                                                                                                                                                |
| `singleTransaction`         | `boolean`                                   | Runs the migrations in a shared transaction, including both phases of `redo`. Defaults to `false` in the API; the CLI defaults to `true`. See the transaction limitations above                                                                                                                                                                  |
| `createSchema`              | `boolean`                                   | Creates the configured schema if it doesn't exist                                                                                                                                                                                                                                                                                                |
| `createMigrationsSchema`    | `boolean`                                   | Creates the configured migration schema if it doesn't exist                                                                                                                                                                                                                                                                                      |
| `noLock`                    | `boolean`                                   | Disables locking mechanism and checks                                                                                                                                                                                                                                                                                                            |
| `lockValue`                 | `number`                                    | Value to use for the lock                                                                                                                                                                                                                                                                                                                        |
| `advisoryLockMode`          | `fail or wait`                              | Controls behavior when the migration advisory lock is already held by another process. Use `fail` to throw immediately or `wait` to block until the lock becomes available ( defaults to `fail` )                                                                                                                                                |
| `fake`                      | `boolean`                                   | Mark migrations as run without actually performing them (use with caution!)                                                                                                                                                                                                                                                                      |
| `dryRun`                    | `boolean`                                   | Print the SQL that would be run without applying anything. Uses a read-only transaction, or a savepoint for a checked preview in a caller-owned transaction. Takes no advisory lock. See [Dry Runs](cli#dry-runs)                                                                                                                                |
| `log`                       | `function`                                  | Redirect log messages to this function, rather than `console`                                                                                                                                                                                                                                                                                    |
| `logger`                    | `object with debug/info/warn/error methods` | Redirect messages to this logger object, rather than `console`                                                                                                                                                                                                                                                                                   |
| `verbose`                   | `boolean`                                   | Print all debug messages like DB queries run (if you switch it on, it will disable `logger.debug` method)                                                                                                                                                                                                                                        |
| `decamelize`                | `boolean`                                   | Runs [`decamelize`](https://github.com/salsita/node-pg-migrate/blob/main/src/utils/decamelize.ts) on table/column/etc. names used in migrations (not on `migrationsTable`, `migrationsSchema` or `schema`)                                                                                                                                       |
| `pretty`                    | `boolean`                                   | Formats the generated SQL statements with linebreaks and indentation for better readability. When `false` (the default), each statement is emitted as a single line                                                                                                                                                                              |
| `migrationLoaderStrategies` | `MigrationLoaderStrategy[]`                 | Allows custom loading strategies for filesystem migrations based on file extensions. If omitted, default behavior is used. See [Migration Loading Strategies](migration-loading-strategies).                                                                                                                                                     |

An explicitly empty `migrationsSchema` rejects with `TypeError` before the database is accessed,
including in dry runs. Omit the option or use `undefined` to retain the existing schema default.
Non-empty schema names are used as supplied, including whitespace and embedded double-quote characters.
The library quotes the identifier itself.

### TLS with a trusted certificate authority

Pass a `pg.ClientConfig` object as `databaseUrl` to configure TLS. Load the trusted
CA certificate's PEM contents into `ssl.ca`. Certificate verification defaults to
enabled; this example sets `rejectUnauthorized: true` explicitly:

```javascript
import { runner } from 'node-pg-migrate';
import { readFileSync } from 'node:fs';

await runner({
  databaseUrl: {
    connectionString: process.env.DATABASE_URL,
    ssl: {
      ca: readFileSync('/path/to/root-ca.crt', 'utf8'),
      rejectUnauthorized: true,
    },
  },
  dir: 'migrations',
  migrationsTable: 'pgmigrations',
  direction: 'up',
});
```

Use the CA that issued the server certificate, rather than the server's private
key or a client certificate. The server certificate must also match the hostname
or IP address in the connection string.

When using an explicit `ssl` object, leave `sslmode`, `sslrootcert`, `sslcert`, and
`sslkey` out of the connection string: [node-postgres replaces the `ssl` object](https://node-postgres.com/features/ssl#usage-with-connectionstring)
when those URL parameters are present. Alternatively, configure the trusted CA
entirely through the connection URL as shown in the [CLI TLS example](cli#tls-with-a-trusted-certificate-authority).

### MigrationLoaderStrategy

```ts
export interface MigrationLoaderStrategy {
  // File extensions handled by this strategy.
  extensions: string[];

  /**
   * Loader that handles conversion of file paths to migration units.
   *
   * @param filePaths - The file paths to load migrations from.
   * @returns The migration units.
   */
  loader: MigrationLoader | 'default' | 'legacySql' | 'sql';
}
```

### MigrationUnit

```ts
export interface MigrationUnit {
  // The unique identifier for the migration unit. Represents the significant part of the file name used for tracking which migrations have been performed.
  id: string;

  // File paths that are part of the migration unit.
  filePaths: string[];

  // The migration builder actions that are contained within the migration files.
  actions: MigrationBuilderActions;
}
```
