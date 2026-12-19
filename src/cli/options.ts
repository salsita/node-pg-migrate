import type { Command } from 'commander';
import { Option } from 'commander';
import { PG_MIGRATE_LOCK_ID } from 'node-pg-migrate';
import type { FilenameFormat } from '../migration';
import {
  advisoryLockModeArg,
  checkIntegrityArg,
  checkOrderArg,
  configFileArg,
  configValueArg,
  createMigrationsSchemaArg,
  createSchemaArg,
  databaseUrlVarArg,
  decamelizeArg,
  dryRunArg,
  envPathArg,
  exitCodeArg,
  fakeArg,
  forceExitArg,
  ignorePatternArg,
  jsonArg,
  lockArg,
  lockValueArg,
  migrationFileLanguageArg,
  migrationFilenameFormatArg,
  migrationsDirArg,
  migrationsSchemaArg,
  migrationsTableArg,
  prettyArg,
  rejectUnauthorizedArg,
  schemaArg,
  singleTransactionArg,
  templateFileNameArg,
  timestampArg,
  tsconfigPathsArg,
  useGlobArg,
  verboseArg,
} from './args';

/**
 * Languages accepted by `--migration-file-language`.
 */
export type MigrationFileLanguage =
  | 'js'
  | 'ts'
  | 'sql'
  | 'cjs'
  | 'mjs'
  | 'cts'
  | 'mts';

/**
 * Parsed shape of the CLI options exposed by commander.
 *
 * commander exposes each option value under its camelCase name. Options that
 * were not passed (and have no default) are `undefined`, mirroring how the
 * previous yargs parser behaved so the config-resolution pipeline can tell
 * "not provided" apart from an explicit value.
 */
export interface CliOptions {
  databaseUrlVar?: string;
  migrationsDir?: string;
  useGlob?: boolean;
  migrationsTable?: string;
  schema?: string[];
  createSchema?: boolean;
  migrationsSchema?: string;
  createMigrationsSchema?: boolean;
  checkIntegrity?: boolean;
  checkOrder?: boolean;
  verbose?: boolean;
  ignorePattern?: string;
  decamelize?: boolean;
  pretty?: boolean;
  configValue?: string;
  configFile?: string;
  migrationFileLanguage?: MigrationFileLanguage;
  migrationFilenameFormat?: FilenameFormat;
  templateFileName?: string;
  envPath?: string;
  dryRun?: boolean;
  fake?: boolean;
  singleTransaction?: boolean;
  lock?: boolean;
  lockValue?: number;
  rejectUnauthorized?: boolean;
  timestamp?: boolean;
  advisoryLockMode?: 'fail' | 'wait';
  tsconfigPaths?: string;
  forceExit?: boolean;
  json?: boolean;
  exitCode?: boolean;
}

/**
 * Options shared by every command: they feed the config-resolution pipeline
 * (dotenv, the `config` package and `--config-file`) and are therefore relevant
 * regardless of the action being run.
 */
function addConfigOptions(command: Command): Command {
  return (
    command
      .addOption(
        new Option(
          `-f, --${configFileArg} <${configFileArg}>`,
          'Name of config file with db options'
        )
      )
      .addOption(
        new Option(
          `--${configValueArg} <${configValueArg}>`,
          'Name of config section with db options'
        ).default('db')
      )
      .addOption(
        new Option(
          `--${envPathArg} <${envPathArg}>`,
          'Path to the .env file that should be used for configuration'
        )
      )
      // Note: `--force-exit` is intentionally a no-op-ish flag that forces the
      // process to exit right after dispatching the action (see the command
      // handlers). It was read but never declared by the previous parser.
      .addOption(
        new Option(`--${forceExitArg}`, 'Forcibly exit migration process')
      )
  );
}

/**
 * Options only relevant to the `create` action.
 */
export function addCreateOptions(command: Command): Command {
  command
    .addOption(
      new Option(
        `-m, --${migrationsDirArg} <${migrationsDirArg}>`,
        'The directory name or glob pattern containing your migration files (resolved from cwd())'
      )
    )
    .addOption(
      new Option(
        `-j, --${migrationFileLanguageArg} <${migrationFileLanguageArg}>`,
        'Language of the migration file'
      ).choices(['js', 'ts', 'sql', 'cjs', 'mjs', 'cts', 'mts'])
    )
    .addOption(
      new Option(
        `--${migrationFilenameFormatArg} <${migrationFilenameFormatArg}>`,
        'Prefix type of migration filename'
      ).choices(['timestamp', 'utc', 'index'])
    )
    .addOption(
      new Option(
        `--${templateFileNameArg} <${templateFileNameArg}>`,
        'Path to template for creating migrations'
      )
    )
    .addOption(
      new Option(
        `--${ignorePatternArg} <${ignorePatternArg}>`,
        'Regex or glob pattern for migration files to be ignored'
      )
    );

  return addConfigOptions(command);
}

/** Connection, history and source options shared with migration status. */
function addConnectionOptions(command: Command): Command {
  return command
    .addOption(
      new Option(
        `-d, --${databaseUrlVarArg} <${databaseUrlVarArg}>`,
        'Name of env variable where is set the databaseUrl'
      ).default('DATABASE_URL')
    )
    .addOption(
      new Option(
        `-m, --${migrationsDirArg} <${migrationsDirArg}>`,
        `The directory name or glob pattern containing your migration files (resolved from cwd()). When using glob pattern, "${useGlobArg}" must be used as well`
      )
    )
    .addOption(
      new Option(
        `--${useGlobArg}`,
        `Use glob to find migration files. This will use "${migrationsDirArg}" _and_ "${ignorePatternArg}" to glob-search for migration files.`
      )
    )
    .addOption(
      new Option(
        `-t, --${migrationsTableArg} <${migrationsTableArg}>`,
        'The table storing which migrations have been run'
      )
    )
    .addOption(
      new Option(
        `-s, --${schemaArg} <${schemaArg}...>`,
        'The schema on which migration will be run (defaults to `public`)'
      )
    )
    .addOption(
      new Option(
        `--${migrationsSchemaArg} <${migrationsSchemaArg}>`,
        'The schema storing table which migrations have been run'
      )
    )
    .addOption(new Option(`--no-${verboseArg}`, 'Disable verbose SQL output'))
    .addOption(
      new Option(
        `--${ignorePatternArg} <${ignorePatternArg}>`,
        `Regex or glob pattern for migration files to be ignored. When using glob pattern, "${useGlobArg}" must be used as well`
      )
    )
    .addOption(
      new Option(
        `--${rejectUnauthorizedArg}`,
        'Sets rejectUnauthorized SSL option'
      )
    )
    .addOption(
      new Option(
        `--no-${rejectUnauthorizedArg}`,
        'Disables certificate verification unless URL TLS parameters override it'
      )
    )
    .addOption(
      new Option(
        `--${tsconfigPathsArg} <${tsconfigPathsArg}>`,
        "Enable jiti's tsconfig paths resolution when loading TS/JS migration files. Pass `true` to auto-discover tsconfig.json, or a path to a specific tsconfig.json"
      )
    );
}

/** Options for inspecting migration status and using the result in scripts. */
export function addStatusOptions(command: Command): Command {
  addConnectionOptions(command)
    .addOption(
      new Option(`--${jsonArg}`, 'Print migration status as a JSON array')
    )
    .addOption(
      new Option(
        `--${exitCodeArg}`,
        'Exit with code 2 if any migrations are pending or missing'
      )
    );

  return addConfigOptions(command);
}

/** Rendering and advisory lock options used when running migrations or accepting hashes. */
function addSqlAndLockOptions(command: Command): Command {
  return command
    .addOption(
      new Option(
        `--${decamelizeArg}`,
        'Runs decamelize on table/columns/etc names'
      )
    )
    .addOption(
      new Option(
        `--${prettyArg}`,
        'Format generated SQL statements with line breaks and indentation'
      )
    )
    .addOption(
      new Option(
        `--no-${lockArg}`,
        'Run without acquiring the migration advisory lock'
      )
    )
    .addOption(
      new Option(
        `--${lockValueArg} <${lockValueArg}>`,
        'The value to use for the lock'
      )
        .default(PG_MIGRATE_LOCK_ID)
        .argParser(Number)
    )
    .addOption(
      new Option(
        `--${advisoryLockModeArg} <${advisoryLockModeArg}>`,
        'Controls behavior when the migration advisory lock is already held by another process. Use "fail" to throw immediately or "wait" to block until the lock becomes available'
      )
        .choices(['fail', 'wait'])
        .default('fail')
    );
}

/** Options for accepting the generated up SQL of every migration in history. */
export function addRehashOptions(command: Command): Command {
  addConnectionOptions(command)
    .addOption(
      new Option(
        `--${dryRunArg}`,
        'Compare current up SQL with stored hashes without saving changes'
      ).default(false)
    )
    .addOption(
      new Option(
        `--${verboseArg}`,
        'Show current up SQL for changed migrations during a dry run'
      ).default(true)
    );
  return addConfigOptions(addSqlAndLockOptions(command));
}

/** Options relevant to the migration actions (`up`, `down`, `redo`). */
export function addRunnerOptions(command: Command): Command {
  addConnectionOptions(command)
    .addOption(
      new Option(
        `--${createSchemaArg}`,
        "Creates the configured schema if it doesn't exist"
      )
    )
    .addOption(
      new Option(
        `--${createMigrationsSchemaArg}`,
        "Creates the configured migration schema if it doesn't exist"
      )
    )
    .addOption(
      new Option(
        `--${checkIntegrityArg}`,
        'Verify the generated up SQL of every applied migration before migrating'
      )
    )
    .addOption(
      new Option(
        `--no-${checkOrderArg}`,
        'Check order of migrations before running them'
      )
    )
    .addOption(
      new Option(
        `--${dryRunArg}`,
        "Prints the SQL but doesn't run it (read-only transaction: nothing is created, recorded or written)"
      ).default(false)
    )
    .addOption(
      new Option(`--${fakeArg}`, 'Marks migrations as run').default(false)
    )
    .addOption(
      new Option(
        `--no-${singleTransactionArg}`,
        'Runs each migration in its own transaction instead of a shared transaction'
      )
    )
    .addOption(
      new Option(
        `--${timestampArg}`,
        'Treats number argument to up/down migration as timestamp'
      ).default(false)
    );

  return addConfigOptions(addSqlAndLockOptions(command));
}
