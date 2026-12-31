import { describe, expect, it } from 'vitest';
import { PgLiteral } from '../../src';
import { createSchemalize, createTransformer } from '../../src/utils';

describe('utils', () => {
  describe('createTransformer', () => {
    it('should handle string and Name', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: true,
          shouldQuote: true,
        })
      );

      const actual = t('CREATE INDEX {string} ON {name} (id);', {
        string: 'string',
        name: { schema: 'schema', name: 'name' },
      });

      expect(actual).toBe('CREATE INDEX "string" ON "schema"."name" (id);');
    });

    it('should not escape PgLiteral', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: true,
          shouldQuote: true,
        })
      );

      const actual = t('INSERT INTO s (id) VALUES {values};', {
        values: new PgLiteral(['s1', 's2'].map((e) => `('${e}')`).join(', ')),
      });

      expect(actual).toBe("INSERT INTO s (id) VALUES ('s1'), ('s2');");
    });

    it('should use number', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: true,
          shouldQuote: true,
        })
      );

      const actual = t('INSERT INTO s (id) VALUES ({values});', {
        values: 1,
      });

      expect(actual).toBe('INSERT INTO s (id) VALUES (1);');
    });

    it('should fallback to empty mapping', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: true,
          shouldQuote: true,
        })
      );

      const actual = t('INSERT INTO s (id) VALUES ({values});');

      expect(actual).toBe('INSERT INTO s (id) VALUES ({values});');
    });

    it('should fallback to empty string for undefined value', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: true,
          shouldQuote: true,
        })
      );

      const actual = t('INSERT INTO s (id) VALUES ({values});', {
        // @ts-expect-error: JS-only test
        values: undefined,
      });

      // TODO @Shinigami92 2024-04-03: Should this be an error?
      expect(actual).toBe('INSERT INTO s (id) VALUES ();');
    });

    it('should correctly handle $ character in values', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: true,
          shouldQuote: true,
        })
      );
      const actual = t(
        'ALTER DOMAIN "quote_unit_type" ADD CONSTRAINT "quote_unit_type_values" CHECK (VALUE = ANY({values}))',
        {
          values: ['cents/lb', '$/tonne'],
        }
      );
      expect(actual).toBe(
        'ALTER DOMAIN "quote_unit_type" ADD CONSTRAINT "quote_unit_type_values" CHECK (VALUE = ANY(ARRAY[$pga$cents/lb$pga$,$pga$$/tonne$pga$]))'
      );
    });

    it('should not expand placeholders inside string values', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: false,
          shouldQuote: true,
        })
      );

      const actual = t('CREATE SCHEMA {schema}; CREATE ROLE {role};', {
        schema: 'a{role}',
        role: 'b',
      });

      expect(actual).toBe('CREATE SCHEMA "a{role}"; CREATE ROLE "b";');
    });

    it('should not expand placeholders inside array values', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: false,
          shouldQuote: true,
        })
      );

      const actual = t('SELECT {values}, {name};', {
        values: ['{name}'],
        name: 'b',
      });

      expect(actual).toBe('SELECT ARRAY[$pga${name}$pga$], "b";');
    });

    it('should not depend on the order of the mapping keys', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: false,
          shouldQuote: true,
        })
      );

      const statement = 'CREATE SCHEMA {schema}; CREATE ROLE {role};';

      expect(t(statement, { schema: 'a{role}', role: 'b{schema}' })).toBe(
        t(statement, { role: 'b{schema}', schema: 'a{role}' })
      );
    });

    it('should replace every occurrence and keep unknown placeholders', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: false,
          shouldQuote: true,
        })
      );

      const actual = t('SELECT {name}, {name}, {unknown}, {toString};', {
        name: 'a',
      });

      expect(actual).toBe('SELECT "a", "a", {unknown}, {toString};');
    });

    it('should read each value once for repeated placeholders', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: false,
          shouldQuote: true,
        })
      );

      let n = 0;
      const actual = t(
        'INSERT INTO pairs (id, parent_id) VALUES ({id}, {id});',
        {
          get id() {
            return ++n;
          },
        }
      );

      expect(actual).toBe('INSERT INTO pairs (id, parent_id) VALUES (1, 1);');
      expect(n).toBe(1);
    });

    it('should not expand placeholders inside PgLiteral values', () => {
      const t = createTransformer(
        createSchemalize({
          shouldDecamelize: false,
          shouldQuote: true,
        })
      );

      const actual = t('SELECT {expr} FROM t;', {
        expr: new PgLiteral('COALESCE({col}, 0)'),
        col: 'amount',
      });

      expect(actual).toBe('SELECT COALESCE({col}, 0) FROM t;');
    });
  });
});
