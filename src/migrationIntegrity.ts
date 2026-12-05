import type { DBConnection } from './db';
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
  options: RunnerOption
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

    if (options.direction !== 'rehash' && !isMigrationHash(hash)) {
      const reason =
        hash == null
          ? 'Missing integrity hash'
          : 'Unsupported integrity hash format';
      throw new Error(
        `${reason} for migration ${name}. Review the migration and use rehash to accept the current SQL.`
      );
    }

    const up = await migration.prepareIntegrityUp(
      isMigrationHash(hash) ? hash : undefined,
      options.direction === 'redo'
    );
    if (options.direction !== 'rehash' && up !== hash) {
      throw new Error(
        `Integrity hash mismatch for migration ${name}. Review its generated up SQL before using rehash to accept a change.`
      );
    }
    if (options.direction === 'rehash') {
      baseline.set(name, up);
    }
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
  logger.info(
    `> ${options.dryRun ? 'Would accept' : 'Accepting'} current up SQL for: ${names.join(', ')}`
  );

  if (!options.dryRun) {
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
