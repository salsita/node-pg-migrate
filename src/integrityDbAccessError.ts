import type { MigrationDirection } from './runner';

export class IntegrityDbAccessError extends Error {
  constructor(name: string, direction: MigrationDirection) {
    super(
      `Migration ${name} used pgm.db during ${direction}. Integrity checking requires deterministic SQL queued through the migration builder.`
    );
    this.name = 'IntegrityDbAccessError';
  }
}
