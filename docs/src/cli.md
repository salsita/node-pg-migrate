# CLI Usage

## Database Connection

You can specify your database connection information using [config](https://www.npmjs.com/package/config).

```jsonc
// config/default.json
{
  "db": {
    "url": "postgres://postgres:password@localhost:5432/database",
  },
}
```

or

```jsonc
// config/default.json
{
  "db": {
    "user": "postgres",
    "password": "",
    "host": "localhost",
    "port": 5432,
    "database": "database",
  },
}
```

You could also specify your database url by setting the environment variable `DATABASE_URL`.

```
DATABASE_URL=postgres://postgres@localhost/database node-pg-migrate
```

You can specify a custom JSON file with config (the format is same as for `db` entry
of [config](https://www.npmjs.com/package/config) file), for example:

```jsonc
// path/to/config.json
{
  "user": "postgres",
  "password": "",
  "host": "localhost",
  "port": 5432,
  "database": "database",
}
```

> [!TIP]
> If a `.env` file exists, it will be loaded using [dotenv](https://www.npmjs.com/package/dotenv) (if installed) when
> running the node-pg-migrate binary.
> If the .env file is not on the same level where the command has been called, you
> can
> use the `--envPath` option to point to the location of your .env file.

Depending on your project's setup, it may make sense to write some custom grunt/gulp/whatever tasks that set this env
var and run your migration commands.
More on that below.

### TLS with a trusted certificate authority

The CLI accepts the same connection settings as `pg.Client`. To trust a private
CA while checking the server certificate and hostname, use `sslrootcert` and
`sslmode=verify-full` in `DATABASE_URL`. The path is on the machine running the
CLI. Percent-encode the path, especially spaces, `&`, `#`, `%`, and literal `+`
characters (for example, with `encodeURIComponent(path)`):

```sh
DATABASE_URL='postgres://user:password@db.example.com/database?sslmode=verify-full&sslrootcert=%2Fpath%2Fto%2Froot-ca.crt' node-pg-migrate up
```

For JavaScript or TypeScript configuration, load the CA's PEM contents into
`ssl.ca`. For example, `migrations.config.mjs` (the same code works in
`migrations.config.ts`):

```javascript
import { readFileSync } from 'node:fs';

export default {
  'database-url-var': {
    // This example explicitly reads DATABASE_URL, even if -d selects another variable.
    connectionString: process.env.DATABASE_URL,
    ssl: {
      ca: readFileSync('/path/to/root-ca.crt', 'utf8'),
      rejectUnauthorized: true,
    },
  },
};
```

```sh
node-pg-migrate up --config-file migrations.config.mjs
```

Here, the configuration's `database-url-var` value is a connection object that
replaces the connection read from the environment. It is distinct from the
`--database-url-var NAME` CLI flag, which selects an environment variable.
The top-level `host`/`database`/`ssl` configuration and the `url` key are used only
when no connection has been resolved yet. A set `DATABASE_URL` takes precedence
over these forms; the configuration's `database-url-var` key overrides it.
Without `DATABASE_URL`, the top-level connection form also accepts `ssl`.

For the configuration-object example, keep `DATABASE_URL` free of `sslmode`,
`sslrootcert`, `sslcert`, and `sslkey`: [node-postgres replaces the explicit `ssl` object](https://node-postgres.com/features/ssl#usage-with-connectionstring)
when any of these parameters appears in the URL. Use either the URL's TLS settings
or the explicit object.

Trust the CA that issued the server certificate and ensure that certificate's
hostname or IP matches the connection. With an explicit `ssl` object and no TLS
URL parameters, `--no-reject-unauthorized` disables certificate verification.
When the URL contains `sslmode`, `sslrootcert`, `sslcert`, or `sslkey`, node-postgres
replaces that object, so both `--reject-unauthorized` and
`--no-reject-unauthorized` have no effect. Providing the trusted CA keeps
verification enabled. Certificate verification defaults to enabled; the examples
set `rejectUnauthorized: true` explicitly.

## Available Commands

`node-pg-migrate` uses subcommands. Each command exposes only its relevant
options and has its own help output, e.g. `node-pg-migrate up --help` or
`node-pg-migrate create --help`. Options must be passed _after_ the command
(for example `node-pg-migrate up 2 -m migrations`).

You can print the installed version with `node-pg-migrate --version` (alias `-i`).

| Command                                   |                                                       Description                                                       |
| ----------------------------------------- | :---------------------------------------------------------------------------------------------------------------------: |
| `node-pg-migrate create {migration-name}` | creates a new migration file with a timestamp prepended to the name you provide. Dashes replace spaces and underscores. |
| `node-pg-migrate up`                      |                                     runs all up migrations from the current state.                                      |
| `node-pg-migrate up {N}`                  |                                      runs N up migrations from the current state.                                       |
| `node-pg-migrate down`                    |                                              runs a single down migration.                                              |
| `node-pg-migrate down {N}`                |                                     runs N down migrations from the current state.                                      |
| `node-pg-migrate redo`                    |                              reverts the last migration, then applies pending migrations.                               |
| `node-pg-migrate redo {N}`                |                             reverts the last N migrations, then applies pending migrations.                             |
| `node-pg-migrate status`                  |         lists applied and pending migrations, including applied migrations missing from the configured source.          |
| `node-pg-migrate rehash`                  |                        accepts the current up SQL as the reference for every applied migration.                         |

`redo` uses one connection and advisory lock for both phases. On PostgreSQL, with the default
`--single-transaction`, it commits only after both phases succeed. If reapplying a migration
fails, the reverted changes and migration-history rows are rolled back together. Retrying
therefore selects the same migrations instead of reverting earlier ones.

As before, the `up` phase applies all pending migrations, including migrations that were
pending before `redo`. When selecting a migration by name, the `up` phase remains limited to
that migration. `--no-single-transaction` runs each migration in its own transaction,
so completed migrations remain committed after a later failure. A migration that calls
[`pgm.noTransaction()`](/migrations/misc#operation-pgm-notransaction) also breaks the shared
transaction; changes committed before or during that migration cannot be rolled back.

CockroachDB [does not provide full atomicity for DDL](https://www.cockroachlabs.com/docs/v25.3/online-schema-changes).
With `--single-transaction` or `--dry-run`, the runner disables and verifies
`autocommit_before_ddl` before setup or migrations, refusing to continue if it cannot be disabled.
This prevents DDL from ending the shared transaction early. Schema changes can still fail at
commit with `XXA00` after other changes have committed; rollback cannot undo those changes.
The runner reports this condition, and you should inspect the schema, data and migration history
before retrying.

The shared transaction follows CockroachDB's [transactional DDL limitations](https://www.cockroachlabs.com/docs/v25.3/online-schema-changes#schema-changes-within-transactions).
For a table that existed before the transaction, an `UPDATE` cannot reference a column
added during that transaction, including by another migration in the same run. For this pattern, use
`pgm.noTransaction()`, or `--no-single-transaction` with `autocommit_before_ddl` enabled.
Both opt-outs can retain committed changes after a later failure.

Outside dry runs, `--no-single-transaction` leaves `autocommit_before_ddl` unchanged.
When enabled (the [v25 default](https://www.cockroachlabs.com/docs/v25.3/session-variables)),
DDL commits the preceding transaction before executing, even inside a migration's own
transaction; a failed run can retain changes and history updates.

## Migration integrity

Enable `--check-integrity` on each deployment to detect changes to the SQL generated
by migrations already recorded in history. For example, after editing a helper used
by an applied migration, the next checked run stops before applying pending SQL.

```sh
node-pg-migrate up --check-integrity
node-pg-migrate up 0 --check-integrity
```

The first command checks history, applies pending migrations, and stores a hash
with each new history row. The second checks history with zero pending migrations
selected. To enable checking in your CLI configuration, set `"check-integrity": true`.

### Adopting or replacing the baseline

For a database with existing migrations, first restore or review the migration files,
helpers and dependency versions you intend to trust. A checked run reports all
changed, missing and unsupported hashes together and stops before migrating.

Keep checking enabled on every deployment. An unchecked `up`, including the up
phase of `redo` or a fake application, records a row without a hash even if
`migration_hash` already exists. The runner warns after the insert when it can
inspect the column in the database catalog. A restricted role may miss this
warning. The next checked run will still refuse the missing hash.

To recover, review the whole history before accepting a new baseline.

```sh
node-pg-migrate rehash --dry-run --verbose
node-pg-migrate rehash
node-pg-migrate up --check-integrity
```

The read-only preview groups applied migrations by **Changed**, **Missing hash**,
**Unsupported hash format** and **Unchanged**. Verbose output (the CLI default)
also shows the current generated up SQL for changed migrations. Use `--no-verbose`
for names only. A missing or unsupported hash provides no comparable baseline.

Run `rehash` only when you trust the current generated SQL for **every** applied
migration. It initializes missing hashes and replaces existing ones, including
unsupported formats, which produce a warning. It generates
up SQL, preserves the history IDs, names and application times, and leaves pending
migrations pending. Acceptance records your choice today. For a historical
row, the SQL actually executed in the past cannot be recovered from that choice.
An empty history has no hashes to regenerate. When adding hashing to an existing
table, `rehash` adds the nullable `migration_hash` column before updating hashes
in one statement. If that update fails, the column can remain and all previous
hash values are preserved.

### What a hash covers

Each hash covers the ordered array of SQL commands queued by the `up` action, using
SHA-256 over its UTF-8 JSON encoding. Separate commands remain distinct even if
joining their text would produce the same string. The history column `migration_hash` stores the
format version (`v1`), algorithm (`sha256`), SQL rendering style (`compact` or
`pretty`) and hexadecimal digest. The runner uses the stored style when checking
that migration, so changing `--pretty` alone passes verification.

The inputs are the SQL strings produced by the builder, including quoted identifiers,
string literals, comments and dollar-quoted bodies. A whitespace edit in raw SQL can
therefore change its hash. Transaction wrappers, history updates and application times
are outside the digest. On a checked application, the runner hashes and executes
the same prepared commands.

### Writing migrations for integrity checks

The runner calls the applied migration's `up` action again to collect its SQL. It
does not replay the queued statements. Use deterministic actions, helpers, factories
and loaders. For example, queue `pgm.sql('UPDATE jobs SET started_at = now()')`
to evaluate the time when the statement runs. Embedding `new Date()` in the SQL
from JavaScript would change the command on later checks.

Checked `up` actions and `rehash` reject direct queries via `pgm.db.query()` and
`pgm.db.select()`, including reads. Even a single applied `up` that uses these
methods prevents verification and rehashing. There is no per-migration exemption.
An explicit `down` action may use the database after verification. An inferred
rollback still runs the `up` action in reverse mode.

JavaScript still runs with the permissions of your
process. File or network access, external database clients and other side effects
in migration modules, factories, loaders or actions remain your responsibility.
The CLI supports JS/TS and single-file SQL migrations. The programmatic API also
supports [grouped SQL](migration-loading-strategies) through its
`migrationLoaderStrategies` option and [in-memory migration maps](api#in-memory-migrations).
The same checks apply to their generated SQL.

Checking and rehashing regenerate up SQL across the applied history, even when
the run selects no new migrations. Allow extra time for large histories. The
built-in JS/TS loader uses a dedicated [jiti](https://github.com/unjs/jiti)
instance with `moduleCache: false` and `tryNative: false` for these runs.
This reloads transformed modules. jiti can still load `.cjs`, `.mjs` and ESM
`.js` files natively, so Node may cache them and their dependencies.

The CLI starts a new process on each invocation. In a long-lived application,
start a fresh process after editing a natively cached module.
With an in-memory map or custom loader, provide the current actions and helpers.

### Execution modes

- `up`, `down` and `redo` verify **every recorded up migration** before their
  selected work. For `redo` this includes the migration about to be reverted.
  A change confined to a `down` action is outside the hash.
- Count, name and timestamp selection affect the work to perform after checking.
  The configured source must provide a unique definition for each recorded name.
  A removed or ignored applied migration prevents both verification and rehashing.
- Checked `--fake` records the generated up hash when marking a migration applied.
  It skips the queued SQL, so the row establishes a baseline without attesting
  that the database executed the migration.
- `--dry-run` checks the current hashes, takes no advisory lock, and writes no
  schema, data or history. `rehash --dry-run` previews acceptance even when the
  stored hashes are missing or differ.
- Checked runs use the configured advisory lock. With `--no-lock`, serialize
  concurrent deployments yourself. The history row and its hash are recorded
  together. The usual transaction guarantees apply, including the limits of
  `pgm.noTransaction()`, `--no-single-transaction` and CockroachDB described above.

Checking is opt-in. Existing databases can continue to run migrations with their
original history table. The [status command](#migration-status) reports recorded
names and dates without regenerating SQL.

## Migration Status

Use `node-pg-migrate status` to compare the configured migration source with the
migration history:

```sh
node-pg-migrate status -m migrations --migrations-schema public
```

```text
Status   Migration      Run on
applied  001_init       2026-10-14T12:00:00.000Z
missing  002_removed    2026-10-14T12:05:00.000Z
pending  003_add_users
```

`applied` means the migration is recorded in the history table and its definition
is available. `missing` means it is recorded but absent from the configured source
(including files excluded by an ignore pattern). `pending` means its definition
is available but it has no history record. Applied and missing entries follow
[history order](upgrading#applied-migration-history-order). PostgreSQL uses `id`
order when the role can verify that a built-in integer ID uses an ascending,
uncached, noncycling identity or direct `nextval()` sequence. Other histories,
including CockroachDB histories, use `run_on`, then `id`. Pending entries follow
in migration order. An empty source and history print
`No migrations found.`.
The `Run on` column shows the recorded application time
as an ISO 8601 date, and is empty for pending migrations. History timestamps are
interpreted using the database session's `TimeZone`; if it differs from the session
that recorded them, the original instant cannot be recovered reliably.

The table pads columns to fit the longest value. Use `--json` for scripts.
Pending or missing entries exit with code 0 by default. With `--exit-code`, the
command distinguishes migration status from errors:

| Code | Meaning                                             |
| ---- | --------------------------------------------------- |
| `0`  | All migrations are applied, or the result is empty. |
| `1`  | A connection, history, loader or usage error.       |
| `2`  | At least one migration is pending or missing.       |

Errors exit with code 1 regardless of `--exit-code`.

Use `--json` to print a JSON array instead of the table, or `[]` for an empty
result. Each entry contains `name` and `status`; applied/missing entries also
include `runOn` as an ISO 8601 string. Errors are reported on stderr. The two
flags can be combined for deployment checks:

```sh
node-pg-migrate status --json --exit-code
```

Code 2 includes missing definitions as well as pending migrations. Before
automatically running `up`, inspect the JSON statuses to distinguish those cases;
an error does not produce a status array.

The command uses the same connection, config, schema, glob and ignore options as
`up`. See `node-pg-migrate status --help`. A missing history table means all available
migrations are pending, subject to the same [history-location checks](#migration-history)
as `up`. Status does not enforce migration order, so it can also show a pending
migration that precedes an applied one.

Status only reads history: it does not create schemas or tables, repair the history
table, take an advisory lock, change the session's `search_path`, or call migration
`up`/`down` functions. It still loads migration modules to identify them; module-level
code and custom loaders run as usual. Keep migration effects inside `up`/`down`.
The output is an observation of history, not a lock against concurrent deployments.

## Dry Runs

`node-pg-migrate up --dry-run` prints the SQL a real run would execute and applies none of
it. The whole session runs inside a read-only transaction
(`BEGIN; SET TRANSACTION READ ONLY;`), so the guarantee is enforced by the database rather
than by `node-pg-migrate` itself:

- the migrations schema and the migrations table are **not** created - a missing table is
  reported as `> Would create migrations table ...`;
- `--fake --dry-run` prints the `INSERT`/`DELETE` it would run and records nothing;
- `--create-schema` and `--create-migrations-schema` report `> Would create schema ...`;
- no [advisory lock](#configuration) is taken, so a dry run can never block a deployment;
- the server refuses direct writes through `pgm.db.query(...)`.

Direct reads still work during an unchecked dry run and in explicit `down`
actions during a checked CLI preview. Checked `up` actions always run without
database access.

`redo --dry-run` prints the selected `down` migrations followed by the pending `up`
migrations. It calculates the remaining migration history in memory without changing the
stored history or applying either phase.

### Limitations

A dry run prints; it does not validate. Because nothing is applied, a migration cannot see
what an earlier pending migration would have created:

- a migration that reads schema or data produced by an earlier migration of the same run
  will fail;
- a migration that writes through `pgm.db.query(...)` fails with a message pointing at that
  write - the read-only transaction refuses it;
- during `redo --dry-run`, direct database reads still see the unchanged database, not the
  state the `down` phase would have produced.

## Migration History

Each run records the migrations it applies in the migrations table: `migrations-table`
(`pgmigrations`) in `migrations-schema`, which defaults to the first `schema`, which defaults to
`public`. That location only comes from configuration, so before creating anything a run checks
that the history really is there.

When the migrations table is missing or empty, but another schema of the database has a table
of that name - a table with the `id`, `name` and `run_on` columns of a migrations table, not a
view - that already records migrations, the run is refused rather than starting the history
over: replaying every migration either fails half-way (`relation "…" does not exist`) or
silently duplicates objects into the wrong schema. A refused run creates nothing - not the
migrations table, and not the schemas `--create-schema` asks for. This is what happens when:

- the history and your objects live in a schema your role's own `search_path` points at (so
  `psql` finds everything), but `--schema` is not given and the run falls back to `public`;
- `--schema` was used on earlier runs and has since been dropped;
- a `--schema` list was reordered: the migrations table follows its first entry.

The error names the table it found and the option that points the run at it, such as
`--schema app`. Where a run looks for another history depends on how it was configured:

| Configuration                                   | Looks for another history in                    |
| ----------------------------------------------- | ----------------------------------------------- |
| `migrations-schema`                             | nowhere: the location is taken at its word      |
| `schema` (on the command line or in the config) | the other schemas of that list                  |
| neither                                         | every schema, since `public` is only a fallback |

From the API, a `runner()` call without `schema` counts as neither.

So one schema per tenant keeps working - `up -s tenant_a` and `up -s tenant_b` each keep their
own history. To start a new history on purpose next to an existing one, pin it with
`--migrations-schema`, for example `--migrations-schema public`.

`redo` re-applies into the migrations table it has just reverted from, even when that left the
table empty. Two separate runs cannot tell: after `down 0`, the `up` that follows finds an empty
migrations table, just like the one a failed replay leaves behind, and is refused while another
schema holds a history. Pass `--migrations-schema` to start over there.

A migrations table in another schema that the connected role cannot read counts as a history.
The run's own migrations table is looked up in the system catalogs, so a role without
privileges on it gets the database's permissions error rather than an attempt to create it
again.

`migrations-table`, `migrations-schema` and `schema` name the objects exactly: `decamelize`
does not apply to them.

## Configuration

> [!TIP]
> See all options for a command by running its help, e.g. `node-pg-migrate up --help`.
>
> Most of the configuration options can be also specified in the [config](https://www.npmjs.com/package/config) file.

You can adjust defaults by passing arguments to the command. The
`migration-file-language`, `migration-filename-format` and `template-file-name`
options are only available on the `create` command; the remaining options below
apply to the `up`, `down` and `redo` commands:

| Argument                    | Aliases | Default                         | Description                                                                                                                                                                                                                                                                             |
| --------------------------- | ------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config-file`               | `f`     | `undefined`                     | The file with migration JSON config                                                                                                                                                                                                                                                     |
| `config-value`              |         | `db`                            | Name of config section with db options                                                                                                                                                                                                                                                  |
| `schema`                    | `s`     | `public`                        | The schema(s) on which migration will be run, used to set `search_path`                                                                                                                                                                                                                 |
| `create-schema`             |         | `false`                         | Create the configured schema if it doesn't exist                                                                                                                                                                                                                                        |
| `database-url-var`          | `d`     | `DATABASE_URL`                  | CLI flag: name of the environment variable containing the database URL. In a config file, this key holds the connection URL string or client configuration object itself                                                                                                                |
| `migrations-dir`            | `m`     | `migrations`                    | The directory containing your migration files. This path is resolved from `cwd()`. Alternatively, provide a [glob](https://www.npmjs.com/package/glob) pattern and set `--use-glob`. Note: enabling glob will read both, `--migrations-dir` _and_ `--ignore-pattern` as glob patterns   |
| `use-glob`                  |         | `false`                         | Use [glob](https://www.npmjs.com/package/glob) to find migration files. This will use `--migrations-dir` _and_ `--ignore-pattern` to glob-search for migration files.                                                                                                                   |
| `migrations-schema`         |         | same value as `schema`          | The schema storing table which migrations have been run, [see](#migration-history)                                                                                                                                                                                                      |
| `create-migrations-schema`  |         | `false`                         | Create the configured migrations schema if it doesn't exist                                                                                                                                                                                                                             |
| `migrations-table`          | `t`     | `pgmigrations`                  | The table storing which migrations have been run                                                                                                                                                                                                                                        |
| `ignore-pattern`            |         | `undefined`                     | Regex pattern for file names to ignore (ignores files starting with `.` by default). Alternatively, provide a [glob](https://www.npmjs.com/package/glob) pattern and set `--use-glob`. Note: enabling glob will read both, `--migrations-dir` _and_ `--ignore-pattern` as glob patterns |
| `migration-filename-format` |         | `timestamp`                     | Choose prefix of file, `utc` (`20200605075829074`), `timestamp` (`1591343909074`), or `index` (`0012`)                                                                                                                                                                                  |
| `migration-file-language`   | `j`     | `js`                            | Language of the migration file to create (`js`, `ts`, `sql`, `cjs`, `mjs`, `cts`, `mts`)                                                                                                                                                                                                |
| `template-file-name`        |         | `undefined`                     | Utilize a custom migration template file with language inferred from its extension. The file should export the up method, accepting a MigrationBuilder instance.                                                                                                                        |
| `envPath`                   |         | `same level where it's invoked` | Retrieve the path to a .env file. This feature proves handy when dealing with nested projects or when referencing a global .env file.                                                                                                                                                   |
| `timestamp`                 |         | `false`                         | Treats number argument to up/down migration as timestamp (running up migrations less or equal to timestamp or down migrations greater or equal to timestamp)                                                                                                                            |
| `check-integrity`           |         | `false`                         | Verify the generated up SQL of every applied migration. See [Migration integrity](#migration-integrity).                                                                                                                                                                                |
| `check-order`               |         | `true`                          | Check order of migrations before running them, to switch it off supply `--no-check-order`                                                                                                                                                                                               |
| `single-transaction`        |         | `true`                          | Runs migrations in a shared transaction, including both phases of `redo`; to switch it off supply `--no-single-transaction`. See the transaction limitations above                                                                                                                      |
| `no-lock`                   |         | `false`                         | Run without acquiring the migration advisory lock.                                                                                                                                                                                                                                      |
| `advisory-lock-mode`        |         | `fail`                          | Specify behavior when the migration advisory lock is already held by another process (`fail`, `wait`)                                                                                                                                                                                   |
| `fake`                      |         | `false`                         | Mark migrations as run without actually performing them, (use with caution!)                                                                                                                                                                                                            |
| `dry-run`                   |         | `false`                         | Print the SQL that would run without applying anything, [see](#dry-runs)                                                                                                                                                                                                                |
| `decamelize`                |         | `false`                         | Runs `decamelize` on table/column/etc. names used in migrations (not on `migrations-table`, `migrations-schema` or `schema`)                                                                                                                                                            |
| `pretty`                    |         | `false`                         | Format generated SQL with line breaks and indentation. Omit for compact output.                                                                                                                                                                                                         |
| `verbose`                   |         | `true`                          | Print all debug messages like DB queries run, to switch it off supply `--no-verbose`                                                                                                                                                                                                    |
| `reject-unauthorized`       |         | `undefined`                     | Sets SSL `rejectUnauthorized` on an explicit SSL object; has no effect when TLS URL parameters replace that object. Prefer configuring a [trusted CA](#tls-with-a-trusted-certificate-authority)                                                                                        |
| `tsconfig-paths`            |         | `false`                         | Enable [`jiti`](https://github.com/unjs/jiti) tsconfig paths resolution when loading TS/JS migration files. Pass `true` to auto-discover the nearest `tsconfig.json`, or a path to a specific `tsconfig.json` (e.g. `--tsconfig-paths ./tsconfig.json`)                                 |

For SSL connection to DB you can set `PGSSLMODE` environment variable to value
from [list](https://www.postgresql.org/docs/current/static/libpq-connect.html#LIBPQ-CONNECT-SSLMODE) other
than `disable`.
e.g. `PGSSLMODE=require node-pg-migrate up` ([pg](https://github.com/brianc/node-postgres/blob/main/CHANGELOG.md#v260)
will take it into account)

node-postgres reads `PGSSLMODE` but does not load certificates from
`PGSSLROOTCERT`, `PGSSLCERT`, or `PGSSLKEY`. Configure certificate paths in the URL
or PEM contents in `ssl`, as shown in [TLS with a trusted certificate authority](#tls-with-a-trusted-certificate-authority).

### JSON Configuration

> [!TIP]
> You can use [config](https://www.npmjs.com/package/config) or your own json file with configuration
> (`config-file` command line option).

You can also specify your database connection here, [see](#database-connection).

Other available options are:

```jsonc
{
  "schema": "public",
  "create-schema": false,
  "database-url-var": "postgres://user:password@db.example.com/database",
  "migrations-dir": "migrations",
  "use-glob": false,
  "migrations-schema": "public",
  "create-migrations-schema": false,
  "migrations-table": "pgmigrations",
  "migration-filename-format": "utc",
  "migration-file-language": "js",
  "ignore-pattern": "/SKIP$/",
  "template-file-name": "templates/new-migration.js",
  "check-order": true,
  "check-integrity": false,
  "verbose": true,
  "decamelize": false,
  "pretty": false,
  "tsconfig-paths": "./tsconfig.json",
}
```

If you want to vary the configuration (e.g. for different environments), you can provide a map of configuration
groups and specify which to use with the `--config-value` command line option.

For example with a config like:

```jsonc
{
  "dev": {
    "migrations-schema": "public",
    "verbose": true,
  },
  "prod": {
    "migrations-schema": "myapp",
  },
}
```

The command `node-pg-migrate up --config-file=migrations.config.js --config-value=prod` will apply the `prod` configuration.
There are no constraints on how you name your configuration groups.
