import type { Command } from 'commander';
import type { RunnerOption } from 'node-pg-migrate';
import {
  getMigrationStatus,
  Migration,
  runner as migrationRunner,
} from 'node-pg-migrate';
import { format } from 'node:util';
import type { ClientConfig } from 'pg';
// TODO causes tests to fail when `.js` is removed
// @ts-expect-error type exports from @types/pg doesn't match importing
import ConnectionParameters from 'pg/lib/connection-parameters.js';
import type { ResolvedConfig } from './config';
import { resolveConfig } from './config';
import type { CliOptions } from './options';

/**
 * Forcibly exit the process right after dispatching the action when
 * `--force-exit` was passed. This mirrors the previous behavior where the check
 * ran synchronously after kicking off the (async) migration work.
 */
function handleForceExit(options: CliOptions, exitCode = 0): void {
  if (options.forceExit) {
    if (!options.json) {
      console.log('Forcing exit');
    }
    process.exit(exitCode);
  }
}

/**
 * Handler for the `create` action.
 */
export async function runCreate(
  nameArgs: string[],
  options: CliOptions,
  command: Command
): Promise<void> {
  const config = await resolveConfig(options);

  // replaces spaces with dashes - should help fix some errors
  let newMigrationName = nameArgs.length > 0 ? nameArgs.join('-') : '';
  // forces use of dashes in names - keep thing clean
  newMigrationName = newMigrationName.replaceAll(/[ _]+/g, '-');

  if (!newMigrationName) {
    console.error("'migrationName' is required.");
    command.help({ error: true });
  }

  Migration.create(newMigrationName, config.migrationsDir, {
    filenameFormat: config.migrationsFilenameFormat,
    ...(config.templateFileName
      ? { templateFileName: config.templateFileName }
      : {
          language: config.migrationsFileLanguage,
          ignorePattern: config.ignorePattern,
        }),
  })
    // The parameter is annotated explicitly so this still type-checks when a
    // clean was made and the built types are not present in the first run.
    .then((migrationPath: string) => {
      console.log(format('Created migration -- %s', migrationPath));
      process.exit(0);
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exit(1);
    });

  handleForceExit(options);
}

function getDatabaseUrl(
  config: ResolvedConfig,
  options: CliOptions
): ClientConfig {
  let dbConnection = config.dbConnection;
  if (!dbConnection) {
    const cp = new ConnectionParameters();

    const dbUrlFromEnv = config.databaseUrlVar
      ? process.env[config.databaseUrlVar]
      : undefined;
    if (!dbUrlFromEnv && (!process.env.PGHOST || !cp.user || !cp.database)) {
      console.error(
        `The ${config.databaseUrlVar} environment variable is not set or incomplete connection parameters are provided.`
      );
      process.exit(1);
    }

    dbConnection = cp;
  }

  const rejectUnauthorized = options.rejectUnauthorized;
  const databaseUrl =
    typeof dbConnection === 'string'
      ? { connectionString: dbConnection }
      : dbConnection;
  // The spread of the loosely typed config connection cannot be proven to
  // produce a `ClientConfig`.
  // oxlint-disable typescript/no-unsafe-type-assertion
  return {
    // oxlint-disable-next-line typescript/no-misused-spread
    ...databaseUrl,
    ...(typeof rejectUnauthorized === 'boolean'
      ? {
          ssl: {
            // TODO @Shinigami92 2024-04-05: Fix ssl could be boolean
            // @ts-expect-error: ignore possible boolean for now
            ...databaseUrl.ssl,
            rejectUnauthorized,
          },
        }
      : undefined),
  } as ClientConfig;
  // oxlint-enable typescript/no-unsafe-type-assertion
}

/**
 * Handler for the migration runner actions.
 */
export async function runMigration(
  action: RunnerOption['direction'],
  posArgs: string[],
  options: CliOptions
): Promise<void> {
  const config = await resolveConfig(options);

  const dryRun = options.dryRun;
  if (dryRun) {
    console.log('> Dry run: nothing will be applied, recorded or created');
  }

  const singleTransaction = options.singleTransaction;
  const fake = options.fake;
  const TIMESTAMP = options.timestamp;
  const noLock = !options.lock;
  const lockValue = options.lockValue;
  if (noLock) {
    console.log('no lock');
  }

  const upDownArg = posArgs.length > 0 ? posArgs[0] : null;
  let numMigrations: number;
  let migrationName: string;

  if (upDownArg !== null) {
    const parsedUpDownArg = Number.parseInt(upDownArg, 10);
    // A bare integer positional means "count"; anything else is a migration
    // name. `parsedUpDownArg === Number(upDownArg)` reproduces the previous
    // `parsedUpDownArg == upDownArg` loose comparison (which coerced the string
    // positional to a number) without tripping the eqeqeq lint rule.
    if (parsedUpDownArg === Number(upDownArg)) {
      numMigrations = parsedUpDownArg;
    } else {
      migrationName = posArgs.join('-').replaceAll('_ ', '-');
    }
  }

  const buildOptions = (direction: RunnerOption['direction']): RunnerOption => {
    return {
      dryRun,
      databaseUrl: getDatabaseUrl(config, options),
      dir: config.migrationsDir,
      useGlob: config.useGlob,
      ignorePattern: config.ignorePattern,
      schema: config.schema,
      schemaIsDefault: config.schemaIsDefault,
      createSchema: config.createSchema,
      migrationsSchema: config.migrationsSchema,
      createMigrationsSchema: config.createMigrationsSchema,
      migrationsTable: config.migrationsTable,
      count: numMigrations,
      timestamp: TIMESTAMP,
      file: migrationName,
      checkIntegrity: config.checkIntegrity,
      checkOrder: config.checkOrder,
      verbose: config.verbose,
      direction,
      singleTransaction,
      noLock,
      lockValue,
      fake,
      decamelize: config.decamelize,
      pretty: config.pretty,
      advisoryLockMode: config.advisoryLockMode,
      tsconfigPaths: config.tsconfigPaths,
    };
  };

  const promise = migrationRunner(buildOptions(action));
  promise
    .then(() => {
      console.log(
        dryRun
          ? 'Dry run complete! Nothing was applied.'
          : action === 'rehash'
            ? 'Migration hashes accepted.'
            : 'Migrations complete!'
      );
      process.exit(0);
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exit(1);
    });

  handleForceExit(options);
}

/** Handler for the read-only `status` action. */
export async function runStatus(options: CliOptions): Promise<void> {
  const config = await resolveConfig(options);
  const migrations = await getMigrationStatus({
    databaseUrl: getDatabaseUrl(config, options),
    dir: config.migrationsDir,
    useGlob: config.useGlob,
    ignorePattern: config.ignorePattern,
    schema: config.schema,
    schemaIsDefault: config.schemaIsDefault,
    migrationsSchema: config.migrationsSchema,
    migrationsTable: config.migrationsTable,
    verbose: config.verbose,
    tsconfigPaths: config.tsconfigPaths,
  });

  if (options.json) {
    console.log(JSON.stringify(migrations));
  } else if (migrations.length === 0) {
    console.log('No migrations found.');
  } else {
    const rows = [
      ['Status', 'Migration', 'Run on'],
      ...migrations.map(({ name, status, runOn }) => [
        status,
        name,
        runOn?.toISOString() ?? '',
      ]),
    ];
    const widths = [0, 0, 0];
    for (const row of rows) {
      for (const [column, value] of row.entries()) {
        widths[column] = Math.max(widths[column], value.length);
      }
    }
    for (const row of rows) {
      console.log(
        row
          .map((value, column) => value.padEnd(widths[column]))
          .join('  ')
          .trimEnd()
      );
    }
  }
  const exitCode =
    options.exitCode && migrations.some(({ status }) => status !== 'applied')
      ? 2
      : 0;
  process.exitCode = exitCode;
  handleForceExit(options, exitCode);
}
