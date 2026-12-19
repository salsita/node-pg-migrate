import type { MigrationOptions } from '../../migrationOptions';
import { formatLines, formatSeparator } from '../../utils';
import type { IfNotExistsOption, Name, Reversible } from '../generalTypes';
import type { DropColumnsOptions } from './dropColumns';
import { dropColumns } from './dropColumns';
import { dropConstraint } from './dropConstraint';
import type {
  ColumnDefinitionInput,
  ColumnDefinitions,
  ColumnDefinitionsInput,
} from './shared';
import { parseColumns } from './shared';

export type AddColumnsOptions = IfNotExistsOption;

export type AddColumnsFn<
  TColumns extends ColumnDefinitionsInput = ColumnDefinitions,
> = (
  tableName: Name,
  newColumns: TColumns,
  addOptions?: AddColumnsOptions & DropColumnsOptions
) => string;

export type AddColumns<
  TColumns extends ColumnDefinitionsInput = ColumnDefinitions,
> = Reversible<AddColumnsFn<TColumns>>;

// Expressions without a dependency on the new column require an explicit drop.
// For legacy migrations the names of the columns alone are enough to reverse.
function mayNeedConstraintDrops(
  column: ColumnDefinitionInput | string
): boolean {
  return (
    typeof column === 'object' &&
    column !== null &&
    (column.constraints !== undefined ||
      column.exclude !== undefined ||
      (column.check !== null && typeof column.check === 'object'))
  );
}

export function addColumns(
  mOptions: MigrationOptions
): AddColumns<ColumnDefinitionsInput> {
  const _add: AddColumns<ColumnDefinitionsInput> = (
    tableName,
    columns,
    options = {}
  ) => {
    const { ifNotExists = false } = options;

    const {
      columns: columnLines,
      constraints,
      comments: columnComments,
    } = parseColumns(tableName, columns, mOptions, { ifNotExists });
    if (ifNotExists && constraints.length > 0) {
      throw new TypeError(
        'IF NOT EXISTS cannot guard table constraints promoted by addColumns'
      );
    }
    const ifNotExistsStr = ifNotExists ? 'IF NOT EXISTS ' : '';
    const columnsStr = formatLines(
      [...columnLines, ...constraints],
      `  ADD ${ifNotExistsStr}`,
      ',',
      mOptions.pretty
    );
    const tableNameStr = mOptions.literal(tableName);
    const alterTableQuery = `ALTER TABLE ${tableNameStr}${formatSeparator(mOptions.pretty)}${columnsStr};`;
    const columnCommentsStr =
      columnComments.length > 0 ? `\n${columnComments.join('\n')}` : '';

    return `${alterTableQuery}${columnCommentsStr}`;
  };

  _add.reverse = (tableName, columns, options) => {
    const drop = dropColumns(mOptions)(tableName, columns, options);
    if (
      !Object.values(columns).some(mayNeedConstraintDrops) &&
      !Object.values(mOptions.typeShorthands ?? {}).some(mayNeedConstraintDrops)
    ) {
      return drop;
    }
    const { dropConstraints } = parseColumns(tableName, columns, mOptions, {
      namesOnly: true,
    });
    return [
      ...dropConstraints.map((name) =>
        dropConstraint(mOptions)(tableName, name, options)
      ),
      drop,
    ].join('\n');
  };

  return _add;
}
