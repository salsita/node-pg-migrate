import type { Reference } from '../generalTypes';
import type { IndexStorageParameters } from '../indexes/createIndex';
import type { ColumnCheck, ReferencesOptions } from './shared';

type Columns = string | ReadonlyArray<string>;

interface ConstraintAttributes {
  name?: string;
  comment?: string | null;
}

interface Timing {
  deferrable?: boolean;
  deferred?: boolean;
}

/** Index parameters accepted by PRIMARY KEY and UNIQUE constraint definitions. */
export interface ConstraintIndexOptions {
  /** Additional columns in a table-level PRIMARY KEY or UNIQUE index. */
  include?: Columns;
  storageParameters?: IndexStorageParameters;
  tablespace?: string;
}

type KeyOptions = Timing & { index?: ConstraintIndexOptions };
type ColumnKeyOptions = Timing & {
  index?: ConstraintIndexOptions & { include?: never };
};
type ForeignOptions = Timing &
  Pick<ReferencesOptions, 'match' | 'onDelete' | 'onUpdate'>;

type CheckOptions = { deferrable?: false; deferred?: false };
type Check<E> = CheckOptions &
  ({ type: 'CHECK'; expression: E } | { type?: 'CHECK'; check: E });

type ExcludeExpression = Timing &
  (
    | { type: 'EXCLUDE'; expression: string }
    | { type?: 'EXCLUDE'; exclude: string }
  );

type TableKey =
  | { type: 'PRIMARY KEY' | 'UNIQUE'; columns: Columns }
  | { type?: 'PRIMARY KEY'; primaryKey: Columns }
  | { type?: 'UNIQUE'; unique: Columns };

type ColumnKey =
  | { type: 'PRIMARY KEY' | 'UNIQUE' }
  | { type?: 'PRIMARY KEY'; primaryKey: true }
  | { type?: 'UNIQUE'; unique: true };

type ForeignKey = ForeignOptions & {
  type?: 'FOREIGN KEY';
  references: Reference | { name: string; schema?: string; columns?: Columns };
};

type AllKeys<T> = T extends unknown ? keyof T : never;

// Also reject objects with keys from different shorthand variants when no
// explicit discriminant was supplied (including objects stored in variables).
type OneConstraint<T, K extends PropertyKey = AllKeys<T>> = T extends unknown
  ? ConstraintAttributes & T & Partial<Record<Exclude<K, keyof T>, never>>
  : never;

type TableDefinition =
  | Check<string>
  | ExcludeExpression
  | (TableKey & KeyOptions)
  | (ForeignKey & { columns: Columns });

/** One constraint in a table's constraints array. */
export type TableConstraint = OneConstraint<TableDefinition> & {
  usingIndex?: never;
};

/** One constraint on the enclosing column, including reusable CHECK callbacks. */
export type ColumnConstraint = OneConstraint<
  | Check<ColumnCheck>
  | ExcludeExpression
  | (ColumnKey & ColumnKeyOptions)
  | ForeignKey
> & { columns?: never; usingIndex?: never };

/** Constraints accepted by addConstraint, which may also adopt a unique index. */
export type AddTableConstraint = OneConstraint<
  | TableDefinition
  | (Timing & {
      type: 'PRIMARY KEY' | 'UNIQUE';
      usingIndex: string;
    })
>;

/** Expanded options under the constraint's shorthand key on a column. */
export interface ColumnConstraintShorthands {
  check?: ConstraintAttributes &
    CheckOptions & { type?: 'CHECK'; expression: ColumnCheck };
  exclude?: ConstraintAttributes &
    Timing & { type?: 'EXCLUDE'; expression: string };
  primaryKey?: ConstraintAttributes &
    ColumnKeyOptions & { type?: 'PRIMARY KEY' };
  unique?: ConstraintAttributes & ColumnKeyOptions & { type?: 'UNIQUE' };
  references?: ConstraintAttributes & ForeignKey;
}
