# Column Operations

## Column Definitions

The `createTable` and `addColumns` methods both take a `columns` argument that specifies column names and options.
It is an object (key/value) where each key is the name of the column,
and the value is another object that defines the options for the column.

| Option                        | Type                           | Description                                                                                       |
| ----------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------- |
| `type`                        | `string`                       | Data type (use normal postgres types)                                                             |
| `array`                       | `boolean` or `number`          | Defines the column as a PostgreSQL array type. Use `true` for `ARRAY` or a number for `ARRAY[n]`. |
| `collation`                   | `string`                       | Collation of data type                                                                            |
| `constraints`                 | `ColumnConstraint[]`           | Independent constraints on this column                                                            |
| `unique`                      | `boolean`                      | Set to true to add a unique constraint on this column                                             |
| `primaryKey`                  | `boolean`                      | Set to true to make this column the primary key                                                   |
| `notNull`                     | `boolean`                      | Set to true to make this column not null                                                          |
| `default`                     | [Value](#default-values)       | Adds DEFAULT clause for column. See [Default values](#default-values)                             |
| `check`                       | `string` or `function`         | SQL for a check constraint, or a callback receiving the quoted column identifier                  |
| `references`                  | [Reference](/migrations/#type) | Target table, optionally with explicit column names                                               |
| `referencesConstraintName`    | `string`                       | Name of the created constraint                                                                    |
| `referencesConstraintComment` | `string`                       | Comment on the created constraint                                                                 |
| `onDelete`                    | `string`                       | Adds ON DELETE constraint for a reference column                                                  |
| `onUpdate`                    | `string`                       | Adds ON UPDATE constraint for a reference column                                                  |
| `match`                       | `string`                       | `FULL` or `SIMPLE`                                                                                |
| `deferrable`                  | `boolean`                      | Flag for deferrable column constraint                                                             |
| `deferred`                    | `boolean`                      | Flag for initially deferred deferrable column constraint                                          |
| `comment`                     | `string`                       | Adds comment on column                                                                            |
| `expressionGenerated`         | `string`                       | Expression to compute column value                                                                |
| `sequenceGenerated`           | `object`                       | Creates identity column see [sequence options section](sequences.md#sequence-options)             |
| `precedence`                  | `string`                       | `ALWAYS` or `BY DEFAULT`                                                                          |

To reference a unique column other than the primary key, specify its name:

```javascript
pgm.addColumns('orders', {
  customer_code: {
    type: 'text',
    references: { schema: 'app', name: 'customers', columns: 'code' },
  },
});
```

A column-level foreign key must target a single column. Specify an explicit
target with a string or a one-element array in `references.columns`. For
composite foreign keys, use the [constraint definition](constraints.md#foreign-keys).

### Independent column constraints

`createTable` and `addColumns` accept a `constraints` array on each column.
Column-level PK, UNIQUE and FK entries take their local column from the
definition. `notNull`, defaults, generated expressions and column comments
remain properties of the column.

```ts
pgm.addColumns('users', {
  email: {
    type: 'text',
    notNull: true,
    constraints: [
      { unique: true, name: 'users_email_key', comment: 'One login per email' },
      {
        check: (email) => `length(${email}) > 0`,
        name: 'users_email_nonempty',
      },
    ],
  },
});
```

A single constraint can also be written as an object on the column itself.
For example, `unique: { name: 'users_email_key' }` names the constraint created
by `unique: true`. Existing scalar options can be used alongside the array.
Each array entry carries its own deferrability and foreign-key options.
When using a nested shorthand, conflicting options on the column and on the
shorthand raise an error. The public TypeScript types `ColumnDefinitionInput`,
`ColumnDefinitionsInput` and `TableOptionsInput` accept the expanded syntax.
For an explicitly typed in-memory map with nested shorthand objects, use
`MigrationMap<ColumnDefinitionsInput>`. Existing annotations of `ColumnDefinition`
and `TableOptions` retain their original property types.

Inline PRIMARY KEY and UNIQUE constraints support `index.storageParameters`
and `index.tablespace`. To include other columns in the index, define a
[table constraint](constraints.md#structured-constraints) with `index.include`.

An EXCLUDE on a new column produces a table-level action. In `addColumns`,
use it without `ifNotExists` so the column and the constraint are created
together. Both `createTable` and `addColumns` reject structured constraint
comments with `ifNotExists`. The separate `COMMENT ON CONSTRAINT` statement
could otherwise refer to a missing constraint when creation is skipped.

For compatibility, multiple `primaryKey: true` flags in `addColumns` do not
create a composite primary key. After adding the columns, use
`pgm.addConstraint('items', { primaryKey: ['a', 'b'] })` to define the key.

### Default values

The `default` option of column definitions, [`alterColumn`](#operation-altercolumn),
[`createDomain`](domains.md#operation-createdomain) and
[`alterDomain`](domains.md#operation-alterdomain) accepts:

| Value                                      | Example                                         | Rendered SQL                             |
| ------------------------------------------ | ----------------------------------------------- | ---------------------------------------- |
| number                                     | `default: 0`                                    | `DEFAULT 0`                              |
| boolean                                    | `default: false`                                | `DEFAULT false`                          |
| string                                     | `default: 'draft'`                              | `DEFAULT $pga$draft$pga$`                |
| array                                      | `default: ['a', 'b']` (on `text[]`)             | `DEFAULT ARRAY[$pga$a$pga$,$pga$b$pga$]` |
| [plain JSON object](#json-defaults)        | `default: { attempts: 0 }` (on `jsonb`)         | `DEFAULT $pga${"attempts":0}$pga$`       |
| [`pgm.func()`](misc.md#operation-pgm-func) | `default: pgm.func('now()')` (on `timestamptz`) | `DEFAULT now()`                          |
| `null`                                     | `default: null`                                 | see below                                |

A string is always escaped as a string literal, so `default: 'now()'` stores the text `now()`.
Use `pgm.func()` for SQL expressions and function calls.

`null` and an omitted `default` behave differently depending on the operation:

- `createTable`, `addColumns` and `createDomain`: `default: null` adds `DEFAULT NULL`.
  Omitting `default` adds no DEFAULT clause.
- `alterColumn` and `alterDomain`: `default: null` removes the existing default with `DROP DEFAULT`.
  Omitting `default` leaves the existing default unchanged.

#### JSON defaults

Plain objects containing JSON values can be used as defaults for `json` and
`jsonb` columns in `createTable`, `addColumns` (or `addColumn`), and `alterColumn`:

```javascript
pgm.addColumns('uploads', {
  stats: {
    type: 'jsonb',
    notNull: true,
    default: { attempts: 0, uploads: 0 },
  },
});

pgm.alterColumn('uploads', 'stats', { default: { attempts: 1, uploads: 0 } });
```

Objects are serialized with `JSON.stringify` and escaped as SQL strings;
PostgreSQL converts them to the destination type. Nested objects and arrays are
JSON data. The same support applies to domain defaults, function argument
defaults, and view column defaults. The `DefaultValue` type accepts objects
declared with either a TypeScript interface or a type alias; the plain-object
check and JSON serialization happen at runtime. Nested `Date` values use their
`toJSON` method and become ISO strings, just as with `JSON.stringify`.

Top-level arrays still produce PostgreSQL arrays. For a JSON array default, use
`default: JSON.stringify([1, 2])`. Strings that already contain JSON, such as
`default: '{}'`, and SQL expressions made with `pgm.func(...)` continue to work.
Objects with `literal: true` retain their existing meaning as raw SQL literals;
to store such an object as JSON, pass `JSON.stringify(object)` instead.

Use JSON-compatible values: circular references and `BigInt` cause serialization
to throw before the operation is queued. A top-level class instance such as a
`Date`, `Map`, or `Set`, or a function, throws a `TypeError` instead of generating
invalid SQL. Explicit SQL literals remain supported.

### Reusable check constraints

Use a `check` callback when a [type shorthand](index.md#example) needs to refer
to the column it is applied to:

```javascript
export const shorthands = {
  price: { type: 'numeric', check: (column) => `${column} > 0` },
};

export const up = (pgm) => {
  pgm.createTable('products', { retail_price: 'price' });
  pgm.addColumns('products', { wholesale_price: 'price' });
};
```

This generates `CHECK ("retail_price" > 0)` and `CHECK ("wholesale_price" > 0)`.
The callback receives the column identifier already quoted and, when enabled,
decamelized. Interpolate it directly without adding quotes. Return a synchronous
SQL expression without the `CHECK` wrapper; the returned SQL is used as written.
Empty or whitespace-only strings and non-string results (including promises)
throw a `TypeError` before SQL is queued.
Callbacks also work in ordinary column definitions. A column's explicit `check`
overrides the shorthand's check. Existing string checks remain literal SQL.

## Data types & Convenience Shorthand

Data type strings will be passed through directly to postgres, so write types as you would if you were writing the
queries by hand.

**PostgreSQL array columns can be defined with the `array` option:**

```ts
pgm.addColumns('myTable', {
  tags: { type: PgType.TEXT, array: true },
  payByQuarter: { type: PgType.INTEGER, array: 4 },
});
```

String-based PostgreSQL array type declarations continue to work as before:

```ts
pgm.addColumns('myTable', { tags: { type: 'text[]' } });
```

**There are some aliases on types to make things more foolproof:** _(int, string, float, double, datetime, bool)_

**There is a shorthand to pass only the type instead of an option object:**

```ts
pgm.addColumns('myTable', { age: 'integer' });
```

Equivalent to:

```ts
pgm.addColumns('myTable', { age: { type: 'integer' } });
```

**There is a shorthand for normal auto-increment IDs:**

```ts
pgm.addColumns('myTable', { id: 'id' });
```

Equivalent to:

```ts
pgm.addColumns('myTable', { id: { type: 'serial', primaryKey: true } });
```

## Methods

### Operation: `addColumns`

#### `pgm.addColumns( tablename, new_columns, options )`

> [!IMPORTANT]
> Add columns to an existing table - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertable.html)
>
> Alias: `addColumn`

#### Arguments

| Name          | Type                      | Description                                                                     |
| ------------- | ------------------------- | ------------------------------------------------------------------------------- |
| `tablename`   | [Name](/migrations/#type) | Name of the table to alter                                                      |
| `new_columns` | `object`                  | Column names / options -- see [column definitions section](#column-definitions) |
| `options`     | `object`                  | Check below for available options                                               |

##### Options

| Option        | Type      | Description                           |
| ------------- | --------- | ------------------------------------- |
| `ifNotExists` | `boolean` | Adds column only if it does not exist |

### Reverse Operation: `dropColumns`

#### `pgm.dropColumns( tablename, columns, options )`

> [!IMPORTANT]
> Drop columns from a table - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertable.html)
>
> Alias: `dropColumn`

#### Arguments

| Name        | Type                           | Description                              |
| ----------- | ------------------------------ | ---------------------------------------- |
| `tablename` | [Name](/migrations/#type)      | Name of the table to alter               |
| `columns`   | `array of strings` or `object` | Columns to drop (if objected, uses keys) |
| `options`   | `object`                       | Check below for available options        |

##### Options

| Option     | Type      | Description                    |
| ---------- | --------- | ------------------------------ |
| `ifExists` | `boolean` | Drops column only if it exists |
| `cascade`  | `boolean` | Drop also dependent objects    |

### Operation: `renameColumn`

#### `pgm.renameColumn( tablename, old_column_name, new_column_name )`

> [!IMPORTANT]
> Rename a column - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertable.html)
>
> **Reverse Operation**: same operation in opposite direction

#### Arguments

| Name              | Type                      | Description         |
| ----------------- | ------------------------- | ------------------- |
| `tablename`       | [Name](/migrations/#type) | Name of the table   |
| `old_column_name` | `string`                  | Current column name |
| `new_column_name` | `string`                  | New column name     |

### Operation: `alterColumn`

#### `pgm.alterColumn( tablename, column_name, column_options )`

> [!IMPORTANT]
> Alter a column (default value, type, allow
> null) - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertable.html)

#### Arguments

| Name             | Type                      | Description                 |
| ---------------- | ------------------------- | --------------------------- |
| `tablename`      | [Name](/migrations/#type) | Name of the table           |
| `column_name`    | `string`                  | Column to alter             |
| `column_options` | `object`                  | Optional new column options |

##### Column Options

| Option              | Type                      | Description                                                                                    |
| ------------------- | ------------------------- | ---------------------------------------------------------------------------------------------- |
| `default`           | [Value](#default-values)  | Sets the default. `null` drops it, omitting it keeps it. See [Default values](#default-values) |
| `type`              | `string`                  | New datatype                                                                                   |
| `notNull`           | `boolean`                 | Sets NOT NULL if true; drops it if false                                                       |
| `allowNull`         | `boolean`                 | Drops NOT NULL if true; false is ignored and warns unless `notNull: true`                      |
| `using`             | `string`                  | Adds USING clause to change values in column                                                   |
| `collation`         | `string`                  | Adds COLLATE clause to change values in column                                                 |
| `comment`           | `string`                  | Adds comment on column                                                                         |
| `sequenceGenerated` | `object or null or false` | Sets or drops identity column                                                                  |

Use `notNull: true` to disallow null values, and `notNull: false` or
`allowNull: true` to allow them. Omitting both options leaves nullability unchanged.
`allowNull: false` does not set `NOT NULL` and emits a warning unless
`notNull: true` is also supplied. If both options are `true` or both are `false`,
a warning explains that `notNull` takes precedence: `true` sets `NOT NULL`, and
`false` drops it.

##### `sequenceGenerated` Options

See [sequence options section](sequences.md#sequence-options),
You can also set `precedence` to `ALWAYS` or `BY DEFAULT`.
