import { applyType } from '../../utils';
import type { Type } from '../generalTypes';
import type { ColumnDefinitionsInput } from '../tables';

export interface SequenceOptions {
  type?: Type;

  increment?: number;

  minvalue?: number | null | false;

  maxvalue?: number | null | false;

  start?: number;

  cache?: number;

  cycle?: boolean;

  owner?: string | null | false;
}

export function parseSequenceOptions(
  typeShorthands: ColumnDefinitionsInput | undefined,
  options: SequenceOptions
): string[] {
  const { type, increment, minvalue, maxvalue, start, cache, cycle, owner } =
    options;

  const clauses: string[] = [];

  if (type) {
    clauses.push(`AS ${applyType(type, typeShorthands).type}`);
  }

  if (increment) {
    clauses.push(`INCREMENT BY ${increment}`);
  }

  if (minvalue === null || minvalue === false) {
    clauses.push('NO MINVALUE');
  } else if (minvalue !== undefined) {
    clauses.push(`MINVALUE ${minvalue}`);
  }

  if (maxvalue === null || maxvalue === false) {
    clauses.push('NO MAXVALUE');
  } else if (maxvalue !== undefined) {
    clauses.push(`MAXVALUE ${maxvalue}`);
  }

  if (start !== undefined) {
    clauses.push(`START WITH ${start}`);
  }

  if (cache) {
    clauses.push(`CACHE ${cache}`);
  }

  if (cycle) {
    clauses.push('CYCLE');
  } else if (cycle === false) {
    clauses.push('NO CYCLE');
  }

  if (owner) {
    clauses.push(`OWNED BY ${owner}`);
  } else if (owner === null || owner === false) {
    clauses.push('OWNED BY NONE');
  }

  return clauses;
}
