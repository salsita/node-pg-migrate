import type { Name, Value } from '../operations/generalTypes';
import { isNameObject } from '../operations/generalTypes';
import { escapeValue } from './escapeValue';

export type Literal = (v: Name) => string;

export function createTransformer(
  literal: Literal
): (statement: string, mapping?: { [key: string]: Name | Value }) => string {
  return (statement, mapping = {}) => {
    const replacements = new Map(
      Object.keys(mapping).map((param) => {
        const val = mapping[param];

        const replacement =
          val === undefined
            ? ''
            : typeof val === 'string' || isNameObject(val)
              ? literal(val)
              : String(escapeValue(val));

        return [param, replacement];
      })
    );

    return statement.replaceAll(
      /{([^{}]+)}/g,
      (placeholder, param: string) => replacements.get(param) ?? placeholder
    );
  };
}
