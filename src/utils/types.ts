import type { FunctionParamType } from '../operations/functions';
import type { Type } from '../operations/generalTypes';
import type {
  ColumnDefinitionInput,
  ColumnDefinitionsInput,
} from '../operations/tables';

const TYPE_ADAPTERS: Readonly<Record<string, string>> = Object.freeze({
  int: 'integer',
  string: 'text',
  float: 'real',
  double: 'double precision',
  datetime: 'timestamp',
  bool: 'boolean',
});

const DEFAULT_TYPE_SHORTHANDS: Readonly<ColumnDefinitionsInput> = Object.freeze(
  {
    id: { type: 'serial', primaryKey: true }, // convenience type for serial primary keys
  }
);

// some convenience adapters -- see above
export function applyTypeAdapters(type: string): string {
  return Object.hasOwn(TYPE_ADAPTERS, type) ? TYPE_ADAPTERS[type] : type;
}

function toType(
  type: string | Readonly<ColumnDefinitionInput>
): ColumnDefinitionInput {
  return typeof type === 'string' ? { type } : type;
}

function removeType<TColumnDefinition extends Readonly<ColumnDefinitionInput>>({
  // oxlint-disable-next-line typescript/no-unused-vars
  type,
  ...rest
}: TColumnDefinition): Omit<TColumnDefinition, 'type'> {
  return rest;
}

export function applyType(
  type: Readonly<Type>,
  extendingTypeShorthands: Readonly<ColumnDefinitionsInput> = {}
): ColumnDefinitionInput & FunctionParamType {
  const typeShorthands: ColumnDefinitionsInput = {
    ...DEFAULT_TYPE_SHORTHANDS,
    ...extendingTypeShorthands,
  };

  const options = toType(type);

  let ext: ColumnDefinitionInput | null = null;
  const types: string[] = [options.type];
  let lastType = options.type;

  while (typeShorthands[lastType]) {
    ext = {
      ...toType(typeShorthands[lastType]),
      ...(ext === null ? {} : removeType(ext)),
    };

    if (types.includes(ext.type)) {
      throw new Error(
        `Shorthands contain cyclic dependency: ${types.join(', ')}, ${ext.type}`
      );
    } else {
      types.push(ext.type);
      lastType = ext.type;
    }
  }

  return {
    ...ext,
    ...options,
    type: applyTypeAdapters(ext?.type ?? options.type),
  };
}
