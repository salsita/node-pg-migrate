import type { DBConnection } from './db';
import { IntegrityDbAccessError } from './integrityDbAccessError';
import type { Logger } from './logger';
import type { Migration, RunMigration } from './migration';
import { isMigrationHash, migrationHashColumn } from './migration';
import type { RunnerOption } from './runner';
import { getMigrationTableName } from './utils';

export interface HistoryEntry {
  name: string;
  runOn?: Date;
  hash?: string | null;
}

/** Match history by the same extension-free name used to record applications. */
export async function checkMigrationHashes(
  history: HistoryEntry[],
  migrations: Migration[],
  options: RunnerOption,
  logger: Logger
): Promise<Map<string, string>> {
  const definitions = new Map<string, Migration>();
  for (const migration of migrations) {
    if (definitions.has(migration.name)) {
      throw new Error(`Ambiguous migration definition: ${migration.name}`);
    }
    definitions.set(migration.name, migration);
  }

  const seen = new Set<string>();
  const baseline = new Map<string, string>();
  const rehash = options.direction === 'rehash';
  const failures: string[] = [];
  const changed: string[] = [];
  const missing: string[] = [];
  const unsupported: string[] = [];
  const unchanged: string[] = [];
  for (const { name, hash } of history) {
    const migration = definitions.get(name);
    if (!migration) {
      throw new Error(
        `Cannot check integrity: missing definition for applied migration ${name}`
      );
    }
    if (seen.has(name)) {
      throw new Error(
        `Cannot check integrity: duplicate history for migration ${name}`
      );
    }
    seen.add(name);

    const reference = isMigrationHash(hash) ? hash : undefined;
    if (!rehash && reference === undefined) {
      const reason =
        hash == null
          ? 'Missing integrity hash'
          : 'Unsupported integrity hash format';
      failures.push(`${reason} for migration ${name}`);
      continue;
    }

    let up: string;
    try {
      up = await migration.prepareIntegrityUp(
        reference,
        options.direction === 'redo'
      );
    } catch (error) {
      if (!(error instanceof IntegrityDbAccessError)) {
        throw error;
      }
      failures.push(error.message);
      continue;
    }
    if (!rehash) {
      if (up !== hash) {
        failures.push(`Integrity hash mismatch for migration ${name}`);
      }
      continue;
    }

    baseline.set(name, up);
    if (hash == null) {
      missing.push(name);
    } else if (reference === undefined) {
      unsupported.push(name);
    } else if (up === hash) {
      unchanged.push(name);
    } else {
      changed.push(name);
    }
  }
  if (failures.length > 0) {
    if (!rehash) {
      failures.push(
        'Review with rehash --dry-run --verbose before using rehash to accept all current up SQL.'
      );
    }
    throw new Error(failures.join('\n'));
  }
  if (rehash && options.dryRun) {
    for (const [label, names] of Object.entries({
      Changed: changed,
      'Missing hash': missing,
      'Unsupported hash format': unsupported,
      Unchanged: unchanged,
    })) {
      if (names.length > 0) {
        logger.info(`> ${label}: ${names.join(', ')}`);
      }
    }
  } else if (unsupported.length > 0) {
    logger.warn(
      `> Unsupported hash format: ${unsupported.join(', ')}. Rehash will replace these hashes.`
    );
  }
  return baseline;
}

export async function rehashMigrations(
  db: DBConnection,
  options: RunnerOption,
  logger: Logger,
  migrations: Migration[],
  baseline: Map<string, string>,
  hasHashColumn: boolean,
  callerTransaction: boolean
): Promise<RunMigration[]> {
  if (baseline.size === 0) {
    logger.info('No applied migrations to rehash.');
    return [];
  }
  const names = [...baseline.keys()];
  if (!options.dryRun) {
    logger.info(`> Accepting current up SQL for: ${names.join(', ')}`);
    const table = getMigrationTableName(options);
    const addColumn = `ALTER TABLE ${table} ADD COLUMN ${migrationHashColumn} text`;
    // CockroachDB needs the new column committed before it can be updated.
    if (!callerTransaction && !hasHashColumn) {
      await db.query(addColumn);
    }

    const savepoint = 'pgm_rehash';
    await db.query(callerTransaction ? `SAVEPOINT ${savepoint}` : 'BEGIN');
    try {
      if (callerTransaction && !hasHashColumn) {
        await db.query(addColumn);
      }
      const rows: Array<{ name: string; hash: string }> = await db.select(
        `UPDATE ${table} AS history SET ${migrationHashColumn} = baseline.hash FROM unnest($1::text[], $2::text[]) AS baseline(name, hash) WHERE history.name = baseline.name RETURNING history.name, history.${migrationHashColumn} AS hash`,
        [names, [...baseline.values()]]
      );
      // Triggers and row-level policies can skip updates without a database error.
      const stored = new Map(rows.map(({ name, hash }) => [name, hash]));
      if (
        stored.size !== baseline.size ||
        names.some((name) => stored.get(name) !== baseline.get(name))
      ) {
        throw new Error(
          'Could not store every requested migration hash. Rehash rolled back.'
        );
      }
      await db.query(
        callerTransaction ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT'
      );
    } catch (error) {
      try {
        if (callerTransaction) {
          await db.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await db.query(`RELEASE SAVEPOINT ${savepoint}`);
        } else {
          await db.query('ROLLBACK');
        }
      } catch (rollbackError) {
        logger.warn(String(rollbackError));
      }
      throw error;
    }
  }

  return migrations
    .filter(({ name }) => baseline.has(name))
    .map(({ path, name, timestamp }) => ({ path, name, timestamp }));
}
