import { createHash } from 'node:crypto';
import type { MigrationOptions } from '../../migrationOptions';
import {
  formatOption,
  isPgLiteral,
  makeComment,
  quote,
  toArray,
} from '../../utils';
import type { Name, Reference } from '../generalTypes';
import { getNameString, isNameObject } from '../generalTypes';
import type { Action, ReferencesOptions } from './shared';
import { parseDeferrable, parseReferences } from './shared';
import type {
  AddTableConstraint,
  ColumnConstraint,
  ConstraintIndexOptions,
} from './structuredConstraintTypes';

export type {
  AddTableConstraint,
  ColumnConstraint,
  ColumnConstraintShorthands,
  ConstraintIndexOptions,
  TableConstraint,
} from './structuredConstraintTypes';

const shorthandTypes = {
  check: 'CHECK',
  exclude: 'EXCLUDE',
  unique: 'UNIQUE',
  primaryKey: 'PRIMARY KEY',
  references: 'FOREIGN KEY',
} as const;

type ConstraintType = (typeof shorthandTypes)[keyof typeof shorthandTypes];
type ConstraintContext = 'table' | 'addConstraint' | { column: string };
type Definition = AddTableConstraint | ColumnConstraint;

const actions = new Set([
  'NO ACTION',
  'RESTRICT',
  'CASCADE',
  'SET NULL',
  'SET DEFAULT',
]);

function isAction(value: unknown): value is Action {
  return typeof value === 'string' && actions.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) {
    throw new TypeError(
      `${field} must be a non-empty identifier without NUL characters`
    );
  }
  return value;
}

function identifiers(value: unknown, field: string): string[] {
  const list: unknown[] = Array.isArray(value) ? value : [value];
  if (list.length === 0) {
    throw new TypeError(`${field} requires at least one column`);
  }
  return Array.from(list, (entry) => identifier(entry, field));
}

function validateFields(
  options: object,
  allowed: ReadonlyArray<string>,
  label: string
) {
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`${label} does not support "${key}"`);
    }
  }
}

function constraintType(definition: Definition): ConstraintType {
  const kinds = new Set<ConstraintType>();
  if (definition.type !== undefined) {
    if (!Object.values(shorthandTypes).includes(definition.type)) {
      throw new TypeError(`Unknown constraint type: ${definition.type}`);
    }
    kinds.add(definition.type);
  }
  for (const [key, type] of Object.entries(shorthandTypes)) {
    if (Object.hasOwn(definition, key)) {
      kinds.add(type);
    }
  }
  if (kinds.size !== 1) {
    throw new TypeError(
      'A structured constraint must specify exactly one constraint type'
    );
  }
  const [type] = kinds;
  return type;
}

function indexParameters(
  index: ConstraintIndexOptions | undefined,
  { literal }: MigrationOptions
) {
  if (index === undefined) {
    return '';
  }
  if (!isRecord(index)) {
    throw new TypeError('index must be a constraint index options object');
  }
  validateFields(
    index,
    ['include', 'storageParameters', 'tablespace'],
    'constraint index'
  );
  let sql = '';
  if (index.include !== undefined) {
    sql += ` INCLUDE (${identifiers(index.include, 'index.include').map(literal).join(', ')})`;
  }
  if (index.storageParameters !== undefined) {
    if (!isRecord(index.storageParameters)) {
      throw new TypeError('index.storageParameters must be an object');
    }
    const entries = Object.entries(index.storageParameters).map(
      ([key, value]) => {
        if (
          typeof value !== 'number' &&
          typeof value !== 'string' &&
          typeof value !== 'boolean'
        ) {
          throw new TypeError(
            `Invalid constraint index storage parameter "${key}"`
          );
        }
        return formatOption(
          quote(identifier(key, 'index storage parameter name')),
          value
        );
      }
    );
    if (entries.length > 0) {
      sql += ` WITH (${entries.join(', ')})`;
    }
  }
  if (index.tablespace !== undefined) {
    sql += ` USING INDEX TABLESPACE ${literal(identifier(index.tablespace, 'index.tablespace'))}`;
  }
  return sql;
}

function referenceTarget(ref: unknown, arity: number): Reference {
  if (isPgLiteral(ref)) {
    return ref;
  }
  if (typeof ref === 'string') {
    // The legacy reference parser also accepts preformatted SQL strings.
    // Structured definitions treat strings as identifiers and PgLiteral as SQL.
    return { name: identifier(ref, 'references') };
  }
  if (!isNameObject(ref)) {
    throw new TypeError('references must identify a target table');
  }
  identifier(ref.name, 'referenced table');
  if (ref.schema !== undefined) {
    identifier(ref.schema, 'referenced schema');
  }
  if (!('columns' in ref) || ref.columns === undefined) {
    return ref;
  }
  const columns = identifiers(ref.columns, 'references.columns');
  if (columns.length !== arity) {
    throw new TypeError(
      'FOREIGN KEY must have the same number of local and referenced columns'
    );
  }
  return { ...ref, columns };
}

function timing(options: { deferrable?: boolean; deferred?: boolean }): string {
  for (const key of ['deferrable', 'deferred'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') {
      throw new TypeError(`${key} must be a boolean`);
    }
  }
  if (options.deferred && !options.deferrable) {
    throw new TypeError('deferred requires deferrable: true');
  }
  return options.deferrable ? ` ${parseDeferrable(options)}` : '';
}

interface RenderedConstraint {
  type: ConstraintType;
  name: string;
  sql: string;
  comment?: string;
  usingIndex?: string;
}

const suffixes: Record<ConstraintType, string> = {
  CHECK: 'chck',
  EXCLUDE: 'excl',
  UNIQUE: 'uniq',
  'PRIMARY KEY': 'pkey',
  'FOREIGN KEY': 'fk',
};

// Default PostgreSQL identifiers are at most 63 UTF-8 bytes. Preserve full
// code points when leaving room for the suffix of a generated name.
function truncateIdentifier(value: string, bytes = 63): string {
  let result = '';
  for (const character of value) {
    bytes -= Buffer.byteLength(character);
    if (bytes < 0) {
      break;
    }
    result += character;
  }
  return result;
}

export interface ConstraintRenderer {
  reserve(this: void, name: string): void;
  reservePrimaryKey(this: void): void;
  reserveKey(
    this: void,
    columns: ReadonlyArray<Name>,
    timing?: { deferrable?: boolean; deferred?: boolean }
  ): void;
  render(
    this: void,
    definition: Definition,
    context: ConstraintContext
  ): RenderedConstraint;
}

export function createConstraintRenderer(
  table: Name,
  mOptions: MigrationOptions,
  {
    namesOnly = false,
    ifNotExists = false,
  }: { namesOnly?: boolean; ifNotExists?: boolean } = {}
): ConstraintRenderer {
  const names = new Set<string>();
  const keys = new Set<string>();
  let hasPrimaryKey = false;
  const { literal } = mOptions;

  // An object-form identifier is never interpreted as a raw SQL expression.
  const normalized = (name: string) => mOptions.schemalize({ name });
  const reserve = (name: string) => {
    names.add(truncateIdentifier(normalized(name)));
  };

  function keySignature(
    columns: ReadonlyArray<Name>,
    {
      deferrable = false,
      deferred = false,
    }: { deferrable?: boolean; deferred?: boolean },
    include: ReadonlyArray<string> = []
  ) {
    return JSON.stringify([
      columns.map(literal),
      include.map(literal),
      deferrable,
      deferrable && deferred,
    ]);
  }

  function reserveKey(columns: ReadonlyArray<Name>, options = {}) {
    keys.add(keySignature(columns, options));
  }

  function reservePrimaryKey() {
    if (hasPrimaryKey) {
      throw new TypeError('A table can have only one PRIMARY KEY');
    }
    hasPrimaryKey = true;
  }

  function allocateName(
    explicit: string | undefined,
    type: ConstraintType,
    columns: string[]
  ): string {
    if (explicit !== undefined) {
      identifier(explicit, 'constraint name');
      if (names.has(truncateIdentifier(normalized(explicit)))) {
        throw new TypeError(`Duplicate constraint name "${explicit}"`);
      }
      reserve(explicit);
      return explicit;
    }
    const tableName = getNameString(table);
    const label = suffixes[type];
    let stem = normalized([tableName, label, ...columns].join('_'));
    let suffix = '';
    if (Buffer.byteLength(stem) > 63) {
      // Keep the type and full hash visible even when an ordinal is needed.
      const hash = createHash('sha256').update(stem).digest('hex').slice(0, 8);
      stem = normalized([tableName, ...columns].join('_'));
      suffix = `_${label}_${hash}`;
    }
    const withEnding = (ending: string) =>
      truncateIdentifier(stem, 63 - ending.length) + ending;
    let name = suffix ? withEnding(suffix) : stem;
    for (let ordinal = 2; names.has(name); ordinal += 1) {
      name = withEnding(`${suffix}_${ordinal}`);
    }
    names.add(name);
    return name;
  }

  function render(
    input: Definition,
    context: ConstraintContext
  ): RenderedConstraint {
    if (!isRecord(input)) {
      throw new TypeError('Expected a structured constraint object');
    }
    const definition = { ...input };
    for (const [key, value] of Object.entries(definition)) {
      if (value === undefined) {
        Reflect.deleteProperty(definition, key);
      }
    }
    const type = constraintType(definition);
    if ('usingIndex' in definition && context !== 'addConstraint') {
      throw new TypeError('usingIndex is only supported by addConstraint');
    }
    const column = typeof context === 'object' ? context.column : undefined;
    const allowed = ['type', 'name', 'comment'];
    if (type !== 'CHECK') {
      allowed.push('deferrable', 'deferred');
    } else if (definition.deferrable === false) {
      allowed.push('deferrable');
    }

    let body = '';
    let columns = column === undefined ? [] : [column];
    let usingIndex: string | undefined;

    switch (type) {
      case 'PRIMARY KEY':
      case 'UNIQUE': {
        const key = type === 'UNIQUE' ? 'unique' : 'primaryKey';
        allowed.push(key, 'index');
        if (context === 'addConstraint' && 'usingIndex' in definition) {
          allowed.push('usingIndex');
          usingIndex = identifier(definition.usingIndex, 'usingIndex');
          if (
            'columns' in definition ||
            'index' in definition ||
            key in definition
          ) {
            throw new TypeError(
              'usingIndex cannot be combined with columns or index parameters'
            );
          }
          body = `${type} USING INDEX ${literal(usingIndex)}`;
          break;
        }
        if (column === undefined) {
          allowed.push('columns');
          if ('columns' in definition && key in definition) {
            throw new TypeError(`Specify columns or ${key} once`);
          }
          columns = identifiers(
            'columns' in definition ? definition.columns : definition[key],
            `${type} columns`
          );
        } else if (definition.index?.include !== undefined) {
          throw new TypeError(
            'index.include requires a table-level PRIMARY KEY or UNIQUE constraint'
          );
        } else if (key in definition && definition[key] !== true) {
          throw new TypeError(`Column shorthand "${key}" must be true`);
        }
        const keys =
          column === undefined ? ` (${columns.map(literal).join(', ')})` : '';
        body = type + keys + indexParameters(definition.index, mOptions);
        break;
      }

      case 'CHECK':
      case 'EXCLUDE': {
        const key = type === 'CHECK' ? 'check' : 'exclude';
        allowed.push(key, 'expression');
        if ('expression' in definition && key in definition) {
          throw new TypeError(`Specify expression or ${key} once`);
        }
        const expression =
          'expression' in definition ? definition.expression : definition[key];
        let sql: string;
        if (
          typeof expression === 'function' &&
          type === 'CHECK' &&
          column !== undefined
        ) {
          sql = namesOnly
            ? ''
            : nonempty(expression(literal(column)), 'CHECK callback result');
        } else {
          sql = nonempty(expression, `${type} expression`);
        }
        body = type === 'CHECK' ? `CHECK (${sql})` : `EXCLUDE ${sql}`;
        break;
      }

      case 'FOREIGN KEY': {
        allowed.push('references', 'match', 'onDelete', 'onUpdate');
        if (
          !('references' in definition) ||
          definition.references === undefined
        ) {
          throw new TypeError('FOREIGN KEY requires references');
        }
        if (column === undefined) {
          allowed.push('columns');
          columns = identifiers(definition.columns, 'FOREIGN KEY columns');
        }
        const target = referenceTarget(definition.references, columns.length);
        const { match, onDelete, onUpdate } = definition;
        if (match !== undefined && match !== 'FULL' && match !== 'SIMPLE') {
          throw new TypeError('MATCH must be FULL or SIMPLE');
        }
        if (
          (onDelete !== undefined && !isAction(onDelete)) ||
          (onUpdate !== undefined && !isAction(onUpdate))
        ) {
          throw new TypeError('Unsupported FOREIGN KEY referential action');
        }
        const reference: ReferencesOptions = {
          references: target,
          match,
          onDelete,
          onUpdate,
        };
        const prefix =
          column === undefined
            ? `FOREIGN KEY (${columns.map(literal).join(', ')}) `
            : '';
        body = prefix + parseReferences(reference, literal);
        break;
      }
    }

    validateFields(definition, allowed, type);
    if (type === 'PRIMARY KEY') {
      reservePrimaryKey();
    }
    const timingSql = type === 'CHECK' ? '' : timing(definition);
    if (
      (type === 'PRIMARY KEY' || type === 'UNIQUE') &&
      context !== 'addConstraint'
    ) {
      // CREATE TABLE and ADD COLUMN merge equivalent index constraints, which
      // would lose an independent name or leave a COMMENT with no target.
      const include = definition.index?.include;
      const key = keySignature(
        columns,
        definition,
        include === undefined ? [] : toArray(include)
      );
      if (keys.has(key)) {
        throw new TypeError(
          'PostgreSQL merges equivalent PRIMARY KEY and UNIQUE constraints in one definition. Add the additional constraint with a separate addConstraint call.'
        );
      }
      keys.add(key);
    }
    const { comment } = definition;
    if (
      comment !== undefined &&
      comment !== null &&
      typeof comment !== 'string'
    ) {
      throw new TypeError('constraint comment must be a string or null');
    }

    if (ifNotExists && comment !== undefined) {
      throw new TypeError(
        'IF NOT EXISTS cannot guard separate constraint comments'
      );
    }
    const name = allocateName(
      definition.name ?? usingIndex,
      type,
      type === 'PRIMARY KEY' ? [] : columns
    );
    const nameSql = literal(name);
    return {
      type,
      name,
      usingIndex,
      sql: namesOnly ? '' : `CONSTRAINT ${nameSql} ${body}${timingSql}`,
      comment:
        namesOnly || comment === undefined
          ? undefined
          : makeComment(`CONSTRAINT ${nameSql} ON`, literal(table), comment),
    };
  }

  return { reserve, reserveKey, reservePrimaryKey, render };
}
