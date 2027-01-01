import { describe, expect, it } from 'vitest';
import { createConstraintRenderer } from '../../../src/operations/tables/structuredConstraints';
import { PgLiteral } from '../../../src/utils';
import { options1, options2 } from '../../presetMigrationOptions';

describe('structured constraint rendering', () => {
  it('quotes reference identifiers and preserves explicit raw SQL', () => {
    const renderer = createConstraintRenderer('child', options1);
    const key = { columns: 'id', references: '"quoted name")' };
    expect(renderer.render(key, 'table').sql).toContain(
      'REFERENCES """quoted name"")"'
    );
    expect(
      renderer.render(
        { ...key, references: new PgLiteral('"parent" ("id")') },
        'table'
      ).sql
    ).toContain('REFERENCES "parent" ("id")');
    expect(
      renderer.render({ ...key, references: { name: 'parent' } }, 'table').sql
    ).toContain('REFERENCES "parent"');
  });

  it('uses per-constraint timing and separately escaped index attributes', () => {
    const { render } = createConstraintRenderer('orders', options2);
    const index = {
      include: ['select', 'note"表'],
      storageParameters: {
        fillfactor: 80,
        deduplicate_items: true,
        'sp"ec': 'active',
      },
      tablespace: 'Hot Storage',
    };
    const result = render(
      {
        type: 'UNIQUE',
        unique: 'orderId',
        index,
        deferrable: true,
        comment: '',
      },
      'table'
    );
    expect(result.sql).toBe(
      'CONSTRAINT "orders_uniq_order_id" UNIQUE ("order_id") INCLUDE ("select", "note""表") WITH ("fillfactor" = 80, "deduplicate_items" = true, "sp""ec" = $pga$active$pga$) USING INDEX TABLESPACE "hot storage" DEFERRABLE INITIALLY IMMEDIATE'
    );
    expect(result.comment).toBe(
      'COMMENT ON CONSTRAINT "orders_uniq_order_id" ON "orders" IS $pga$$pga$;'
    );
    expect(
      render(
        { primaryKey: true, index: { storageParameters: {} }, comment: null },
        { column: 'id' }
      ).comment
    ).toBe('COMMENT ON CONSTRAINT "orders_pkey" ON "orders" IS NULL;');
  });

  it('avoids collisions after decamelization and PostgreSQL identifier truncation', () => {
    const table = '表'.repeat(21);
    const { reserve, render } = createConstraintRenderer(table, options2);
    const first = render({ check: 'true' }, 'table').name;
    const second = render({ check: 'false' }, 'table').name;
    expect(first).toMatch(/_chck_[a-f0-9]{8}$/);
    expect(second).toMatch(/_chck_[a-f0-9]{8}_2$/);
    for (const name of [first, second]) {
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
      expect(name).not.toBe(table);
      expect(name).not.toContain('�');
    }
    expect(second).not.toBe(first);
    expect(
      createConstraintRenderer(table, options2).render(
        { check: 'true' },
        'table'
      ).name
    ).toBe(first);
    reserve('OurCheck');
    expect(() => render({ check: 'true', name: 'our_check' }, 'table')).toThrow(
      /duplicate constraint name/i
    );
    reserve(`${table}a`);
    expect(() => render({ check: 'true', name: `${table}b` }, 'table')).toThrow(
      /duplicate constraint name/i
    );
  });

  it.each([
    { deferrable: false },
    { deferred: false },
    { deferrable: false, deferred: false },
  ] as const)('omits timing clauses on CHECK with %o', (options) => {
    const { render } = createConstraintRenderer('t', options1);
    expect(render({ check: 'true', ...options }, 'table').sql).toBe(
      'CONSTRAINT "t_chck" CHECK (true)'
    );
  });

  it('reserves existing primary keys and their effective names', () => {
    const { reserve, reservePrimaryKey, render } = createConstraintRenderer(
      't',
      options1
    );
    reserve('t_chck');
    reservePrimaryKey();
    expect(render({ check: 'true' }, 'table').name).toBe('t_chck_2');
    expect(() => render({ primaryKey: 'id' }, 'table')).toThrow(
      /only one primary key/i
    );
  });

  it('refuses index constraints which PostgreSQL would merge in one declaration', () => {
    const { render, reserveKey } = createConstraintRenderer('orders', options2);
    reserveKey(['OrderId']);
    expect(() => render({ unique: true }, { column: 'order_id' })).toThrow(
      /separate addConstraint/
    );
    expect(
      render({ unique: 'order_id', deferrable: true }, 'table').sql
    ).toContain('DEFERRABLE');
    expect(
      render({ unique: 'order_id', deferrable: true, deferred: true }, 'table')
        .sql
    ).toContain('DEFERRED');
    expect(
      render({ unique: 'order_id', index: { include: 'account' } }, 'table').sql
    ).toContain('INCLUDE ("account")');
    expect(() =>
      render(
        {
          unique: 'order_id',
          index: { storageParameters: { fillfactor: 80 } },
        },
        'table'
      )
    ).toThrow(/separate addConstraint/);
    expect(render({ unique: ['account', 'order_id'] }, 'table').sql).toContain(
      'UNIQUE ("account", "order_id")'
    );
    expect(render({ unique: ['order_id', 'account'] }, 'table').sql).toContain(
      'UNIQUE ("order_id", "account")'
    );
  });

  it('preserves an adopted index name, even when PostgreSQL truncates it', () => {
    const usingIndex = `unique_${'表'.repeat(21)}`;
    const { render } = createConstraintRenderer('orders', options1);
    expect(render({ type: 'UNIQUE', usingIndex }, 'addConstraint').name).toBe(
      usingIndex
    );
  });

  const invalidTableDefinitions: Array<[unknown, RegExp]> = [
    [null, /structured constraint object/i],
    [{}, /exactly one/i],
    [{ type: 'INDEX' }, /unknown constraint type/i],
    [{ check: 'x', unique: 'x' }, /exactly one/i],
    [{ type: 'UNIQUE', check: 'x' }, /exactly one/i],
    [{ unique: 'id', columns: 'other' }, /once/i],
    [{ check: 'x', expression: 'y' }, /once/i],
    [{ check: 'x', deferrable: true }, /does not support.*deferrable/i],
    [{ check: 'x', deferrable: 'false' }, /does not support.*deferrable/i],
    [{ check: 'x', deferred: 'false' }, /does not support.*deferred/i],
    [
      { check: 'x', deferrable: false, deferred: true },
      /does not support.*deferred/i,
    ],
    [{ exclude: ' ' }, /expression.*non-empty/i],
    [{ unique: [] }, /at least one column/i],
    [{ unique: 'x\0y' }, /identifier/i],
    [{ unique: 'x', deferrable: 'yes' }, /boolean/i],
    [{ unique: 'x', deferred: true }, /requires deferrable/i],
    [{ unique: 'x', comment: 42 }, /comment/i],
    [{ unique: 'x', name: '' }, /identifier/i],
    [{ unique: 'x', index: 'idx' }, /index options object/i],
    [
      { unique: 'x', index: { concurrently: true } },
      /does not support.*concurrently/i,
    ],
    [{ unique: 'x', index: { storageParameters: [] } }, /must be an object/i],
    [
      { unique: 'x', index: { storageParameters: { fillfactor: {} } } },
      /storage parameter/i,
    ],
    [
      { unique: 'x', index: { storageParameters: { fillfactor: NaN } } },
      /finite number/i,
    ],
    [{ type: 'FOREIGN KEY', columns: 'id' }, /requires references/i],
    [{ references: {}, columns: 'x' }, /target table/i],
    [
      { references: { name: 't', columns: ['a', 'b'] }, columns: 'x' },
      /same number/i,
    ],
    [{ references: 't', columns: 'x', match: 'PARTIAL' }, /FULL or SIMPLE/i],
    [
      { references: 't', columns: 'x', onUpdate: 'unknown' },
      /referential action/i,
    ],
    [
      { references: 't', columns: 'x', onDelete: 'unknown' },
      /referential action/i,
    ],
    [{ type: 'UNIQUE', usingIndex: 'idx' }, /only supported by addConstraint/i],
  ];

  it.each(invalidTableDefinitions)(
    'rejects invalid JavaScript input %j',
    (definition, error) => {
      const { render } = createConstraintRenderer('t', options1);
      // @ts-expect-error: JavaScript callers can supply malformed options.
      expect(() => render(definition, 'table')).toThrow(error);
    }
  );

  it('rejects inapplicable column shorthands and conflicting index sources', () => {
    const { render } = createConstraintRenderer('t', options1);
    expect(() => render({ primaryKey: 'other' }, { column: 'id' })).toThrow(
      /must be true/i
    );
    expect(() =>
      render({ type: 'CHECK', expression: () => '' }, { column: 'id' })
    ).toThrow(/callback result/i);
    const conflicting = {
      type: 'UNIQUE',
      columns: 'x',
      usingIndex: 'i',
    } as const;
    expect(() =>
      // @ts-expect-error: The index supplies the key columns.
      render(conflicting, 'addConstraint')
    ).toThrow(/cannot be combined/i);
  });
});
