import { isPgLiteral } from '../../utils';
import type { ColumnDefinition, ColumnDefinitionInput } from './shared';
import type {
  ColumnConstraint,
  ColumnConstraintShorthands,
} from './structuredConstraints';

function isNestedReference(
  value: ColumnDefinitionInput['references']
): value is NonNullable<ColumnConstraintShorthands['references']> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !isPgLiteral(value) &&
    'references' in value
  );
}

function nested<
  K extends string,
  T extends { type?: string },
  D extends object,
>(type: K, options: T, defaults: D): T & D & { type: K } {
  if (options === null || Array.isArray(options)) {
    throw new TypeError(`Expected an options object for ${type}`);
  }
  if (options.type !== undefined && options.type !== type) {
    throw new TypeError(
      `Constraint shorthand for ${type} conflicts with type "${options.type}"`
    );
  }
  const result = { ...defaults, ...options, type };
  for (const [key, value] of Object.entries(defaults)) {
    const local: unknown = Reflect.get(options, key);
    if (value !== undefined && local !== undefined && local !== value) {
      throw new TypeError(
        `Conflicting ${type} option "${key}" on the column and constraint`
      );
    }
    if (local === undefined && value !== undefined) {
      Reflect.set(result, key, value);
    }
  }
  return result;
}

/** Keep legacy column clauses intact and expand only the new shorthand forms. */
export function expandColumnConstraints(
  options: ColumnDefinitionInput
): ColumnDefinition {
  const {
    check,
    unique,
    primaryKey,
    exclude,
    references,
    constraints,
    ...rest
  } = options;
  if (constraints !== undefined && !Array.isArray(constraints)) {
    throw new TypeError('Column constraints must be an array');
  }

  const definitions: ColumnConstraint[] = [];
  const timing = { deferrable: rest.deferrable, deferred: rest.deferred };
  const nestedKey = primaryKey !== null && typeof primaryKey === 'object';
  const nestedUnique = unique !== null && typeof unique === 'object';
  const nestedCheck = check !== null && typeof check === 'object';
  const nestedReference = isNestedReference(references);
  if (nestedUnique) {
    definitions.push(nested('UNIQUE', unique, timing));
  }
  if (nestedKey) {
    definitions.push(nested('PRIMARY KEY', primaryKey, timing));
  }
  if (nestedCheck) {
    definitions.push(nested('CHECK', check, {}));
  }
  if (nestedReference) {
    definitions.push(
      nested('FOREIGN KEY', references, {
        ...timing,
        name: rest.referencesConstraintName,
        comment: rest.referencesConstraintComment,
        match: rest.match,
        onDelete: rest.onDelete,
        onUpdate: rest.onUpdate,
      })
    );
  }
  if (exclude !== undefined) {
    definitions.push(
      nested(
        'EXCLUDE',
        typeof exclude === 'string'
          ? { expression: exclude, type: 'EXCLUDE' }
          : exclude,
        timing
      )
    );
  }

  const legacyUnique = nestedUnique ? undefined : unique;
  const legacyPrimaryKey = nestedKey ? undefined : primaryKey;
  const legacyReferences = nestedReference ? undefined : references;
  if (constraints !== undefined || definitions.length > 0) {
    const hasLegacyTiming = Boolean(
      legacyUnique || legacyPrimaryKey || legacyReferences
    );
    if (!hasLegacyTiming) {
      if (
        !nestedUnique &&
        !nestedKey &&
        !nestedReference &&
        exclude === undefined &&
        (rest.deferrable !== undefined || rest.deferred !== undefined)
      ) {
        throw new TypeError(
          'Set deferrable and deferred on the structured constraint'
        );
      }
      delete rest.deferrable;
      delete rest.deferred;
    }
    if (
      !references &&
      [
        rest.match,
        rest.onDelete,
        rest.onUpdate,
        rest.referencesConstraintName,
        rest.referencesConstraintComment,
      ].some((value) => value !== undefined)
    ) {
      throw new TypeError(
        'Set foreign key options on the structured foreign key'
      );
    }
  }

  return {
    ...rest,
    unique: legacyUnique,
    primaryKey: legacyPrimaryKey,
    check: nestedCheck ? undefined : check,
    references: legacyReferences,
    constraints:
      definitions.length > 0
        ? [...definitions, ...(constraints ?? [])]
        : constraints,
  };
}
