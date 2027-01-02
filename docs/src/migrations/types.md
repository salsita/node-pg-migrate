# Type Operations

## Operation: `createType`

### `pgm.createType( type_name, values, type_options )`

> [!IMPORTANT]
> Create a new data type - [postgres docs](http://www.postgresql.org/docs/current/static/sql-createtype.html)
> Alias: `addType`

### Arguments

| Name           | Type                        | Description                                                              |
| -------------- | --------------------------- | ------------------------------------------------------------------------ |
| `type_name`    | [Name](/migrations/#type)   | name of the new type                                                     |
| `values`       | `array[string]` or `object` | possible values for an enum type or names and types for a composite type |
| `type_options` | `object`                    | Check below for available options                                        |

### Automatic rollback only

`CREATE TYPE` itself takes no options - these are forwarded to the reverse
operation (`dropType`) when the migration is rolled back.

| Option     | Type      | Description                                               |
| ---------- | --------- | --------------------------------------------------------- |
| `ifExists` | `boolean` | do not fail if the type no longer exists; default `false` |
| `cascade`  | `boolean` | also drop dependent objects; default `false`              |

## Reverse Operation: `dropType`

#### `pgm.dropType( type_name, drop_options )`

> [!IMPORTANT]
> Drop a custom data type - [postgres docs](http://www.postgresql.org/docs/current/static/sql-droptype.html)

### Arguments

| Name           | Type                      | Description                       |
| -------------- | ------------------------- | --------------------------------- |
| `type_name`    | [Name](/migrations/#type) | name of the type to drop          |
| `drop_options` | `object`                  | Check below for available options |

### Options

| Option     | Type      | Description                  |
| ---------- | --------- | ---------------------------- |
| `ifExists` | `boolean` | drops type only if it exists |
| `cascade`  | `boolean` | drops also dependent objects |

## Operation: `renameType`

#### `pgm.renameType( type_name, new_type_name )`

> [!IMPORTANT]
> Rename a data type - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertype.html)

### Arguments

| Name            | Type                      | Description                |
| --------------- | ------------------------- | -------------------------- |
| `type_name`     | [Name](/migrations/#type) | name of the type to rename |
| `new_type_name` | [Name](/migrations/#type) | name of the new type       |

Renaming preserves the source schema, including during automatic reversal. See
[Renaming and schemas](/migrations/#renaming-and-schemas) for destination-schema
validation and supported `PgLiteral` identifiers.

To move a type between schemas, use SQL explicitly, for example
`pgm.sql('ALTER TYPE "old_schema"."my_type" SET SCHEMA "new_schema"')`.
Provide the corresponding SQL in your down migration to reverse that move.

## Operation: `addTypeAttribute`

#### `pgm.addTypeAttribute( type_name, attribute_name, attribute_type, attribute_options )`

> [!IMPORTANT]
> Add attribute to an existing data
> type - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertype.html)

### Arguments

| Name                | Type                      | Description                       |
| ------------------- | ------------------------- | --------------------------------- |
| `type_name`         | [Name](/migrations/#type) | name of the type                  |
| `attribute_name`    | `string`                  | name of the attribute to add      |
| `attribute_type`    | `string`                  | type of the attribute to add      |
| `attribute_options` | `object`                  | Check below for available options |

### Automatic rollback only

`ADD ATTRIBUTE` itself takes no options - these are forwarded to the reverse
operation (`dropTypeAttribute`) when the migration is rolled back.

| Option     | Type      | Description                                                    |
| ---------- | --------- | -------------------------------------------------------------- |
| `ifExists` | `boolean` | do not fail if the attribute no longer exists; default `false` |

### Example: automatic rollback

For an existing composite type, pass `ifExists` as the fourth argument to make
automatic rollback tolerate an already removed attribute:

```js
export const up = (pgm) => {
  pgm.addTypeAttribute('compfoo', 'f3', 'integer', { ifExists: true });
};
```

With no explicit `down`, rollback generates
`ALTER TYPE "compfoo" DROP ATTRIBUTE IF EXISTS "f3";`.

## Reverse Operation: `dropTypeAttribute`

#### `pgm.dropTypeAttribute( type_name, attribute_name, options )`

> [!IMPORTANT]
> Drop attribute from a data type - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertype.html)

### Arguments

| Name             | Type                      | Description                       |
| ---------------- | ------------------------- | --------------------------------- |
| `type_name`      | [Name](/migrations/#type) | name of the type                  |
| `attribute_name` | `string`                  | name of the attribute to drop     |
| `options`        | `object`                  | Check below for available options |

### Options

| Option     | Type      | Description                       |
| ---------- | --------- | --------------------------------- |
| `ifExists` | `boolean` | drops attribute only if it exists |

### Example: conditional removal

```js
export const up = (pgm) => {
  pgm.dropTypeAttribute('compfoo', 'f3', { ifExists: true });
};
```

This generates `ALTER TYPE "compfoo" DROP ATTRIBUTE IF EXISTS "f3";`.
`ifExists` suppresses an error for a missing attribute; the type must still exist.

## Operation: `setTypeAttribute`

#### `pgm.setTypeAttribute( type_name, attribute_name, attribute_type )`

> [!IMPORTANT]
> Set data type of an existing data attribute
> type - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertype.html)

### Arguments

| Name             | Type                      | Description                  |
| ---------------- | ------------------------- | ---------------------------- |
| `type_name`      | [Name](/migrations/#type) | name of the type             |
| `attribute_name` | `string`                  | name of the attribute to set |
| `attribute_type` | `string`                  | new type of the attribute    |

## Operation: `addTypeValue`

#### `pgm.addTypeValue( type_name, value, options )`

> [!IMPORTANT]
> Add value to a list of enum data
> type - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertype.html)

### Arguments

| Name        | Type                      | Description                       |
| ----------- | ------------------------- | --------------------------------- |
| `type_name` | [Name](/migrations/#type) | name of the type                  |
| `value`     | `string`                  | value to add to list              |
| `options`   | `object`                  | Check below for available options |

### Options

| Option        | Type      | Description                                    |
| ------------- | --------- | ---------------------------------------------- |
| `ifNotExists` | `boolean` | default false                                  |
| `before`      | `string`  | value before which the new value should be add |
| `after`       | `string`  | value after which the new value should be add  |

## Operation: `renameTypeAttribute`

#### `pgm.renameTypeAttribute( type_name, attribute_name, new_attribute_name )`

> [!IMPORTANT]
> Rename an attribute of data type - [postgres docs](http://www.postgresql.org/docs/current/static/sql-altertype.html)

### Arguments

| Name                 | Type                      | Description                     |
| -------------------- | ------------------------- | ------------------------------- |
| `type_name`          | [Name](/migrations/#type) | name of the type                |
| `attribute_name`     | `string`                  | name of the attribute to rename |
| `new_attribute_name` | `string`                  | new name of the attribute       |

## Operation: `renameTypeValue`

#### `pgm.renameTypeValue( type_name, value, new_value )`

> [!IMPORTANT]
> Rename a value of enum data type - [postgres docs](https://www.postgresql.org/docs/current/static/sql-altertype.html)

### Arguments

| Name        | Type                      | Description      |
| ----------- | ------------------------- | ---------------- |
| `type_name` | [Name](/migrations/#type) | name of the type |
| `value`     | `string`                  | value to rename  |
| `new_value` | `string`                  | new value        |
