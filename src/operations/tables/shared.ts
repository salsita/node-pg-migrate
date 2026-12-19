import type { MigrationOptions } from '../../migrationOptions';
import {
  applyType,
  escapeValue,
  isPgLiteral,
  makeComment,
  toArray,
} from '../../utils';
import type { Literal } from '../../utils/createTransformer';
import type {
  DefaultValue,
  IfNotExistsOption,
  Name,
  Reference,
} from '../generalTypes';
import { getNameString, isNameObject } from '../generalTypes';
import type { SequenceOptions } from '../sequences';
import { parseSequenceOptions } from '../sequences';
import { expandColumnConstraints } from './columnConstraints';
import type {
  ColumnConstraint,
  ColumnConstraintShorthands,
  TableConstraint,
} from './structuredConstraints';
import { createConstraintRenderer } from './structuredConstraints';

export type Action =
  | 'NO ACTION'
  | 'RESTRICT'
  | 'CASCADE'
  | 'SET NULL'
  | 'SET DEFAULT';

export interface ReferencesOptions {
  referencesConstraintName?: string;

  referencesConstraintComment?: string;

  references: Reference;

  onDelete?: Action;

  onUpdate?: Action;

  match?: 'FULL' | 'SIMPLE';
}

export type SequenceGeneratedOptions = {
  precedence: 'ALWAYS' | 'BY DEFAULT';
} & SequenceOptions;

/** SQL expression, or a callback receiving the quoted column identifier. */
export type ColumnCheck = string | ((column: string) => string);

export interface ColumnDefinition extends Partial<ReferencesOptions> {
  type: string;

  array?: boolean | number;

  collation?: string;

  unique?: boolean;

  primaryKey?: boolean;

  notNull?: boolean;

  default?: DefaultValue;

  check?: ColumnCheck;

  constraints?: ReadonlyArray<ColumnConstraint>;

  deferrable?: boolean;

  deferred?: boolean;

  comment?: string | null;

  sequenceGenerated?: SequenceGeneratedOptions;

  expressionGenerated?: string;
}

export interface ColumnDefinitions {
  [name: string]: ColumnDefinition | string;
}

/** Column input also accepting an expanded object under a shorthand key. */
export type ColumnDefinitionInput = Omit<
  ColumnDefinition,
  keyof ColumnConstraintShorthands
> & {
  [K in Exclude<keyof ColumnConstraintShorthands, 'exclude'>]?:
    | ColumnConstraintShorthands[K]
    | (K extends keyof ColumnDefinition ? ColumnDefinition[K] : never);
} & { exclude?: string | ColumnConstraintShorthands['exclude'] };

export interface ColumnDefinitionsInput {
  [name: string]: ColumnDefinitionInput | string;
}

export type Like =
  | 'COMMENTS'
  | 'CONSTRAINTS'
  | 'DEFAULTS'
  | 'IDENTITY'
  | 'INDEXES'
  | 'STATISTICS'
  | 'STORAGE'
  | 'ALL';

export interface LikeOptions {
  including?: Like | Like[];

  excluding?: Like | Like[];
}

export interface ForeignKeyOptions extends ReferencesOptions {
  columns: Name | Name[];
}

export interface ConstraintOptions {
  check?: string | string[];

  unique?: Name | Array<Name | Name[]>;

  primaryKey?: Name | Name[];

  /** @deprecated Use a structured FOREIGN KEY with its own name and options. */
  foreignKeys?: ForeignKeyOptions | ForeignKeyOptions[];

  exclude?: string;

  deferrable?: boolean;

  deferred?: boolean;

  comment?: string;
}

export type PartitionStrategy = 'RANGE' | 'LIST' | 'HASH';

export interface PartitionColumnOptions {
  name: string;
  collate?: string;
  opclass?: string;
}

export interface PartitionOptions {
  strategy: PartitionStrategy;
  columns:
    | Array<string | PartitionColumnOptions>
    | string
    | PartitionColumnOptions;
}

export interface TableOptions extends IfNotExistsOption {
  temporary?: boolean;

  inherits?: Name;

  like?: Name | { table: Name; options?: LikeOptions };

  constraints?: ConstraintOptions;

  comment?: string | null;

  partition?: PartitionOptions;

  unlogged?: boolean;
}

export type TableOptionsInput = Omit<TableOptions, 'constraints'> & {
  constraints?: ConstraintOptions | ReadonlyArray<TableConstraint>;
};

export function parseReferences(
  options: ReferencesOptions,
  literal: Literal
): string {
  const { references, match, onDelete, onUpdate } = options;

  const columns =
    !isPgLiteral(references) &&
    isNameObject(references) &&
    'columns' in references &&
    references.columns !== undefined
      ? toArray(references.columns).map(literal)
      : [];
  const columnsStr = columns.length > 0 ? ` (${columns.join(', ')})` : '';
  const table =
    typeof references === 'string' &&
    (references.startsWith('"') || references.endsWith(')'))
      ? references
      : literal(references);

  const clauses: string[] = [`REFERENCES ${table}${columnsStr}`];

  if (match) {
    clauses.push(`MATCH ${match}`);
  }

  if (onDelete) {
    clauses.push(`ON DELETE ${onDelete}`);
  }

  if (onUpdate) {
    clauses.push(`ON UPDATE ${onUpdate}`);
  }

  return clauses.join(' ');
}

export function parseDeferrable(options: { deferred?: boolean }): string {
  return `DEFERRABLE INITIALLY ${options.deferred ? 'DEFERRED' : 'IMMEDIATE'}`;
}

export function parseConstraints(
  table: Name,
  options: ConstraintOptions,
  optionName: string | null,
  literal: Literal
): {
  constraints: string[];
  comments: string[];
  names: string[];
  keys: Name[][];
} {
  const {
    check,
    unique,
    primaryKey,
    // Legacy migrations still use the foreignKeys option.
    // oxlint-disable-next-line typescript/no-deprecated
    foreignKeys,
    exclude,
    deferrable,
    comment,
  }: ConstraintOptions = options;

  const tableName = getNameString(table);

  const keys: Name[][] = [];
  const names: string[] = [];
  function constraintName(name: string) {
    names.push(name);
    return literal(name);
  }

  let constraints: string[] = [];
  const comments: string[] = [];

  if (check) {
    if (Array.isArray(check)) {
      for (const [i, ch] of check.entries()) {
        const name = constraintName(optionName || `${tableName}_chck_${i + 1}`);
        constraints.push(`CONSTRAINT ${name} CHECK (${ch})`);
      }
    } else {
      const name = constraintName(optionName || `${tableName}_chck`);
      constraints.push(`CONSTRAINT ${name} CHECK (${check})`);
    }
  }

  if (unique) {
    const uniqueArray: Array<Name | Name[]> = toArray(unique);
    const isArrayOfArrays = uniqueArray.some((uniqueSet) =>
      Array.isArray(uniqueSet)
    );

    // `unique` accepts a single column, a column set, or a list of column sets,
    // which the element type cannot express once the sets are nested.
    // oxlint-disable typescript/no-unsafe-type-assertion
    for (const uniqueSet of (isArrayOfArrays
      ? uniqueArray
      : [uniqueArray]) as Array<Name | Name[]>) {
      // oxlint-enable typescript/no-unsafe-type-assertion
      const cols = toArray(uniqueSet);
      keys.push(cols);
      const name = constraintName(
        optionName || `${tableName}_uniq_${cols.map(getNameString).join('_')}`
      );

      constraints.push(
        `CONSTRAINT ${name} UNIQUE (${cols.map(literal).join(', ')})`
      );
    }
  }

  if (primaryKey) {
    const name = constraintName(optionName || `${tableName}_pkey`);
    const cols = toArray(primaryKey);
    keys.push(cols);
    const key = cols.map(literal).join(', ');

    constraints.push(`CONSTRAINT ${name} PRIMARY KEY (${key})`);
  }

  if (foreignKeys) {
    for (const fk of toArray(foreignKeys)) {
      const { columns, referencesConstraintName, referencesConstraintComment } =
        fk;

      const cols = toArray(columns);
      const name = constraintName(
        referencesConstraintName ||
          optionName ||
          `${tableName}_fk_${cols.map(getNameString).join('_')}`
      );
      const key = cols.map(literal).join(', ');
      const referencesStr = parseReferences(fk, literal);

      constraints.push(
        `CONSTRAINT ${name} FOREIGN KEY (${key}) ${referencesStr}`
      );

      if (referencesConstraintComment) {
        comments.push(
          makeComment(
            `CONSTRAINT ${name} ON`,
            literal(table),
            referencesConstraintComment
          )
        );
      }
    }
  }

  if (exclude) {
    const name = constraintName(optionName || `${tableName}_excl`);
    constraints.push(`CONSTRAINT ${name} EXCLUDE ${exclude}`);
  }

  if (deferrable) {
    constraints = constraints.map(
      (constraint) => `${constraint} ${parseDeferrable(options)}`
    );
  }

  if (comment) {
    if (!optionName) {
      throw new Error('cannot comment on unspecified constraints');
    }

    comments.push(
      makeComment(
        `CONSTRAINT ${literal(optionName)} ON`,
        literal(table),
        comment
      )
    );
  }

  return {
    constraints,
    comments,
    keys,
    names,
  };
}

function isConstraintList(
  value: TableOptionsInput['constraints']
): value is ReadonlyArray<TableConstraint> {
  return Array.isArray(value);
}

export function parseColumns(
  tableName: Name,
  columns: ColumnDefinitionsInput,
  mOptions: MigrationOptions,
  {
    tableConstraints,
    ifNotExists = false,
    namesOnly = false,
  }: {
    tableConstraints?: TableOptionsInput['constraints'];
    ifNotExists?: boolean;
    namesOnly?: boolean;
  } = {}
): {
  columns: string[];
  constraints: string[];
  constraintsAfterCreate: string[];
  comments: string[];
  dropConstraints: string[];
} {
  const extendingTypeShorthands = mOptions.typeShorthands;
  const entries = Object.entries(columns).map(
    ([key, column]) =>
      [
        key,
        expandColumnConstraints(applyType(column, extendingTypeShorthands)),
      ] as const
  );
  const tableDefinitions = isConstraintList(tableConstraints)
    ? tableConstraints
    : [];
  const legacy = isConstraintList(tableConstraints)
    ? {}
    : { ...tableConstraints };
  const hasStructured =
    tableDefinitions.length > 0 ||
    entries.some(
      ([, column]) => column.constraints && column.constraints.length > 0
    );
  const renderer = createConstraintRenderer(tableName, mOptions, {
    namesOnly,
    ifNotExists,
  });
  const primaryColumns = entries
    .filter(([, { primaryKey }]) => Boolean(primaryKey))
    .map(([columnName]) => columnName);
  const multiplePrimaryColumns = primaryColumns.length > 1;

  // Only createTable infers a composite key from multiple legacy column flags.
  if (multiplePrimaryColumns && tableConstraints !== undefined) {
    if (Object.hasOwn(legacy, 'primaryKey')) {
      throw new Error(
        'There is duplicate constraint definition in table and columns options: primaryKey'
      );
    }
    legacy.primaryKey = primaryColumns;
  } else if (hasStructured && primaryColumns.length > 0 && legacy.primaryKey) {
    throw new TypeError('A table can have only one PRIMARY KEY');
  }

  const table = parseConstraints(tableName, legacy, '', mOptions.literal);
  if (hasStructured) {
    if (legacy.primaryKey || primaryColumns.length > 0) {
      renderer.reservePrimaryKey();
    }
    for (const name of table.names) {
      renderer.reserve(name);
    }
    for (const key of table.keys) {
      renderer.reserveKey(key, legacy);
    }
    for (const [column, options] of entries) {
      // Legacy timing follows the last inline constraint on the column.
      const keyTiming =
        options.references || options.check || options.notNull
          ? undefined
          : options;
      const inlinePrimary = options.primaryKey && !multiplePrimaryColumns;
      if (options.unique) {
        renderer.reserveKey([column], inlinePrimary ? undefined : keyTiming);
      }
      if (inlinePrimary) {
        renderer.reserveKey([column], keyTiming);
      }
      if (options.references) {
        if (options.referencesConstraintName) {
          renderer.reserve(options.referencesConstraintName);
        } else if (options.referencesConstraintComment) {
          renderer.reserve(`${getNameString(tableName)}_fk_${column}`);
        }
      }
    }
  }

  const comments = namesOnly
    ? []
    : entries
        .map(([columnName, { comment }]) => {
          return (
            comment !== undefined &&
            makeComment(
              'COLUMN',
              `${mOptions.literal(tableName)}.${mOptions.literal(columnName)}`,
              comment
            )
          );
        })
        .filter((comment): comment is string => Boolean(comment));

  const dropConstraints: string[] = [];
  const constraintsAfterCreate: string[] = [];
  let hasExclusion = Boolean(legacy.exclude);

  function addTableConstraint({
    type,
    sql,
  }: ReturnType<typeof renderer.render>) {
    // CREATE TABLE can merge equivalent exclusions, silently losing a name.
    // Individual ADD CONSTRAINT actions preserve every definition.
    if (type === 'EXCLUDE' && tableConstraints !== undefined) {
      if (hasExclusion) {
        constraintsAfterCreate.push(sql);
        return;
      }
      hasExclusion = true;
    }
    table.constraints.push(sql);
  }

  function renderColumnConstraints(
    column: string,
    definitions: ReadonlyArray<ColumnConstraint> = []
  ) {
    const inline = [];
    for (const definition of definitions) {
      const constraint = renderer.render(definition, { column });
      if (constraint.comment) {
        comments.push(constraint.comment);
      }
      if (constraint.type === 'EXCLUDE') {
        addTableConstraint(constraint);
      } else {
        inline.push(constraint.sql);
      }
      // A raw expression may reference a different column or no column at all.
      if (constraint.type === 'CHECK' || constraint.type === 'EXCLUDE') {
        dropConstraints.push(constraint.name);
      }
    }
    return inline;
  }

  const columnLines = entries.map(([columnName, options]) => {
    if (namesOnly) {
      renderColumnConstraints(columnName, options.constraints);
      return '';
    }
    const {
      type,
      array,
      collation,
      default: defaultValue,
      unique,
      primaryKey,
      notNull,
      check,
      references,
      referencesConstraintName,
      referencesConstraintComment,
      deferrable,
      expressionGenerated,
    }: ColumnDefinition = options;

    const sequenceGenerated = options.sequenceGenerated;
    const constraints: string[] = [];

    if (collation) {
      constraints.push(`COLLATE ${collation}`);
    }

    if (defaultValue !== undefined) {
      constraints.push(`DEFAULT ${escapeValue(defaultValue)}`);
    }

    if (unique) {
      constraints.push('UNIQUE');
    }

    if (primaryKey && !multiplePrimaryColumns) {
      constraints.push('PRIMARY KEY');
    }

    if (notNull) {
      constraints.push('NOT NULL');
    }

    if (check) {
      const expression =
        typeof check === 'function'
          ? check(mOptions.literal(columnName))
          : check;
      if (
        typeof check === 'function' &&
        (typeof expression !== 'string' || expression.trim() === '')
      ) {
        throw new TypeError(
          `"check" callback for column "${columnName}" must return a non-empty SQL string`
        );
      }
      constraints.push(`CHECK (${expression})`);
    }

    if (references) {
      const name =
        referencesConstraintName ||
        (referencesConstraintComment
          ? `${getNameString(tableName)}_fk_${columnName}`
          : '');
      const constraintName = name
        ? `CONSTRAINT ${mOptions.literal(name)} `
        : '';
      constraints.push(
        `${constraintName}${parseReferences({ ...options, references }, mOptions.literal)}`
      );

      if (referencesConstraintComment) {
        comments.push(
          makeComment(
            `CONSTRAINT ${mOptions.literal(name)} ON`,
            mOptions.literal(tableName),
            referencesConstraintComment
          )
        );
      }
    }

    if (deferrable) {
      constraints.push(parseDeferrable(options));
    }

    if (sequenceGenerated) {
      const sequenceOptions = parseSequenceOptions(
        extendingTypeShorthands,
        sequenceGenerated
      ).join(' ');
      constraints.push(
        `GENERATED ${sequenceGenerated.precedence} AS IDENTITY${sequenceOptions ? ` (${sequenceOptions})` : ''}`
      );
    }

    if (expressionGenerated) {
      constraints.push(`GENERATED ALWAYS AS (${expressionGenerated}) STORED`);
    }

    constraints.push(
      ...renderColumnConstraints(columnName, options.constraints)
    );

    const constraintsStr =
      constraints.length > 0 ? ` ${constraints.join(' ')}` : '';

    const baseType = typeof type === 'object' ? mOptions.literal(type) : type;

    const sType =
      array === true
        ? `${baseType} ARRAY`
        : typeof array === 'number'
          ? `${baseType} ARRAY[${array}]`
          : baseType;

    return `${mOptions.literal(columnName)} ${sType}${constraintsStr}`;
  });

  for (const definition of tableDefinitions) {
    const constraint = renderer.render(definition, 'table');
    addTableConstraint(constraint);
    if (constraint.comment) {
      table.comments.push(constraint.comment);
    }
  }
  return {
    columns: columnLines,
    constraints: table.constraints,
    constraintsAfterCreate,
    comments: [...comments, ...table.comments],
    dropConstraints,
  };
}

export function parseLike(
  like: Name | { table: Name; options?: LikeOptions },
  literal: Literal
): string {
  const formatOptions = (
    name: 'INCLUDING' | 'EXCLUDING',
    options?: Like | Like[]
  ) =>
    toArray(options)
      .filter((option): option is Like => option !== undefined)
      .map((option) => ` ${name} ${option}`)
      .join('');

  const table =
    typeof like === 'string' || !('table' in like) ? like : like.table;
  const options =
    typeof like === 'string' ||
    !('options' in like) ||
    like.options === undefined
      ? ''
      : [
          formatOptions('INCLUDING', like.options.including),
          formatOptions('EXCLUDING', like.options.excluding),
        ].join('');

  return `LIKE ${literal(table)}${options}`;
}
