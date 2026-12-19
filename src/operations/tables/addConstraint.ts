import type { MigrationOptions } from '../../migrationOptions';
import { formatLines, formatSeparator } from '../../utils';
import type { Name, Reversible } from '../generalTypes';
import type { DropConstraintOptions } from './dropConstraint';
import { dropConstraint } from './dropConstraint';
import type { ConstraintOptions } from './shared';
import { parseConstraints } from './shared';
import type { AddTableConstraint } from './structuredConstraints';
import { createConstraintRenderer } from './structuredConstraints';

/** Legacy three-argument operation. */
export type CreateConstraintFn = (
  tableName: Name,
  constraintName: string | null,
  constraintExpressionOrOptions:
    | (ConstraintOptions & DropConstraintOptions)
    | string
) => string;

export type CreateConstraint = Reversible<CreateConstraintFn>;

export type AddConstraintFn = (
  ...args:
    | Parameters<CreateConstraintFn>
    | [tableName: Name, definition: AddTableConstraint]
) => string;

export type AddConstraint = Reversible<AddConstraintFn>;

export function addConstraint(mOptions: MigrationOptions): AddConstraint {
  const { literal, pretty } = mOptions;
  const drop = dropConstraint(mOptions);

  function format(
    tableName: Name,
    constraints: string[],
    comments: string[]
  ): string {
    const actions = formatLines(constraints, '  ADD ', ',', pretty);
    return [
      `ALTER TABLE ${literal(tableName)}${formatSeparator(pretty)}${actions};`,
      ...comments,
    ].join('\n');
  }

  const _add: AddConstraint = (...args) => {
    if (args.length === 2) {
      const [tableName, definition] = args;
      const { sql, comment } = createConstraintRenderer(
        tableName,
        mOptions
      ).render(definition, 'addConstraint');
      return format(tableName, [sql], comment ? [comment] : []);
    }

    const [tableName, constraintName, expressionOrOptions] = args;
    if (typeof expressionOrOptions === 'string') {
      const prefix = constraintName
        ? `CONSTRAINT ${literal(constraintName)} `
        : '';
      return format(tableName, [prefix + expressionOrOptions], []);
    }

    const { constraints, comments } = parseConstraints(
      tableName,
      expressionOrOptions,
      constraintName,
      literal
    );
    if (constraints.length === 0) {
      throw new Error('No constraint options provided for addConstraint');
    }
    return format(tableName, constraints, comments);
  };

  _add.reverse = (...args) => {
    if (args.length === 2) {
      const [tableName, definition] = args;
      const { name, usingIndex } = createConstraintRenderer(
        tableName,
        mOptions
      ).render(definition, 'addConstraint');
      if (usingIndex !== undefined) {
        throw new Error(
          'Cannot automatically reverse USING INDEX: dropping the constraint would also drop the pre-existing index. Provide an explicit down migration.'
        );
      }
      return drop(tableName, name);
    }

    const [tableName, constraintName, expressionOrOptions] = args;
    if (constraintName === null) {
      throw new Error(
        'Impossible to automatically infer down migration for addConstraint without naming constraint'
      );
    }
    if (typeof expressionOrOptions === 'string') {
      throw new TypeError(
        'Impossible to automatically infer down migration for addConstraint with raw SQL expression'
      );
    }
    // A legacy foreign key can override the positional constraint name.
    if (!constraintName || 'foreignKeys' in expressionOrOptions) {
      const { names } = parseConstraints(
        tableName,
        expressionOrOptions,
        constraintName,
        literal
      );
      if (names.length > 0) {
        return [...new Set(names)]
          .toReversed()
          .map((name) => drop(tableName, name, expressionOrOptions))
          .join('\n');
      }
    }
    if (!constraintName) {
      throw new Error(
        'Impossible to automatically infer down migration for an unnamed constraint'
      );
    }
    return drop(tableName, constraintName, expressionOrOptions);
  };

  return _add;
}
