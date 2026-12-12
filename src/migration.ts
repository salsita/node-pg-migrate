import { glob } from 'glob';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { cwd } from 'node:process';
import { fileURLToPath } from 'node:url';
import type { DB, DBConnection } from './db';
import { DisconnectedDB } from './db';
import type { Logger } from './logger';
import { MigrationBuilder } from './migrationBuilder';
import type { ColumnDefinitions } from './operations/tables';
import type { MigrationDirection, RunnerOption } from './runner';
import type { MigrationBuilderActions } from './sqlMigration';
import {
  compareMigrationFileNames,
  escapeValue,
  getMigrationTableName,
  getNumericPrefix,
  getSuffixFromFileName,
} from './utils';
/*
 * A new Migration is instantiated for each migration file.
 *
 * It is responsible for storing the name of the file and knowing how to execute
 * the up and down migrations defined in the file.
 */

/**
 * Resolve the root directory of this package (the directory containing its
 * `package.json`, next to the shipped `templates/` folder). Uses the package's
 * own name so it is independent of how deep the built module is nested.
 */
function getPackageRootDir(): string {
  return dirname(
    fileURLToPath(import.meta.resolve('node-pg-migrate/package.json'))
  );
}

export type MigrationAction = (
  pgm: MigrationBuilder,
  run?: () => void
) => Promise<void> | void;

export const migrationHashColumn = 'migration_hash';

interface PreparedMigration {
  readonly sqlSteps: ReadonlyArray<string>;
  readonly useTransaction: boolean;
}

interface PreparedIntegrityUp extends PreparedMigration {
  readonly hash: string;
}

export function isMigrationHash(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^v1:sha256:(compact|pretty):[0-9a-f]{64}$/.test(value)
  );
}

async function collectSql(
  action: MigrationAction,
  pgm: MigrationBuilder
): Promise<PreparedMigration> {
  await (action.length === 2
    ? new Promise<void>((resolve, reject) => {
        // A callback migration can also reject a promise before it calls run().
        void Promise.resolve(action(pgm, resolve)).catch(reject);
      })
    : action(pgm));
  return {
    sqlSteps: [...pgm.getSqlSteps()],
    useTransaction: pgm.isUsingTransaction(),
  };
}

export interface RunMigration {
  readonly path: string;
  readonly name: string;
  readonly timestamp: number;
}

export const FilenameFormat = Object.freeze({
  timestamp: 'timestamp',
  utc: 'utc',
  index: 'index',
});

export type FilenameFormat =
  (typeof FilenameFormat)[keyof typeof FilenameFormat];

export interface CreateOptionsTemplate {
  templateFileName: string;
}

export interface CreateOptionsDefault {
  language?: 'js' | 'ts' | 'sql' | 'cjs' | 'mjs' | 'cts' | 'mts';
  ignorePattern?: string;
}

export type CreateOptions = {
  filenameFormat?: FilenameFormat;
  ignorePattern?: string;
} & (CreateOptionsTemplate | CreateOptionsDefault);

const SEPARATOR = '_';

interface LoadMigrationFilesOptions {
  /**
   * Regex pattern for file names to ignore (ignores files starting with `.` by default).
   * Alternatively, provide a [glob](https://www.npmjs.com/package/glob) pattern or
   * an array of glob patterns and set `isGlob = true`
   *
   * Note: enabling glob will read both, `dir` _and_ `ignorePattern` as glob patterns
   */
  ignorePattern?: string | string[];
  /**
   * Use [glob](https://www.npmjs.com/package/glob) to find migration files.
   * This will use `dir` _and_ `options.ignorePattern` to glob-search for migration files.
   *
   * @default: false
   */
  useGlob?: boolean;
  /**
   * Redirect messages to this logger object, rather than `console`.
   */
  logger?: Logger;
}

/**
 * Reads files from `dir`, sorts them and returns an array of their absolute paths.
 * When not using globs, files are sorted by their numeric prefix values first. 17 digit numbers are interpreted as utc date and converted to the number representation of that date.
 * Glob matches are sorted via String.localeCompare with ignored punctuation.
 *
 * @param dir The directory containing your migration files. This path is resolved from `cwd()`.
 * Alternatively, provide a [glob](https://www.npmjs.com/package/glob) pattern or
 * an array of glob patterns and set `options.useGlob = true`
 *
 * Note: enabling glob will read both, `dir` _and_ `options.ignorePattern` as glob patterns
 * @param options
 * @returns Array of absolute paths
 */
export async function getMigrationFilePaths(
  /**
   * The directory containing your migration files. This path is resolved from `cwd()`.
   * Alternatively, provide a [glob](https://www.npmjs.com/package/glob) pattern or
   * an array of glob patterns and set `options.useGlob = true`
   *
   * Note: enabling glob will read both, `dir` _and_ `options.ignorePattern` as glob patterns
   */
  dir: string | string[],
  options: LoadMigrationFilesOptions = {}
): Promise<string[]> {
  const { ignorePattern, useGlob = false, logger } = options;
  if (useGlob) {
    /**
     * By default, a `**` in a pattern will follow 1 symbolic link if
     * it is not the first item in the pattern, or none if it is the
     * first item in the pattern, following the same behavior as Bash.
     *
     * Only want files, no dirs.
     */
    const globMatches = await glob(dir, {
      ignore: ignorePattern,
      nodir: true,
      withFileTypes: true,
    });

    return globMatches
      .toSorted((a, b) => compareMigrationFileNames(a.name, b.name, logger))
      .map((pathScurry) => pathScurry.fullpath());
  }

  if (Array.isArray(dir) || Array.isArray(ignorePattern)) {
    throw new TypeError(
      'Options "dir" and "ignorePattern" can only be arrays when "useGlob" is true'
    );
  }

  const ignoreRegexp = new RegExp(
    ignorePattern?.length ? `^${ignorePattern}$` : '^\\..*'
  );

  const dirContent = await readdir(`${dir}/`, { withFileTypes: true });
  return dirContent
    .filter(
      (dirent) =>
        (dirent.isFile() || dirent.isSymbolicLink()) &&
        !ignoreRegexp.test(dirent.name)
    )
    .toSorted((a, b) => compareMigrationFileNames(a.name, b.name, logger))
    .map((dirent) => resolve(dir, dirent.name));
}

async function getLastSuffix(
  dir: string,
  ignorePattern?: string
): Promise<string | undefined> {
  try {
    const files = await getMigrationFilePaths(dir, { ignorePattern });
    const lastFile = files.at(-1);
    return lastFile === undefined ? undefined : getSuffixFromFileName(lastFile);
  } catch {
    return undefined;
  }
}

async function resolveSuffix(
  directory: string,
  options: CreateOptionsDefault
): Promise<string> {
  const { language, ignorePattern } = options;
  return language || (await getLastSuffix(directory, ignorePattern)) || 'js';
}

export class Migration implements RunMigration {
  /**
   * Get file prefix for a new migrations file
   *
   * @method Migration.getFilePrefix
   * @param filenameFormat Filename format
   * @param directory Migrations directory
   * @param [ignorePattern] Glob ignore pattern
   * @returns string New file prefix
   */
  static async getFilePrefix(
    filenameFormat: string,
    directory: string,
    ignorePattern?: string
  ): Promise<string> {
    if (filenameFormat === FilenameFormat.index) {
      const filePaths = await getMigrationFilePaths(directory, {
        ignorePattern,
        useGlob: directory.includes('*') || (ignorePattern || '').includes('*'),
      });

      // Get the minimum last found prefix as the total number of matching files
      let lastPrefix = 0;
      let prefixLength = 0;

      // Increment can be used only when there are no mismatching filenames, so all
      // the filenames have to be verified first against "index" naming pattern
      for (const filenamePath of filePaths) {
        const filename = basename(filenamePath);

        if (!/^\d+\D/.test(filename)) {
          throw new Error(
            `Cannot deduce index for previously created file "${filenamePath}"`
          );
        }

        const prefix = filename.split(/\D/)[0] ?? '';
        prefixLength = Math.max(prefixLength, prefix.length);
        lastPrefix = Math.max(lastPrefix, getNumericPrefix(filename));
      }

      // Next prefix is one more than the last found prefix
      return `${lastPrefix + 1}`.padStart(
        // Use default padding of 4 characters, but continue the previous
        // naming scheme when applicable
        prefixLength || 4,
        '0'
      );
    }

    return filenameFormat === FilenameFormat.utc
      ? new Date().toISOString().replaceAll(/\D/g, '')
      : Date.now().toString();
  }

  // Class method that creates a new migration file by cloning the migration template
  static async create(
    name: string,
    directory: string,
    options: CreateOptions = {}
  ): Promise<string> {
    const { filenameFormat = FilenameFormat.timestamp, ignorePattern } =
      options;

    // Ensure the migrations directory exists
    await mkdir(directory, { recursive: true });

    // Get prefix based on the configured naming scheme
    const prefix = await Migration.getFilePrefix(
      filenameFormat,
      directory,
      ignorePattern
    );

    const templateFileName =
      'templateFileName' in options
        ? resolve(cwd(), options.templateFileName)
        : join(
            // Resolve the bundled templates relative to the package root rather
            // than a hard-coded number of `..` segments, so it keeps working
            // regardless of where the built output lands (dist/, bin/, …).
            getPackageRootDir(),
            'templates',
            `migration-template.${await resolveSuffix(directory, options)}`
          );
    const suffix = getSuffixFromFileName(templateFileName);

    // file name looks like migrations/1391877300255_migration-title.js
    const newFile = join(directory, `${prefix}${SEPARATOR}${name}.${suffix}`);

    // Read before opening the destination, preserving its default permissions.
    const template = await readFile(templateFileName);
    await writeFile(newFile, template);

    return newFile;
  }

  public readonly db: DBConnection;

  public readonly path: string;

  public readonly name: string;

  public readonly timestamp: number;

  public up?: false | MigrationAction;

  public down?: false | MigrationAction;

  public readonly options: RunnerOption;

  public readonly typeShorthands?: ColumnDefinitions;

  public readonly logger: Logger;

  #redoUp?: PreparedIntegrityUp;

  constructor(
    db: DBConnection,
    migrationPath: string,
    { up, down }: MigrationBuilderActions,
    options: RunnerOption,
    typeShorthands?: ColumnDefinitions,
    logger: Logger = console
  ) {
    this.db = db;
    this.path = migrationPath;
    this.name = basename(migrationPath, extname(migrationPath));
    this.up = up;
    this.down = down;
    this.options = options;
    this.typeShorthands = typeShorthands;
    this.logger = logger;

    // Backwards compatibility patch: getNumericPrefix failed silently earlier
    // so this try-catch block is to simulate it. The constructor should fail
    // with invalid prefix rather than allow to continue.
    try {
      this.timestamp = getNumericPrefix(this.name, logger);
    } catch {
      this.timestamp = 0;
    }
  }

  _getMarkAsRun(direction: MigrationDirection, hash?: string): string {
    const fullTableName = getMigrationTableName(this.options);

    const name = escapeValue(this.name);

    switch (direction) {
      case 'down': {
        this.logger.info(`### MIGRATION ${this.name} (DOWN) ###`);
        return `DELETE FROM ${fullTableName} WHERE name=${name};`;
      }

      case 'up': {
        this.logger.info(`### MIGRATION ${this.name} (UP) ###`);
        if (hash !== undefined) {
          return `INSERT INTO ${fullTableName} (name, run_on, ${migrationHashColumn}) VALUES (${name}, NOW(), ${escapeValue(hash)});`;
        }
        return `INSERT INTO ${fullTableName} (name, run_on) VALUES (${name}, NOW());`;
      }

      default: {
        throw new Error('Unknown direction');
      }
    }
  }

  async _apply(
    action: MigrationAction,
    pgm: MigrationBuilder,
    direction: MigrationDirection
  ): Promise<unknown> {
    return this.applySteps(direction, await collectSql(action, pgm));
  }

  private async applySteps(
    direction: MigrationDirection,
    plan: PreparedMigration,
    hash?: string
  ): Promise<unknown> {
    const sqlSteps = [...plan.sqlSteps, this._getMarkAsRun(direction, hash)];
    const ownTransaction =
      !this.options.singleTransaction && plan.useTransaction;

    if (ownTransaction) {
      // if not in singleTransaction mode we need to create our own transaction
      sqlSteps.unshift('BEGIN;');
      sqlSteps.push('COMMIT;');
    } else if (this.options.singleTransaction && !plan.useTransaction) {
      // in singleTransaction mode we are already wrapped in a global transaction
      this.logger.warn('#> WARNING: Need to break single transaction! <');
      sqlSteps.unshift('COMMIT;');
      sqlSteps.push('BEGIN;');
    } else if (!this.options.singleTransaction || !plan.useTransaction) {
      this.logger.warn(
        '#> WARNING: This migration is not wrapped in a transaction! <'
      );
    }

    if (this.options.dryRun) {
      // Printing the SQL is the whole point of a dry run, so it must not depend on
      // `verbose` - `logger.debug` is stripped when that is off.
      this.logger.info(`${sqlSteps.join('\n')}\n`);
    } else if (typeof this.logger.debug === 'function') {
      this.logger.debug(`${sqlSteps.join('\n')}\n\n`);
    }

    let transactionStarted = false;
    let result: unknown;

    try {
      for (const sql of sqlSteps) {
        if (this.options.dryRun) {
          result = true;
          continue;
        }

        result = await this.db.query(sql);
        // BEGIN is the first step when this migration owns the transaction.
        transactionStarted ||= ownTransaction;
      }

      return result;
    } catch (error) {
      // End our transaction before the runner attempts to release its session lock.
      // A failed BEGIN or a transaction owned by the runner needs no local rollback.
      // noTransaction() SQL autocommits and also needs no local rollback.
      if (transactionStarted) {
        await this.db.query('ROLLBACK;').catch((rollbackError: unknown) => {
          this.logger.warn(
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError)
          );
        });
      }
      throw error;
    }
  }

  _isInferredDown(direction: MigrationDirection): boolean {
    return direction === 'down' && this.down === undefined;
  }

  _getAction(direction: MigrationDirection): MigrationAction {
    const action = this._isInferredDown(direction) ? this.up : this[direction];

    if (action === false) {
      throw new Error(
        `User has disabled ${direction} migration on file: ${this.name}`
      );
    }

    if (typeof action !== 'function') {
      throw new TypeError(
        `Unknown value for direction: ${direction}. Is the migration ${this.name} exporting a '${direction}' function?`
      );
    }

    return action;
  }

  private createBuilder(
    direction: MigrationDirection,
    db: DB,
    pretty: boolean
  ): MigrationBuilder {
    const pgm = new MigrationBuilder(
      db,
      this.typeShorthands,
      Boolean(this.options.decamelize),
      this.logger,
      pretty
    );
    if (this._isInferredDown(direction)) {
      pgm.enableReverseMode();
    }
    return pgm;
  }

  private async prepareIntegrity(
    action: MigrationAction,
    direction: MigrationDirection,
    pretty: boolean
  ): Promise<PreparedMigration> {
    let directAccess: Error | undefined;
    const refuseDbAccess = (): never => {
      directAccess = new Error(
        `Migration ${this.name} used pgm.db during ${direction}. Integrity checking requires deterministic SQL queued through the migration builder.`
      );
      throw directAccess;
    };
    const pgm = this.createBuilder(
      direction,
      new DisconnectedDB(refuseDbAccess),
      pretty
    );
    const plan = await collectSql(action, pgm);
    // Catching the error inside the action cannot make this migration verifiable.
    if (directAccess) {
      throw directAccess;
    }
    return plan;
  }

  private async prepareUp(reference?: string): Promise<PreparedIntegrityUp> {
    const pretty = isMigrationHash(reference)
      ? reference.startsWith('v1:sha256:pretty:')
      : Boolean(this.options.pretty);
    const plan = await this.prepareIntegrity(
      this._getAction('up'),
      'up',
      pretty
    );
    // JSON framing preserves the boundaries and exact contents of every queued command.
    const digest = createHash('sha256')
      .update(JSON.stringify(plan.sqlSteps))
      .digest('hex');
    return {
      ...plan,
      hash: `v1:sha256:${pretty ? 'pretty' : 'compact'}:${digest}`,
    };
  }

  /** Hash up SQL without executing it. Redo reuses the exact verified commands. */
  async prepareIntegrityUp(
    reference?: string,
    retainForRedo = false
  ): Promise<string> {
    this.#redoUp = undefined;
    const plan = await this.prepareUp(reference);
    if (retainForRedo) {
      this.#redoUp = plan;
    }
    if (
      this.options.direction === 'rehash' &&
      this.options.dryRun &&
      this.options.verbose &&
      reference !== undefined &&
      reference !== plan.hash
    ) {
      this.logger.info(
        `> Current up SQL for ${this.name}:\n${plan.sqlSteps.join('\n') || '(no statements)'}`
      );
    }
    return plan.hash;
  }

  private async takePreparedUp(): Promise<PreparedIntegrityUp> {
    const plan = this.#redoUp;
    this.#redoUp = undefined;
    return plan ?? this.prepareUp();
  }

  apply(direction: MigrationDirection): Promise<unknown> {
    const action = this._getAction(direction);
    const pretty = Boolean(this.options.pretty);
    if (this.options.checkIntegrity) {
      if (direction === 'up') {
        return this.takePreparedUp().then((plan) =>
          this.applySteps(direction, plan, plan.hash)
        );
      }
      // An inferred down executes the up action in reverse mode.
      if (this._isInferredDown(direction)) {
        return this.prepareIntegrity(action, direction, pretty).then((plan) =>
          this.applySteps(direction, plan)
        );
      }
    }
    return this._apply(
      action,
      this.createBuilder(direction, this.db, pretty),
      direction
    );
  }

  async markAsRun(direction: MigrationDirection): Promise<void> {
    // Validate the action so disabled/missing migrations fail like `apply`.
    this._getAction(direction);
    const hash =
      this.options.checkIntegrity && direction === 'up'
        ? (await this.takePreparedUp()).hash
        : undefined;
    const sql = this._getMarkAsRun(direction, hash);

    if (this.options.dryRun) {
      this.logger.info(`${sql}\n`);
      return;
    }

    await this.db.query(sql);
  }
}
