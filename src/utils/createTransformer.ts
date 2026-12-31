import type { Name, Value } from '../operations/generalTypes';
import { isNameObject } from '../operations/generalTypes';
import { escapeValue } from './escapeValue';

export type Literal = (v: Name) => string;

export function createTransformer(
  literal: Literal
): (statement: string, mapping?: { [key: string]: Name | Value }) => string {
  return (statement, mapping = {}) =>
    statement.replaceAll(/{([^{}]+)}/g, (placeholder, param: string) => {
      if (!Object.hasOwn(mapping, param)) {
        return placeholder;
      }

      const val = mapping[param];

      if (val === undefined) {
        return '';
      }

      return typeof val === 'string' || isNameObject(val)
        ? literal(val)
        : String(escapeValue(val));
    });
}
