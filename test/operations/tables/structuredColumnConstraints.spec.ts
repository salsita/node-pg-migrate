import { describe, expect, it, vi } from 'vitest';
import { addColumns, createTable } from '../../../src/operations/tables';
import {
  options1,
  options1Pretty,
  options2,
} from '../../presetMigrationOptions';

describe('column constraint shorthands', () => {
  it('preserves legacy clauses, NULL options and reference objects with additional metadata', () => {
    const references = {
      name: 'Target',
      type: 'model metadata',
      columns: ['id'],
    };
    const columns = {
      id: { type: 'integer', unique: null, check: null, primaryKey: null },
      ref: { type: 'integer', references },
    };
    expect(
      Reflect.apply(createTable(options1Pretty), undefined, ['items', columns])
    ).toBe(
      'CREATE TABLE "items" (\n  "id" integer,\n  "ref" integer REFERENCES "Target" ("id")\n);'
    );
    expect(
      Reflect.apply(addColumns(options1), undefined, ['items', columns])
    ).toBe(
      'ALTER TABLE "items" ADD "id" integer, ADD "ref" integer REFERENCES "Target" ("id");'
    );
  });

  it('inherits timing and referential options on nested shorthand objects', () => {
    const reference = Object.freeze({
      references: 'parents',
      onDelete: undefined,
      deferred: undefined,
    });
    const sql = addColumns(options2)('items', {
      parentId: {
        type: 'integer',
        references: reference,
        referencesConstraintName: 'parentKey',
        referencesConstraintComment: 'parent link',
        deferrable: true,
        deferred: true,
        match: 'SIMPLE',
        onDelete: 'CASCADE',
      },
    });
    expect(sql).toBe(
      'ALTER TABLE "items" ADD "parent_id" integer CONSTRAINT "parent_key" REFERENCES "parents" MATCH SIMPLE ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;\n' +
        'COMMENT ON CONSTRAINT "parent_key" ON "items" IS $pga$parent link$pga$;'
    );
    expect(reference).toEqual({
      references: 'parents',
      onDelete: undefined,
      deferred: undefined,
    });
  });

  it.each([
    [{ unique: { type: 'PRIMARY KEY' } }, /conflicts with type/],
    [
      {
        references: { references: 'parent', onDelete: 'CASCADE' },
        onDelete: 'RESTRICT',
      },
      /Conflicting FOREIGN KEY option "onDelete"/,
    ],
    [
      { primaryKey: { deferrable: false }, deferrable: true },
      /Conflicting PRIMARY KEY option "deferrable"/,
    ],
    [
      { check: { expression: 'a > 0' }, deferred: true },
      /Set deferrable and deferred/,
    ],
    [
      { constraints: [{ references: 'parent' }], onDelete: 'CASCADE' },
      /Set foreign key options/,
    ],
    [{ constraints: { unique: true } }, /must be an array/],
    [{ unique: [] }, /options object/],
  ] as const)(
    'rejects inconsistent column definitions %#',
    (options, error) => {
      expect(() =>
        Reflect.apply(addColumns(options1), undefined, [
          't',
          { a: { type: 'integer', ...options } },
        ])
      ).toThrow(error);
    }
  );

  it('uses the local column for nested checks and shorthand keys', () => {
    const check = vi.fn((column: string) => `${column} <> 0`);
    const columns = {
      id: { type: 'integer', primaryKey: { name: 'explicit_pk' } },
      code: {
        type: 'integer',
        unique: { name: 'code_key' },
        check: { expression: check },
      },
    };
    const operation = addColumns(options1);
    expect(operation('items', columns)).toBe(
      'ALTER TABLE "items" ADD "id" integer CONSTRAINT "explicit_pk" PRIMARY KEY, ADD "code" integer CONSTRAINT "code_key" UNIQUE CONSTRAINT "items_chck_code" CHECK ("code" <> 0);'
    );
    expect(operation.reverse('items', columns)).toBe(
      'ALTER TABLE "items" DROP CONSTRAINT "items_chck_code";\nALTER TABLE "items" DROP "id", DROP "code";'
    );
    expect(check).toHaveBeenCalledExactlyOnceWith('"code"');
  });

  it('retains the legacy addColumns SQL and emits an inferred composite key alongside new constraints', () => {
    const columns = { a: 'id', b: { type: 'integer', primaryKey: true } };
    const operation = addColumns(options1);
    expect(operation('items', columns)).toBe(
      'ALTER TABLE "items" ADD "a" serial, ADD "b" integer;'
    );
    const mixed = {
      ...columns,
      note: { type: 'text', unique: { name: 'note_key' } },
    };
    expect(operation('items', mixed)).toContain(
      'ADD CONSTRAINT "items_pkey" PRIMARY KEY ("a", "b")'
    );
    expect(() => operation('items', mixed, { ifNotExists: true })).toThrow(
      /IF NOT EXISTS/
    );
  });

  it('reserves named legacy foreign keys before assigning structured names', () => {
    const create = createTable(options2);
    const columns = {
      firstColumn: { type: 'integer', unique: { name: 'actualKey' } },
      lastColumn: {
        type: 'integer',
        references: 'parents',
        referencesConstraintName: 'actual_key',
      },
    };
    expect(() => create('items', columns)).toThrow(
      /duplicate constraint name/i
    );
  });
  it.each([createTable, addColumns])(
    'rejects a structured UNIQUE that PostgreSQL would merge into a legacy inline key',
    (operation) => {
      expect(() =>
        operation(options2)('items', {
          code: {
            type: 'integer',
            unique: true,
            constraints: [{ unique: true, name: 'aliasKey' }],
          },
        })
      ).toThrow(/key|unique/i);
    }
  );

  it('allows differently timed keys on the same column', () => {
    const sql = createTable(options1)('items', {
      code: {
        type: 'integer',
        unique: true,
        deferrable: true,
        constraints: [{ unique: true, name: 'immediate_key' }],
      },
    });
    expect(sql).toContain(
      'UNIQUE DEFERRABLE INITIALLY IMMEDIATE CONSTRAINT "immediate_key" UNIQUE'
    );
  });

  it('detects a redundant structured key declared alongside a legacy table key', () => {
    expect(() =>
      createTable(options2)(
        'items',
        {
          code: {
            type: 'integer',
            constraints: [{ unique: true, name: 'second_key' }],
          },
        },
        { constraints: { unique: 'code' } }
      )
    ).toThrow(/key|unique/i);
  });
  it.each([options1, options1Pretty])(
    'creates all exclusions before applying their comments (pretty=$pretty)',
    (options) => {
      const expression = 'USING gist (span WITH &&)';
      const table = { schema: 'types', name: 'periods' };
      const sql = createTable(options)(
        table,
        {
          span: {
            type: 'int4range',
            exclude: { expression, name: 'first', comment: 'one' },
          },
        },
        {
          constraints: [
            { exclude: expression, name: 'second', comment: 'two' },
            { type: 'EXCLUDE', expression, name: 'third' },
          ],
        }
      );
      const separator = options.pretty ? '\n  ' : ' ';
      expect(sql).toContain(`CONSTRAINT "first" EXCLUDE ${expression}`);
      expect(sql.split(';\n')[0]).not.toContain('"second"');
      expect(sql.split(';\n').slice(1)).toEqual([
        `ALTER TABLE "types"."periods"${separator}ADD CONSTRAINT "second" EXCLUDE ${expression}`,
        `ALTER TABLE "types"."periods"${separator}ADD CONSTRAINT "third" EXCLUDE ${expression}`,
        'COMMENT ON CONSTRAINT "first" ON "types"."periods" IS $pga$one$pga$',
        'COMMENT ON CONSTRAINT "second" ON "types"."periods" IS $pga$two$pga$;',
      ]);
    }
  );

  it('preserves a legacy table exclusion and guards additional column exclusions', () => {
    const expression = 'USING gist (span WITH &&)';
    const columns = {
      span: {
        type: 'int4range',
        constraints: [{ exclude: expression, name: 'other' }],
      },
    };
    const create = createTable(options1);
    const legacy = { constraints: { exclude: expression } };
    expect(create('periods', columns, legacy)).toBe(
      `CREATE TABLE "periods" ("span" int4range, CONSTRAINT "periods_excl" EXCLUDE ${expression});\nALTER TABLE "periods" ADD CONSTRAINT "other" EXCLUDE ${expression};`
    );
    expect(() =>
      create('periods', columns, { ...legacy, ifNotExists: true })
    ).toThrow(/IF NOT EXISTS/);
    expect(create('periods', columns, { ifNotExists: true })).toContain(
      'CREATE TABLE IF NOT EXISTS'
    );
  });
});
