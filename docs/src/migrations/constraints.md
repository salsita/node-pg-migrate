# Constraint Operations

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

#### Automatic rollback only

Pass these in the same `expression` object as the regular options. They apply only when
`addConstraint` is reversed automatically.

| Option          | Type      | Description                                                     |
| --------------- | --------- | --------------------------------------------------------------- |
| `ifExists`      | `boolean` | do not fail if the constraint no longer exists; default `false` |
| `cascade`       | `boolean` | also drop dependent objects; default `false`                    |
| `ifTableExists` | `boolean` | do not fail if the table no longer exists; default `false`      |

Automatic reversal requires a `constraint_name` and does not work with a raw SQL
`expression`.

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
