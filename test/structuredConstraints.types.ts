import type {
  AddColumnsFn,
  AddTableConstraint,
  ColumnCheck,
  ColumnConstraint,
  ColumnDefinition,
  ColumnDefinitions,
  ColumnDefinitionsInput,
  ConstraintOptions,
  CreateConstraintFn,
  CreateTableFn,
  Migration,
  MigrationBuilder,
  MigrationBuilderActions,
  MigrationMap,
  Reference,
  RunnerOptionMigrations,
  TableConstraint,
  TableOptions,
  TableOptionsInput,
} from '../src';

// Compile against the public API, including code that reads the legacy types.
export function checkConstraintTypes(
  pgm: MigrationBuilder,
  column: ColumnDefinition,
  columns: ColumnDefinitions,
  table: TableOptions,
  migration: Migration,
  actions: MigrationBuilderActions,
  options: RunnerOptionMigrations,
  constraint: ConstraintOptions | string
): MigrationMap<ColumnDefinitionsInput> {
  const legacyMap: MigrationMap = options.migrations;
  const metadata: Array<ColumnDefinitions | undefined> = [
    migration.typeShorthands,
    actions.shorthands,
  ];
  const [legacyShorthands] = metadata;
  if (legacyShorthands) {
    pgm.createTable('metadata', legacyShorthands);
  }
  const legacyOperation: CreateConstraintFn = (_table, name, definition) =>
    typeof definition === 'string' ? definition : (name ?? '');
  legacyOperation('existing', 'existing_rule', constraint);
  const addColumns: AddColumnsFn = (_table, definitions: ColumnDefinitions) =>
    Object.keys(definitions).join(', ');
  const createTable: CreateTableFn = (
    _table,
    definitions: ColumnDefinitions,
    tableOptions?: TableOptions
  ) => JSON.stringify([definitions, tableOptions]);
  addColumns('legacy', columns);
  createTable('legacy', columns, table);
  const unique: boolean | undefined = column.unique;
  const check: ColumnCheck | undefined = column.check;
  const reference: Reference | undefined = column.references;
  const previous: ConstraintOptions | undefined = table.constraints;
  pgm.createTable('existing', columns, { constraints: previous });
  pgm.addColumn('existing', {
    label: { type: 'text', unique, check, references: reference },
  });
  pgm.addConstraint('existing', 'existing_rule', constraint);

  const emailRules = [
    { unique: true, comment: 'One address per customer' },
    { type: 'CHECK', expression: (identifier) => `length(${identifier}) > 0` },
  ] satisfies ColumnConstraint[];
  const newColumns: ColumnDefinitionsInput = {
    email: { type: 'text', constraints: emailRules },
    id: { type: 'integer', primaryKey: { name: 'accounts_pk' } },
  };
  const modules: MigrationMap<ColumnDefinitionsInput> = {
    ...legacyMap,
    '1000000000000_create_accounts': {
      shorthands: newColumns,
      up: (builder) => {
        builder.createTable('accounts', { email: 'email' });
      },
    },
  };
  const composite = {
    type: 'FOREIGN KEY',
    columns: ['tenant', 'code'],
    references: { name: 'parent', columns: ['tenant', 'code'] },
    onDelete: 'CASCADE',
  } satisfies TableConstraint;
  const tableOptions = { constraints: [composite] } satisfies TableOptionsInput;
  pgm.createTable('accounts', newColumns, tableOptions);
  pgm.createConstraint('accounts', composite);
  const attach: AddTableConstraint = {
    type: 'UNIQUE',
    usingIndex: 'email_idx',
  };
  pgm.addConstraint('accounts', attach);

  const index = { storageParameters: { fillfactor: 80 }, tablespace: 'fast' };
  const covering = { ...index, include: 'id' };
  pgm.addConstraint('accounts', { unique: 'email', index: covering });
  pgm.addColumns('accounts', {
    code: { type: 'integer', unique: { index } },
    score: {
      type: 'integer',
      check: { expression: 'score > 0', deferrable: false, deferred: false },
    },
  });
  pgm.createTable('keys', {
    // @ts-expect-error A column-level PRIMARY KEY cannot include other columns.
    id: { type: 'integer', primaryKey: { index: covering } },
    code: {
      type: 'integer',
      // @ts-expect-error Column UNIQUE cannot use INCLUDE, even in a variable.
      constraints: [{ type: 'UNIQUE', index: covering }],
    },
  });
  pgm.addColumns('accounts', {
    // @ts-expect-error Use a table-level UNIQUE for an INCLUDE index.
    alias: { type: 'text', unique: { index: { include: 'id' } } },
  });
  const shorthands: ColumnDefinitionsInput = {
    key: {
      type: 'integer',
      // @ts-expect-error Shorthands also represent column constraints.
      constraints: [{ primaryKey: true, index: covering }],
    },
  };
  pgm.addColumns('keys', shorthands);

  pgm.addConstraint('accounts', { check: 'id > 0', deferred: false });
  // @ts-expect-error: CHECK constraints cannot be initially deferred.
  pgm.addConstraint('accounts', { check: 'id > 0', deferred: true });
  // @ts-expect-error: CHECK constraints cannot be deferrable.
  pgm.addConstraint('accounts', {
    type: 'CHECK',
    expression: 'id > 0',
    deferrable: true,
  });
  // @ts-expect-error: A table-level foreign key needs local columns.
  pgm.addConstraint('accounts', { type: 'FOREIGN KEY', references: 'parent' });
  // @ts-expect-error: CHECK callbacks require a column context.
  pgm.addConstraint('accounts', {
    type: 'CHECK',
    expression: (id: string) => id,
  });
  // @ts-expect-error: A structured entry describes exactly one constraint.
  pgm.addConstraint('accounts', { unique: ['id'], check: 'id > 0' });
  // @ts-expect-error: Source columns come from the attached index.
  pgm.addConstraint('accounts', {
    type: 'PRIMARY KEY',
    usingIndex: 'pk',
    columns: ['id'],
  });
  // @ts-expect-error: Only ALTER TABLE can attach an existing index.
  pgm.createTable('accounts', newColumns, { constraints: [attach] });
  return modules;
}
