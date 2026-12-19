import type { MigrationOptions } from '../../migrationOptions';
import {
  formatBlock,
  formatLines,
  formatPartitionColumns,
  formatSeparator,
  makeComment,
} from '../../utils';
import type { Name, Reversible } from '../generalTypes';
import type { DropTableOptions } from './dropTable';
import { dropTable } from './dropTable';
import type {
  ColumnDefinitions,
  ColumnDefinitionsInput,
  TableOptions,
  TableOptionsInput,
} from './shared';
import { parseColumns, parseLike } from './shared';

export type CreateTableFn<
  TColumns extends ColumnDefinitionsInput = ColumnDefinitions,
  TOptions extends TableOptionsInput = TableOptions,
> = (
  tableName: Name,
  columns: TColumns,
  options?: TOptions & DropTableOptions
) => string;

export type CreateTable<
  TColumns extends ColumnDefinitionsInput = ColumnDefinitions,
  TOptions extends TableOptionsInput = TableOptions,
> = Reversible<CreateTableFn<TColumns, TOptions>>;

type CreateTableOperation = CreateTable<
  ColumnDefinitionsInput,
  TableOptionsInput
>;

export function createTable(mOptions: MigrationOptions): CreateTableOperation {
  const _create: CreateTableOperation = (tableName, columns, options = {}) => {
    const {
      temporary = false,
      ifNotExists = false,
      inherits,
      like,
      constraints: optionsConstraints = {},
      comment,
      partition,
      unlogged = false,
    } = options;

    const {
      columns: columnLines,
      constraints: constraintLines,
      constraintsAfterCreate,
      comments,
    } = parseColumns(tableName, columns, mOptions, {
      tableConstraints: optionsConstraints,
      ifNotExists,
    });
    const tableDefinition = [
      ...columnLines,
      ...constraintLines,
      ...(like ? [parseLike(like, mOptions.literal)] : []),
    ];

    if (tableDefinition.length === 0) {
      throw new Error('No columns provided for createTable');
    }

    if (ifNotExists && constraintsAfterCreate.length > 0) {
      throw new TypeError(
        'IF NOT EXISTS cannot guard separate ADD CONSTRAINT statements for multiple EXCLUDE constraints'
      );
    }

    if (temporary && unlogged) {
      throw new Error('TEMPORARY and UNLOGGED cannot be used together.');
    }

    const temporaryStr = temporary ? ' TEMPORARY' : '';
    const unloggedStr = unlogged ? ' UNLOGGED' : '';
    const ifNotExistsStr = ifNotExists ? ' IF NOT EXISTS' : '';
    const inheritsStr = inherits
      ? ` INHERITS (${mOptions.literal(inherits)})`
      : '';

    const partitionStr = partition
      ? ` PARTITION BY ${partition.strategy} (${formatPartitionColumns(partition, mOptions.literal)})`
      : '';

    const tableNameStr = mOptions.literal(tableName);

    const tableDefinitionStr = formatLines(
      tableDefinition,
      '  ',
      ',',
      mOptions.pretty
    );
    const createTableQuery = `CREATE${temporaryStr}${unloggedStr} TABLE${ifNotExistsStr} ${tableNameStr} (${formatBlock(tableDefinitionStr, mOptions.pretty)})${inheritsStr}${partitionStr};`;

    if (comment !== undefined) {
      comments.push(makeComment('TABLE', mOptions.literal(tableName), comment));
    }

    const additions = constraintsAfterCreate.map(
      (constraint) =>
        `ALTER TABLE ${tableNameStr}${formatSeparator(mOptions.pretty, '  ')}ADD ${constraint};`
    );
    return [createTableQuery, ...additions, ...comments].join('\n');
  };

  _create.reverse = (tableName, columns, options) =>
    dropTable(mOptions)(tableName, options);

  return _create;
}
