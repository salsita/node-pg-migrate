import type { Name, Value } from '../operations/generalTypes';
import { isNameObject } from '../operations/generalTypes';
import { escapeValue } from './escapeValue';

export type Literal = (v: Name) => string;

/**
 * Replaces `{key}` placeholders in a statement with the escaped values of a mapping.
 *
 * All placeholders are replaced in a single pass, so a placeholder that appears
 * inside a substituted value is kept as plain text and never expanded.
 */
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
