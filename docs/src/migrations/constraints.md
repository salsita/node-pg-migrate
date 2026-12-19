# Constraint Operations

## Structured constraints

Each entry defines one constraint and can carry its own `name` and `comment`.
Pass a list to `createTable`, or pass one definition directly to
`pgm.addConstraint(table, definition)`. Its alias `createConstraint` accepts
the same arguments. The example assumes that the
`orders` table already exists with `tenant_id` and `customer_code` columns.

```ts
import type { MigrationBuilder, TableConstraint } from 'node-pg-migrate';

export function up(pgm: MigrationBuilder) {
  const key = {
    type: 'PRIMARY KEY',
    columns: ['tenant_id', 'code'],
    comment: 'Customer identifier within a tenant',
  } satisfies TableConstraint;

  pgm.createTable(
    'customers',
    { tenant_id: 'integer', code: 'text' },
    {
      constraints: [key],
    }
  );

  pgm.addConstraint('orders', {
    type: 'FOREIGN KEY',
    name: 'orders_customer_fk',
    columns: ['tenant_id', 'customer_code'],
    references: { name: 'customers', columns: ['tenant_id', 'code'] },
    match: 'FULL',
    onDelete: 'CASCADE',
    deferrable: true,
    deferred: true,
  });
}
```

| Type                    | Definition                                                                                                                                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRIMARY KEY`, `UNIQUE` | Supply a column name or an ordered list in `columns`. Inside a column definition the key uses that column.                                                                                                                                                                |
| `CHECK`                 | Supply the SQL condition in `expression`. A column CHECK also accepts a callback receiving the quoted column identifier.                                                                                                                                                  |
| `FOREIGN KEY`           | Supply local `columns` at table level and a `references` target. An explicit list in `references.columns` must have the same length and corresponding order. Optional `match` accepts `FULL` or `SIMPLE`; `onDelete` and `onUpdate` accept the usual referential actions. |
| `EXCLUDE`               | Supply the SQL following `EXCLUDE` in `expression`, for example `USING gist (during WITH &&)`. PostgreSQL applies an exclusion constraint at table level.                                                                                                                 |

Within a structured FK definition, a string target is a table identifier.
Use `{ schema, name, columns }` for qualified references, or an explicit
`pgm.func(...)` for a raw SQL reference. Legacy `references` fields continue
to accept their existing prequoted and raw string forms.

The shorthands `{ primaryKey: ['a', 'b'] }`, `{ unique: 'email' }`,
`{ check: 'amount > 0' }`, `{ exclude: 'USING gist (during WITH &&)' }` and
`{ columns: 'owner_id', references: 'users' }` have the same meaning as their
typed entries. A single entry cannot combine different constraint types.

PK, UNIQUE, FK and EXCLUDE accept `deferrable: true`, which defaults to
`INITIALLY IMMEDIATE`. Add `deferred: true` to check the constraint at commit
by default. PostgreSQL checks CHECK constraints immediately. For CHECK,
the builder accepts `deferrable: false` and `deferred: false`, separately or
together, without adding a timing clause. It rejects `true` for either option.

PostgreSQL can combine equivalent PRIMARY KEY and UNIQUE indexes in a single
table definition and retain only one constraint name. The builder rejects
structured keys with the same key columns, included columns and timing in
that declaration. To keep two equivalent constraints with distinct names,
add the second with a separate `addConstraint` call.

When a table has multiple exclusion constraints, `createTable` adds the
additional ones with separate `ALTER TABLE` statements so PostgreSQL retains
each name and comment. This combination requires an unconditional
`createTable`, since `ifNotExists` guards only the initial statement.

PRIMARY KEY and UNIQUE accept `index.storageParameters` and `index.tablespace`.
Only a table-level key can use `index.include`. For example,
`{ unique: 'email', index: { include: 'id' } }` in the table's `constraints`
array enforces uniqueness on email and includes id in the index. In `addConstraint`
you can instead specify `{ type: 'UNIQUE', usingIndex: 'email_idx' }` to attach
an eligible existing unique index. PostgreSQL transfers ownership of the index
to the constraint. Write an explicit down migration for this form, since
dropping the constraint also removes the index.

Structured definitions generate a name when you omit one. That name is used
in comments and automatic reversal. Long generated names keep a type label
and a hash within PostgreSQL's 63-byte limit. When generated names repeat
within one operation, the builder adds a numeric suffix. Reusing an explicit
name raises an error, including after decamelization. Give constraints explicit
names when separate operations would generate the same name.

The legacy three-argument form below remains available, including raw SQL.
A raw SQL constraint requires an explicit down migration.

Use structured constraint comments only without `ifNotExists`. If PostgreSQL
skips the table or column, it also skips creating its constraints.

See the PostgreSQL manuals for [constraint syntax](https://www.postgresql.org/docs/current/sql-createtable.html)
and [attaching an existing index](https://www.postgresql.org/docs/current/sql-altertable.html).

## Operation: `addConstraint`

#### `pgm.addConstraint( tablename, constraint_name, expression )`

> [!IMPORTANT]
> Add a named column constraint - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertable.html)
>
> Alias: `createConstraint`

### Arguments

| Name              | Type                      | Description                                                                                                  |
| ----------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `tablename`       | [Name](/migrations/#type) | Name of the table to alter                                                                                   |
| `constraint_name` | `string`                  | Name for the constraint                                                                                      |
| `expression`      | `string` or `object`      | Constraint expression (raw sql) or definition -- see [constraint definition section](#constraint-definition) |

#### Constraint Definition

| Option        | Type                                                     | Description                                                             |
| ------------- | -------------------------------------------------------- | ----------------------------------------------------------------------- |
| `check`       | `string` or `array`                                      | SQL for a check constraint(s)                                           |
| `unique`      | `Name` or `array of Names` or `array of arrays of Names` | Names of unique columns                                                 |
| `primaryKey`  | `Name` or `array of Names`                               | Names of primary columns                                                |
| `exclude`     | `string`                                                 | SQL for an exclude constraint                                           |
| `deferrable`  | `boolean`                                                | Flag for deferrable table constraint                                    |
| `deferred`    | `boolean`                                                | Flag for initially deferred deferrable table constraint                 |
| `comment`     | `string`                                                 | Comment on a singular, named constraint                                 |
| `foreignKeys` | `object` or `array of objects`                           | Foreign keys specification -- see [foreign keys section](#foreign-keys) |

The legacy `foreignKeys` option is deprecated. For new definitions, put each
foreign key in its own structured entry with `references`, `name` and `comment`.
Automatic rollback of the three-argument form uses each foreign key's
`referencesConstraintName` when provided. An empty positional name (`''`)
uses the names inferred when the constraints were added.

#### Foreign Keys

| Option                        | Type                           | Description                                                                        |
| ----------------------------- | ------------------------------ | ---------------------------------------------------------------------------------- |
| `columns`                     | `Name` or `array of Names`     | Names of columns                                                                   |
| `references`                  | [Reference](/migrations/#type) | Target table, optionally with explicit column names                                |
| `referencesConstraintName`    | `string`                       | Name of the created constraint (only necessary when creating multiple constraints) |
| `referencesConstraintComment` | `string`                       | Comment on the individual foreign key constraint                                   |
| `onDelete`                    | `string`                       | Action to perform on delete                                                        |
| `onUpdate`                    | `string`                       | Action to perform on update                                                        |
| `match`                       | `string`                       | `FULL` or `SIMPLE`                                                                 |

For example, reference a composite unique key in another schema:

```javascript
pgm.addConstraint('orders', 'orders_customer_key', {
  foreignKeys: {
    columns: ['customer_tenant', 'customer_code'],
    references: {
      schema: 'app',
      name: 'customers',
      columns: ['tenant', 'code'],
    },
  },
});
```

## Reverse Operation: `dropConstraint`

#### `pgm.dropConstraint( tablename, constraint_name, options )`

> [!IMPORTANT]
> Drop a named column constraint - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertable.html)

### Arguments

| Name              | Type                      | Description                       |
| ----------------- | ------------------------- | --------------------------------- |
| `tablename`       | [Name](/migrations/#type) | Name of the table to alter        |
| `constraint_name` | `string`                  | Name of the constraint            |
| `options`         | `object`                  | Check below for available options |

#### Options

| Option          | Type      | Description                                                                  |
| --------------- | --------- | ---------------------------------------------------------------------------- |
| `ifExists`      | `boolean` | Adds `IF EXISTS` to `DROP CONSTRAINT` so a missing constraint does not error |
| `ifTableExists` | `boolean` | Adds `IF EXISTS` to `ALTER TABLE` so a missing table does not error          |
| `cascade`       | `boolean` | Drops also dependent objects                                                 |

> [!NOTE]
> `ifExists` only guards the constraint name (`DROP CONSTRAINT IF EXISTS`). `ifTableExists` guards the table (`ALTER TABLE IF EXISTS`) and can hide typos, schema mistakes, or migration-order issues. It is mainly useful for retry-safe non-transactional migrations.

## Operation: `renameConstraint`

#### `pgm.renameConstraint( tablename, old_constraint_name, new_constraint_name )`

> [!IMPORTANT]
> Rename a constraint - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertable.html)
>
> Reverse Operation: same operation in opposite direction

### Arguments

| Name                  | Type                      | Description                |
| --------------------- | ------------------------- | -------------------------- |
| `tablename`           | [Name](/migrations/#type) | Name of the table to alter |
| `old_constraint_name` | `string`                  | Current constraint name    |
| `new_constraint_name` | `string`                  | New constraint name        |
