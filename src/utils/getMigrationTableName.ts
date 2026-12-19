import type { RunnerOption } from '../runner';
import { getMigrationTableSchema } from './getMigrationTableSchema';
import { quote } from './quote';

// History uses the same literal schema names as CREATE SCHEMA and SET search_path,
// even when the migration builder decamelizes application objects.
export function getMigrationTableName(
  options: RunnerOption,
  schema: string = getMigrationTableSchema(options)
): string {
  return `${quote(schema)}.${quote(options.migrationsTable)}`;
}
