import type { Jiti } from 'jiti';
import { createJiti } from 'jiti';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import type { Logger } from './logger';
import type { ColumnDefinitionsInput } from './operations/tables';
import type { MigrationBuilderActions } from './sqlMigration';
import {
  createSqlMigrationAction,
  hasNoTransactionDirective,
  sqlMigration,
} from './sqlMigration';
import { compareMigrationFileNames } from './utils';

/***
 * Migration loader module.
 *
 * This module is responsible for loading migrations from the file system, allowing for custom loading behaviours.
 * If no configuration is provided, loading will be performed in a manner that is identical to the classic loading behaviour.
 *
 * A new SQL migration loading behaviour is available that supports pairing up/down migrations in separate files using up/down
 * suffixes before the .sql extension.
 *
 * This has been kept intentionally simple for maintainability and readability reasons.
 *
 */

/**
 * The jiti instance to use to load migration files.
 */
export const jiti = createJiti(process.cwd());

/*************************
 * Types and interfaces
 *************************/

/**
 * A migration unit is a collection of file paths and related migration actions that are related to a single migration.
 */
export interface MigrationUnit {
  /**
   * The unique identifier for the migration unit. Represents the significant part of the file name.
   * Used for tracking which migrations have been performed.
   */
  id: string;

  /**
   * The file paths that are part of the migration unit.
   */
  filePaths: string[];

  /**
   * The migration builder actions that are contained within the migration files.
   */
  actions: MigrationBuilderActions<ColumnDefinitionsInput>;
}

/**
 * Loader function type.
 *
 * @param filePaths - The file paths to load migrations from.
 * @returns A list of migration units.
 */
export type MigrationLoader = (filePaths: string[]) => Promise<MigrationUnit[]>;

/**
 * Predefined loader references.
 */
type PredefinedLoader = 'default' | 'legacySql' | 'sql';

/**
 * Configuration extension to support multiple loader strategies.
 */
export interface MigrationLoaderConfig {
  /**
   * Configuration for the migration loader strategies.
   * Strategies are used to load migrations from different sources based on file patterns.
   *
   * If no strategy matches, the default strategy is used.
   * Only applies to filesystem migrations loaded through `dir`.
   */
  migrationLoaderStrategies?: MigrationLoaderStrategy[];

  /**
   * Enable [`jiti`](https://github.com/unjs/jiti) tsconfig paths resolution when
   * loading TypeScript/JavaScript migration files. This makes `compilerOptions.paths`
   * aliases defined in your `tsconfig.json` resolvable from within migration files.
   *
   * - `true`: auto-discover the nearest `tsconfig.json` (walking up from `cwd()`)
   * - `string`: explicit path to a `tsconfig.json` file
   * - `false` / `undefined` (default): disabled
   *
   * Has no effect on the built-in SQL loaders. Requires a filesystem `dir` source;
   * it is rejected with in-memory migrations.
   *
   * @default false
   */
  tsconfigPaths?: boolean | string;

  /**
   * Redirect messages to this logger object, rather than `console`.
   */
  logger?: Logger;
}

/**
 * A migration loader strategy is a configuration object that defines a specific loader for given file extensions.
 */
export interface MigrationLoaderStrategy {
  /**
   * File extensions handled by this strategy.
   */
  extensions: string[];

  /**
   * Loader that handles conversion of file paths to migration units.
   * Can be a loader function, when used as an API, or a predefined loader when using a json configuration file.
   *
   * @param filePaths - The file paths to load migrations from.
   * @returns The migration units.
   */
  loader: MigrationLoader | PredefinedLoader;
}

/*************************
 * Loader implementations
 *************************/

/**
 * Creates a default migration loader that uses jiti to load migrations from the file paths.
 * @param jitiInstance - The jiti instance to use to load migration files. Defaults to the shared {@link jiti} instance.
 * @returns The default migration loader.
 */
export function createDefaultMigrationLoader(
  jitiInstance: Jiti = jiti
): MigrationLoader {
  const loader: MigrationLoader = async (filePaths: string[]) => {
    const migrationUnits: MigrationUnit[] = [];

    // Load migrations sequentially to avoid unnecessary parallelism and
    // potential handle pressure from many concurrent imports.
    for (const filePath of filePaths) {
      const action: MigrationBuilderActions<ColumnDefinitionsInput> =
        await jitiInstance.import(filePath);
      migrationUnits.push({
        id: filePath,
        filePaths: [filePath],
        actions: action,
      });
    }

    return migrationUnits;
  };

  return loader;
}

/**
 * Creates a legacy SQL migration loader that loads migrations from the file paths using the legacy SQL migration loading behaviour.
 * @returns The legacy SQL migration loader.
 */
export function createLegacySqlMigrationLoader(): MigrationLoader {
  const loader: MigrationLoader = async (filePaths: string[]) => {
    const migrationUnits: MigrationUnit[] = [];

    // Load migrations sequentially for deterministic behavior and to avoid
    // creating many concurrent file reads/imports.
    for (const filePath of filePaths) {
      const actions = await sqlMigration(filePath);
      migrationUnits.push({
        id: filePath,
        filePaths: [filePath],
        actions,
      });
    }

    return migrationUnits;
  };

  return loader;
}

/*****************************************
 * New SQL migration loading behaviour.
 *****************************************/

// Helper types

/**
 * A parsed SQL file is a file that has been parsed and contains the id, direction and file path.
 * An intermediate step before the migration unit is created.
 */
interface ParsedSqlFile {
  id: string;
  direction: 'up' | 'down' | 'none';
  filePath: string;
}
/**
 * A SQL group is a group of SQL files associated by significant part of the filename.
 */
interface SqlGroup {
  id: string;
  up?: string;
  down?: string;
  single?: string;
}

/**
 * Parses a SQL file and returns the parsed file.
 * @param filePath - The file path to parse.
 * @returns The parsed file.
 */
function parseSqlFile(filePath: string): ParsedSqlFile {
  const name = basename(filePath).replace(/\.sql$/i, '');
  const direction = /\.(up|down)$/i.exec(name)?.[1];

  if (direction && direction !== direction.toLowerCase()) {
    throw new Error(`Direction token must be lowercase: ${basename(filePath)}`);
  }

  if (name.endsWith('.up')) {
    return {
      id: name.slice(0, -3),
      direction: 'up',
      filePath,
    };
  }

  if (name.endsWith('.down')) {
    return {
      id: name.slice(0, -5),
      direction: 'down',
      filePath,
    };
  }

  return {
    id: name,
    direction: 'none',
    filePath,
  };
}

/**
 * Groups the SQL files by their significant part of the filename.
 * @param filePaths - The file paths to group.
 * @returns An array of SQL groups.
 *
 * Throws an error if the files are not properly paired.
 *
 */
function groupSqlFiles(filePaths: string[]): SqlGroup[] {
  const groups = new Map<string, SqlGroup>();
  for (const filePath of filePaths) {
    const parsed = parseSqlFile(filePath);

    if (!groups.has(parsed.id)) {
      groups.set(parsed.id, { id: parsed.id });
    }

    const group = groups.get(parsed.id);
    if (!group) {
      throw new Error(`No group found for ${parsed.id}`);
    }

    if (parsed.direction === 'up') {
      if (group.up) {
        throw new Error(`Duplicate .up.sql for ${parsed.id}`);
      }
      group.up = parsed.filePath;
    } else if (parsed.direction === 'down') {
      if (group.down) {
        throw new Error(`Duplicate .down.sql for ${parsed.id}`);
      }
      group.down = parsed.filePath;
    } else {
      if (group.single) {
        throw new Error(`Duplicate .sql for ${parsed.id}`);
      }
      group.single = parsed.filePath;
    }
  }

  for (const [id, group] of groups) {
    if (group.single && (group.up || group.down)) {
      throw new Error(
        `Conflicting SQL migration files for ${id}: cannot mix .sql with .up/.down`
      );
    }

    if (group.down && !group.up) {
      throw new Error(`Found .down.sql without matching .up.sql for ${id}`);
    }
  }

  return [...groups.values()];
}

/**
 * Returns the group id for a SQL group.
 *
 * Compatibility: when using the new grouped SQL loader (`loader: "sql"`),
 * ids are normalized so that switching representations doesn't double-track
 * migrations. Concretely, `.up.sql` / `.down.sql` map to the equivalent
 * `.sql` id (e.g. `001_init.up.SQL` -> `001_init.sql`). The extension match
 * is case-insensitive, and split ids always end in lowercase `.sql`.
 * Standalone file paths are returned unchanged.
 *
 * @param group - The SQL file group to get the id for.
 * @returns The group id.
 */
function sqlGroupId(group: SqlGroup): string {
  if (group.single) {
    return group.single;
  }

  const filePath = group.up ?? group.down;
  if (!filePath) {
    throw new Error(`No SQL file found for group ${group.id}`);
  }

  return filePath.replace(/\.(?:up|down)\.sql$/i, '.sql');
}

/**
 * Performs the actual reading of a SQL file group and returns the migration unit.
 * @param group - The SQL file group to read.
 * @returns The migration unit.
 */
async function readSqlFileGroup(group: SqlGroup): Promise<MigrationUnit> {
  let actions: MigrationBuilderActions<ColumnDefinitionsInput>;

  if (group.single) {
    actions = await sqlMigration(group.single);
  } else {
    if (!group.up) {
      // Since a down migration without an up migration is a deviation from expected behaviour, we throw an error.
      throw new Error(`Missing .up.sql for ${group.id}`);
    }

    const upSql = await readFile(group.up, 'utf8');

    const downSql = group.down ? await readFile(group.down, 'utf8') : undefined;
    actions = {
      up: createSqlMigrationAction(upSql, hasNoTransactionDirective(upSql)),
      down: downSql
        ? createSqlMigrationAction(downSql, hasNoTransactionDirective(downSql))
        : undefined,
      shorthands: {},
    };
  }

  const filePaths = [group.single ?? group.up, group.down].filter(
    (p): p is string => Boolean(p)
  );

  return {
    id: sqlGroupId(group),
    filePaths: filePaths,
    actions: actions,
  };
}

/**
 * Creates a SQL migration loader that loads migrations from the file paths using the new SQL migration loading behaviour.
 * While it handles the legacy format, it does add new behaviour that may be unwanted in existing usage so it has been
 * separated from the legacy loader and can be used enabled as needed.
 *
 * @returns The SQL migration loader.
 */
export function createSqlMigrationLoader(): MigrationLoader {
  const loader: MigrationLoader = async (filePaths: string[]) => {
    const groups = groupSqlFiles(filePaths);
    const migrationUnits = await Promise.all(
      groups.map((group) => readSqlFileGroup(group))
    );
    return migrationUnits;
  };

  return loader;
}

/*************************
 * Loader instances
 *************************/

/**
 * Built-in predefined loaders.
 */
export const builtInLoaders: Record<PredefinedLoader, MigrationLoader> = {
  default: createDefaultMigrationLoader(),
  legacySql: createLegacySqlMigrationLoader(),
  sql: createSqlMigrationLoader(),
};

/**
 * Builds the default migration loader strategies for a given default loader.
 * @param defaultLoader - The loader to use for non-SQL extensions.
 * @returns The default migration loader strategies.
 */
function getDefaultStrategies(
  defaultLoader: MigrationLoader
): MigrationLoaderStrategy[] {
  return [
    { extensions: ['.sql'], loader: builtInLoaders.legacySql },
    {
      extensions: ['.js', '.ts', '.cjs', '.mjs', '.cts', '.mts'],
      loader: defaultLoader,
    },
  ];
}

/*************************
 * Loader utility functions
 *************************/

/**
 * Resolves the default (non-SQL) migration loader for a given configuration.
 *
 * When {@link MigrationLoaderConfig.tsconfigPaths} is enabled, a dedicated jiti
 * instance is created so that TypeScript path aliases are resolved; otherwise the
 * shared default loader (bound to the shared {@link jiti} instance) is reused.
 *
 * @param config - The Runner configuration object.
 * @returns The default migration loader.
 */
function resolveDefaultLoader(config: MigrationLoaderConfig): MigrationLoader {
  if (config.tsconfigPaths === undefined || config.tsconfigPaths === false) {
    return builtInLoaders.default;
  }

  const configuredJiti = createJiti(process.cwd(), {
    tsconfigPaths: config.tsconfigPaths,
  });

  return createDefaultMigrationLoader(configuredJiti);
}

/**
 * Resolves the migration loader for a given extension.
 * @param config - The Runner configuration object.
 * @param extension - The extension to resolve the loader for.
 * @param defaultLoader - The fallback loader to use when no strategy matches or the `default` predefined loader is referenced.
 * @returns The migration loader.
 */
function resolveMigrationLoader(
  config: MigrationLoaderConfig,
  extension: string,
  defaultLoader: MigrationLoader
): MigrationLoader {
  const normalizedExtension = extension.toLowerCase();
  const strategies =
    config.migrationLoaderStrategies ?? getDefaultStrategies(defaultLoader);

  const foundStrategy = strategies.find((strategy) =>
    strategy.extensions.some((ext) => ext.toLowerCase() === normalizedExtension)
  );

  const loader = foundStrategy?.loader ?? defaultLoader;

  if (typeof loader === 'string') {
    const resolved =
      loader === 'default' ? defaultLoader : builtInLoaders[loader];
    if (!resolved) {
      throw new Error(`Unknown predefined loader: ${loader}`);
    }

    return resolved;
  }

  return loader;
}

/**
 * Associates the file paths to their extensions.
 *
 * - `Map` preserves insertion order, so extension buckets are iterated in
 *   the order their extension is first encountered in `filePaths`.
 * - Within each extension bucket, we push in the order files appear in
 *   `filePaths`, so input order is preserved for that extension.
 *
 * @param filePaths - The file paths to associate.
 * @returns The file paths associated to their extensions.
 */
function associatePathsToExtensions(
  filePaths: string[]
): Map<string, string[]> {
  const filesByExtension = new Map<string, string[]>();
  for (const filePath of filePaths) {
    const ext = extname(filePath).toLowerCase();
    if (!filesByExtension.has(ext)) {
      filesByExtension.set(ext, []);
    }

    filesByExtension.get(ext)?.push(filePath);
  }

  return filesByExtension;
}

/***********************************
 * Migration loader main function
 ***********************************/

/**
 * Loads the migration units from the file paths.
 * @param config - The migration loader configuration.
 * @param filePaths - List of files containing migrations.
 * @returns List of migration units, sorted according to the given file paths.
 */
export async function loadMigrationUnits(
  config: MigrationLoaderConfig,
  filePaths: string[]
): Promise<MigrationUnit[]> {
  const migrationUnits: MigrationUnit[] = [];
  const defaultLoader = resolveDefaultLoader(config);
  const filesByExtension = associatePathsToExtensions(filePaths);
  for (const [extension, filePaths] of filesByExtension) {
    const loader = resolveMigrationLoader(config, extension, defaultLoader);
    const units = await loader(filePaths);
    migrationUnits.push(...units);
  }

  const sortedMigrationUnits = migrationUnits.toSorted((a, b) =>
    compareMigrationFileNames(basename(a.id), basename(b.id), config.logger)
  );
  return sortedMigrationUnits;
}
