import { describe, expect, it, vi } from 'vitest';
import { PgLiteral } from '../../../src';
import {
  addColumns,
  addConstraint,
  createTable,
} from '../../../src/operations/tables';
import {
  options1,
  options1Pretty,
  options2,
} from '../../presetMigrationOptions';

describe('structured constraints', () => {
  it('treats undefined optional fields as omitted without changing the definition', () => {
    const byColumns = Object.freeze({
      type: 'UNIQUE',
      columns: 'id',
      usingIndex: undefined,
      check: undefined,
    } as const);
    const add = addConstraint(options1);
    expect(
      createTable(options1)(
        'items',
        { id: 'integer' },
        { constraints: [byColumns] }
      )
    ).toContain('CONSTRAINT "items_uniq_id" UNIQUE ("id")');
    expect(add('items', byColumns)).toContain('UNIQUE ("id")');
    expect(add.reverse('items', byColumns)).toContain(
      'DROP CONSTRAINT "items_uniq_id"'
    );
    expect(
      add('items', {
        type: 'UNIQUE',
        usingIndex: 'existing_idx',
        columns: undefined,
        index: undefined,
      })
    ).toContain('UNIQUE USING INDEX "existing_idx"');
    expect(byColumns).toHaveProperty('usingIndex', undefined);
  });

  it('creates and comments a primary key without a positional name', () => {
    expect(
      createTable(options1)(
        'users',
        { id: 'integer' },
        {
          constraints: [
            {
              type: 'PRIMARY KEY',
              columns: ['id'],
              comment: 'User identifier',
            },
          ],
        }
      )
    ).toBe(
      'CREATE TABLE "users" ("id" integer, CONSTRAINT "users_pkey" PRIMARY KEY ("id"));\nCOMMENT ON CONSTRAINT "users_pkey" ON "users" IS $pga$User identifier$pga$;'
    );
  });

  it('adds independent column constraints in declaration order', () => {
    const check = vi.fn((column: string) => `length(${column}) > 0`);
    const constraints = Object.freeze([
      { unique: true, name: 'email key' },
      { check, name: 'nonempty' },
    ] as const);
    const columns = Object.freeze({
      'email"表': { type: 'text', constraints },
    });
    const add = addColumns(options1);
    expect(add('users', columns)).toBe(
      'ALTER TABLE "users" ADD "email""表" text CONSTRAINT "email key" UNIQUE CONSTRAINT "nonempty" CHECK (length("email""表") > 0);'
    );
    expect(check).toHaveBeenCalledExactlyOnceWith('"email""表"');
    expect(add.reverse('users', columns)).toContain('DROP "email""表"');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('retains the SQL of the inferred composite key when adding a structured check', () => {
    const sql = createTable(options1)(
      'pairs',
      {
        a: { type: 'integer', primaryKey: true },
        b: { type: 'integer', primaryKey: true },
      },
      { constraints: [{ check: 'a <> b', name: 'different' }] }
    );
    expect(sql).toContain('CONSTRAINT "pairs_pkey" PRIMARY KEY ("a", "b")');
    expect(sql).toContain('CONSTRAINT "different" CHECK (a <> b)');
  });

  it('uses the effective quoted name in the definition, comment and down', () => {
    const add = addConstraint(options2);
    const table = { schema: 'appSchema', name: 'objectTable' };
    const constraint = {
      type: 'FOREIGN KEY',
      columns: ['tenantId', 'order'],
      references: {
        schema: 'appSchema',
        name: 'parentTable',
        columns: ['tenantId', 'select'],
      },
      match: 'FULL',
      onDelete: 'CASCADE',
      onUpdate: 'RESTRICT',
      name: 'Fé" k',
      comment: "comment '$pga$",
      deferrable: true,
      deferred: true,
    } as const;
    const sql = add(table, constraint);
    expect(sql).toContain(
      'CONSTRAINT "fé"" k" FOREIGN KEY ("tenant_id", "order") REFERENCES "app_schema"."parent_table" ("tenant_id", "select") MATCH FULL ON DELETE CASCADE ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED'
    );
    expect(sql).toContain(
      'COMMENT ON CONSTRAINT "fé"" k" ON "app_schema"."object_table"'
    );
    expect(add.reverse(table, constraint)).toBe(
      'ALTER TABLE "app_schema"."object_table" DROP CONSTRAINT "fé"" k";'
    );
  });

  it.each([options1, options1Pretty])(
    'uses deterministic generated names in both directions (pretty=$pretty)',
    (options) => {
      const add = addConstraint(options);
      const fk = {
        columns: ['left', 'right'],
        references: new PgLiteral('target (a, b)'),
      };
      expect(add('pairs', fk)).toContain(
        'ADD CONSTRAINT "pairs_fk_left_right" FOREIGN KEY ("left", "right") REFERENCES target (a, b)'
      );
      expect(add.reverse('pairs', fk)).toContain(
        'DROP CONSTRAINT "pairs_fk_left_right"'
      );
    }
  );

  it('attaches an existing unique index only in ALTER TABLE and requires an explicit down', () => {
    const add = addConstraint(options1);
    const constraint = {
      type: 'UNIQUE',
      usingIndex: 'existing key',
      name: 'users_key',
    } as const;
    expect(add('users', constraint)).toBe(
      'ALTER TABLE "users" ADD CONSTRAINT "users_key" UNIQUE USING INDEX "existing key";'
    );
    expect(() => add.reverse('users', constraint)).toThrow(/index/i);
  });

  it('quotes index options and preserves sources on structured index constraints', () => {
    const index = Object.freeze({
      include: ['order'],
      storageParameters: { fillfactor: 80 },
      tablespace: 'space "A',
    });
    expect(addConstraint(options1)('a_b', { unique: 'code', index })).toBe(
      'ALTER TABLE "a_b" ADD CONSTRAINT "a_b_uniq_code" UNIQUE ("code") INCLUDE ("order") WITH ("fillfactor" = 80) USING INDEX TABLESPACE "space ""A";'
    );
  });

  it('reverses the effective FK name from the legacy three-argument API', () => {
    const add = addConstraint(options1);
    const options = {
      foreignKeys: {
        columns: 'parent',
        references: '"parents"',
        referencesConstraintName: 'actual_fk',
      },
      ifExists: true,
    };
    expect(add('child', 'positional', options)).toContain(
      'ADD CONSTRAINT "actual_fk"'
    );
    expect(add.reverse('child', 'positional', options)).toBe(
      'ALTER TABLE "child" DROP CONSTRAINT IF EXISTS "actual_fk";'
    );
  });

  it('reverses inferred names when the legacy positional name is empty', () => {
    const add = addConstraint(options2);
    const options = {
      unique: 'externalId',
      foreignKeys: { columns: 'parentId', references: 'parents' },
    };
    expect(add('child', '', options)).toContain(
      'ADD CONSTRAINT "child_uniq_external_id" UNIQUE ("external_id"), ADD CONSTRAINT "child_fk_parent_id" FOREIGN KEY ("parent_id")'
    );
    expect(add.reverse('child', '', options)).toBe(
      'ALTER TABLE "child" DROP CONSTRAINT "child_fk_parent_id";\nALTER TABLE "child" DROP CONSTRAINT "child_uniq_external_id";'
    );
  });

  it('disambiguates names for two structured checks and applies both comments', () => {
    const sql = createTable(options2)(
      'orderItems',
      { n: 'int' },
      {
        constraints: [
          { check: 'n > 0', comment: 'min' },
          { check: 'n < 10', comment: 'max' },
        ],
      }
    );
    expect(sql).toContain(
      'CONSTRAINT "order_items_chck" CHECK (n > 0), CONSTRAINT "order_items_chck_2" CHECK (n < 10)'
    );
    expect(sql).toContain(
      'COMMENT ON CONSTRAINT "order_items_chck" ON "order_items" IS $pga$min$pga$;'
    );
    expect(sql).toContain(
      'COMMENT ON CONSTRAINT "order_items_chck_2" ON "order_items" IS $pga$max$pga$;'
    );
  });

  it('handles a nested FK and a legacy Name object in adjacent columns', () => {
    const sql = createTable(options1)('children', {
      parent: {
        type: 'integer',
        references: {
          name: 'custom_fk',
          comment: 'owner',
          references: { name: 'parents', columns: 'id' },
        },
      },
      other: { type: 'integer', references: { name: 'parents' } },
    });
    expect(sql).toContain(
      '"parent" integer CONSTRAINT "custom_fk" REFERENCES "parents" ("id"), "other" integer REFERENCES "parents"'
    );
    expect(sql).toContain(
      'COMMENT ON CONSTRAINT "custom_fk" ON "children" IS $pga$owner$pga$;'
    );
  });

  it('resolves nested shorthands after applying column overrides', () => {
    const check = vi.fn((column: string) => `${column} >= 0`);
    const options = {
      ...options2,
      typeShorthands: {
        quantity: { type: 'integer', constraints: Object.freeze([{ check }]) },
        requiredQuantity: { type: 'quantity', notNull: true },
      },
    };
    const sql = createTable(options)('items', {
      onHand: 'requiredQuantity',
      backOrder: { type: 'quantity', constraints: [] },
    });
    expect(sql).toContain(
      'NOT NULL CONSTRAINT "items_chck_on_hand" CHECK ("on_hand" >= 0)'
    );
    expect(sql).toContain('"back_order" integer)');
    expect(check).toHaveBeenCalledExactlyOnceWith('"on_hand"');
  });

  it('detects collisions involving explicit names after decamelization', () => {
    expect(() =>
      createTable(options2)(
        't',
        { a: 'int' },
        {
          constraints: [
            { check: 'a > 0', name: 'myLimit' },
            { check: 'a < 10', name: 'my_limit' },
          ],
        }
      )
    ).toThrow(/duplicate/i);
  });

  it('rejects independently declared primary keys', () => {
    expect(() =>
      createTable(options1)(
        't',
        { a: 'id' },
        { constraints: [{ primaryKey: ['a'] }] }
      )
    ).toThrow(/primary/i);
  });

  it('uses an explicit DROP for a promoted EXCLUDE independent of the new column', () => {
    const op = addColumns(options1);
    const columns = {
      new_value: {
        type: 'int',
        constraints: [
          { exclude: 'USING gist (existing_span WITH &&)', name: 'overlap' },
        ],
      },
    };
    expect(op('t', columns)).toContain(
      'ADD CONSTRAINT "overlap" EXCLUDE USING gist (existing_span WITH &&)'
    );
    const sql = op.reverse('t', columns);
    expect(sql).toContain('DROP CONSTRAINT "overlap"');
    expect(sql.indexOf('DROP CONSTRAINT')).toBeLessThan(
      sql.indexOf('DROP "new_value"')
    );
    expect(() => op('t', columns, { ifNotExists: true })).toThrow(
      /ifNotExists|IF NOT EXISTS/
    );
  });

  it.each([
    [{ check: 'true', unique: 'a' }, /one|ambiguous/i],
    [{ type: 'UNIQUE', primaryKey: 'a' }, /one|conflict/i],
    [{ type: 'CHECK', expression: 'true', deferrable: true }, /deferrable/i],
    [{ type: 'UNIQUE', columns: [], deferred: false }, /column/i],
    [{ type: 'UNIQUE', columns: 'a', deferred: true }, /deferrable/i],
    [
      {
        type: 'FOREIGN KEY',
        columns: 'a',
        references: { name: 'parent', columns: ['a', 'b'] },
      },
      /number|length|count/i,
    ],
    [{ columns: 'a', references: 'parent', match: 'PARTIAL' }, /match/i],
    [{ columns: 'a', references: 'parent', onUpdate: 'unknown' }, /action/i],
    [{ type: 'CHECK', check: 'true', expression: 'false' }, /once|expression/i],
    [
      { type: 'UNIQUE', columns: 'a', index: { concurrently: true } },
      /concurrently/i,
    ],
    [{ type: 'UNIQUE', columns: 'a', usingIndex: 'idx' }, /usingIndex/i],
    [{ type: 'EXCLUDE', expression: '  ' }, /expression/i],
  ] as const)(
    'rejects invalid JavaScript definitions %#',
    (definition, error) => {
      expect(() =>
        Reflect.apply(addConstraint(options1), undefined, ['t', definition])
      ).toThrow(error);
    }
  );
});
