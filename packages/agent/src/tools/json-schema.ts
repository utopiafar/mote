/** Lightweight JSON Schema subset compiler and validator for Agent tools. */

export type JsonSchemaScalar = string | number | boolean | null;
export type JsonSchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

export interface JsonSchemaNode {
  type?: JsonSchemaType;
  oneOf?: JsonSchemaNode[];
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchemaNode;
  enum?: JsonSchemaScalar[];
  const?: JsonSchemaScalar;
  description?: string;
  title?: string;
  default?: unknown;
  examples?: unknown;
}

export type ObjectJsonSchema = JsonSchemaNode & {type: 'object'};
export type ParameterJsonSchema = ObjectJsonSchema & {properties: Record<string, JsonSchemaNode>};

export interface ValueSchemaAnnotations {
  description?: string;
  title?: string;
  default?: unknown;
  examples?: unknown;
}

export type ValueSchemaSpec =
  | ({type: 'string'; enum?: readonly string[]; const?: string} & ValueSchemaAnnotations)
  | ({type: 'number' | 'integer'; enum?: readonly number[]; const?: number} & ValueSchemaAnnotations)
  | ({type: 'boolean'; enum?: readonly boolean[]; const?: boolean} & ValueSchemaAnnotations)
  | ({type: 'null'; enum?: readonly null[]; const?: null} & ValueSchemaAnnotations)
  | ({type: 'array'; items?: ValueSchemaSpec} & ValueSchemaAnnotations)
  | ({type: 'object'; properties?: ParameterSchemaSpec; additionalProperties: boolean} & ValueSchemaAnnotations)
  | ({type: 'json'} & ValueSchemaAnnotations)
  | ({oneOf: readonly ValueSchemaSpec[]} & ValueSchemaAnnotations);

export type ParameterPropertySpec = ValueSchemaSpec & {required?: true};
export type ParameterSchemaSpec = Record<string, ParameterPropertySpec>;

export class JsonSchemaError extends Error {
  readonly code = 'UNSUPPORTED_SCHEMA' as const;
  readonly violations: string[];
  constructor(violations: string[]) {
    super(`unsupported JSON schema: ${violations.join('; ')}`);
    this.name = 'JsonSchemaError';
    this.violations = violations;
  }
}

const ANNOTATION_KEYS = new Set(['description', 'title', 'default', 'examples']);
const CONSTRAINT_KEYS = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']);
const SCALAR_TYPES = new Set<JsonSchemaType>(['string', 'number', 'integer', 'boolean', 'null']);
const SCHEMA_TYPES = new Set<JsonSchemaType>(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isLosslessJson(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(item => isLosslessJson(item, depth + 1));
  if (!isPlainRecord(value)) return false;
  return Object.values(value).every(item => isLosslessJson(item, depth + 1));
}

function matchesScalarType(type: JsonSchemaType, value: unknown): boolean {
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'null') return value === null;
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  return false;
}

function copyAnnotations(source: Record<string, unknown>, target: JsonSchemaNode, path: string, violations: string[]): void {
  if (Object.hasOwn(source, 'description')) {
    if (typeof source.description !== 'string') violations.push(`${path}.description must be a string`);
    else target.description = source.description;
  }
  if (Object.hasOwn(source, 'title')) {
    if (typeof source.title !== 'string') violations.push(`${path}.title must be a string`);
    else target.title = source.title;
  }
  if (Object.hasOwn(source, 'default')) {
    if (!isLosslessJson(source.default)) violations.push(`${path}.default must be JSON data`);
    else target.default = structuredClone(source.default);
  }
  if (Object.hasOwn(source, 'examples')) {
    if (!isLosslessJson(source.examples)) violations.push(`${path}.examples must be JSON data`);
    else target.examples = structuredClone(source.examples);
  }
}

function compileValueSpec(raw: unknown, path: string, allowRequired: boolean, seen: Set<unknown>): JsonSchemaNode {
  if (!isPlainRecord(raw)) throw new JsonSchemaError([`${path} must be a schema object`]);
  if (seen.has(raw)) throw new JsonSchemaError([`${path} is circular`]);
  seen.add(raw);
  try {
    const violations: string[] = [];
    const node: JsonSchemaNode = {};
    copyAnnotations(raw, node, path, violations);

    const hasType = Object.hasOwn(raw, 'type');
    const hasOneOf = Object.hasOwn(raw, 'oneOf');
    if (hasType && hasOneOf) throw new JsonSchemaError([`${path} cannot declare both type and oneOf`]);
    if (!hasType && !hasOneOf) throw new JsonSchemaError([`${path} must declare type or oneOf`]);

    const allowed = new Set<string>(ANNOTATION_KEYS);
    if (allowRequired) allowed.add('required');

    if (hasOneOf) {
      allowed.add('oneOf');
      if (!Array.isArray(raw.oneOf) || raw.oneOf.length < 2) {
        throw new JsonSchemaError([`${path}.oneOf must have at least two branches`]);
      }
      node.oneOf = raw.oneOf.map((branch, idx) => compileValueSpec(branch, `${path}.oneOf[${idx}]`, false, seen));
    } else {
      allowed.add('type');
      const type = raw.type;
      if (type === 'json') {
        // Annotation-only schema representing unconstrained JSON.
      } else if (typeof type !== 'string' || !SCHEMA_TYPES.has(type as JsonSchemaType)) {
        throw new JsonSchemaError([`${path}.type is unsupported`]);
      } else {
        const schemaType = type as JsonSchemaType;
        node.type = schemaType;
        if (SCALAR_TYPES.has(schemaType)) {
          allowed.add('enum');
          allowed.add('const');
          if (Object.hasOwn(raw, 'enum') && Object.hasOwn(raw, 'const')) {
            violations.push(`${path} cannot declare both enum and const`);
          }
          if (Object.hasOwn(raw, 'enum')) {
            if (!Array.isArray(raw.enum) || raw.enum.length === 0 || !raw.enum.every(v => matchesScalarType(schemaType, v))) {
              violations.push(`${path}.enum must be a non-empty array matching type ${schemaType}`);
            } else {
              node.enum = [...(raw.enum as JsonSchemaScalar[])];
            }
          }
          if (Object.hasOwn(raw, 'const')) {
            if (!matchesScalarType(schemaType, raw.const)) {
              violations.push(`${path}.const must match type ${schemaType}`);
            } else {
              node.const = raw.const as JsonSchemaScalar;
            }
          }
        } else if (schemaType === 'array') {
          allowed.add('items');
          if (Object.hasOwn(raw, 'items')) {
            node.items = compileValueSpec(raw.items, `${path}.items`, false, seen);
          }
        } else if (schemaType === 'object') {
          allowed.add('properties');
          allowed.add('additionalProperties');
          if (typeof raw.additionalProperties !== 'boolean') {
            violations.push(`${path}.additionalProperties must be a boolean`);
          } else {
            node.additionalProperties = raw.additionalProperties;
          }
          if (Object.hasOwn(raw, 'properties')) {
            const compiled = compilePropertyMap(raw.properties, `${path}.properties`, seen);
            node.properties = compiled.properties;
            if (compiled.required?.length) node.required = compiled.required;
          }
        }
      }
    }

    for (const key of Object.keys(raw)) {
      if (!allowed.has(key)) violations.push(`${path}.${key} is not supported`);
    }
    if (violations.length) throw new JsonSchemaError(violations);
    return node;
  } finally {
    seen.delete(raw);
  }
}

function compilePropertyMap(raw: unknown, path: string, seen: Set<unknown>): {properties: Record<string, JsonSchemaNode>; required?: string[]} {
  if (!isPlainRecord(raw)) throw new JsonSchemaError([`${path} must be an object of property schemas`]);
  if (seen.has(raw)) throw new JsonSchemaError([`${path} is circular`]);
  seen.add(raw);
  try {
    const properties: Record<string, JsonSchemaNode> = {};
    const required: string[] = [];
    for (const [key, prop] of Object.entries(raw)) {
      if (!isPlainRecord(prop)) throw new JsonSchemaError([`${path}.${key} must be a schema object`]);
      if (Object.hasOwn(prop, 'required')) {
        if (prop.required !== true) throw new JsonSchemaError([`${path}.${key}.required must be true when present`]);
        required.push(key);
      }
      const compiled = compileValueSpec(prop, `${path}.${key}`, true, seen);
      Object.defineProperty(properties, key, {value: compiled, enumerable: true, configurable: true, writable: true});
    }
    return required.length ? {properties, required} : {properties};
  } finally {
    seen.delete(raw);
  }
}

export function parameterSchemaSpecToJsonSchema(spec: ParameterSchemaSpec): ParameterJsonSchema {
  const seen = new Set<unknown>();
  const compiled = compilePropertyMap(spec, '$', seen);
  const root: ParameterJsonSchema = {type: 'object', properties: compiled.properties};
  if (compiled.required?.length) root.required = compiled.required;
  assertObjectJsonSchema(root);
  return root;
}

function checkRawSchema(schema: unknown, path: string, violations: string[], seen: Set<unknown>): void {
  if (!isPlainRecord(schema)) {
    violations.push(`${path} must be a plain JSON schema object`);
    return;
  }
  if (seen.has(schema)) {
    violations.push(`${path} is circular`);
    return;
  }
  seen.add(schema);
  try {
    for (const key of Object.keys(schema)) {
      if (!CONSTRAINT_KEYS.has(key) && !ANNOTATION_KEYS.has(key)) {
        violations.push(`${path}.${key} is not supported`);
      }
    }
    if (Object.hasOwn(schema, 'description') && typeof schema.description !== 'string') violations.push(`${path}.description must be a string`);
    if (Object.hasOwn(schema, 'title') && typeof schema.title !== 'string') violations.push(`${path}.title must be a string`);
    if (Object.hasOwn(schema, 'default') && !isLosslessJson(schema.default)) violations.push(`${path}.default must be JSON data`);
    if (Object.hasOwn(schema, 'examples') && !isLosslessJson(schema.examples)) violations.push(`${path}.examples must be JSON data`);

    const hasType = Object.hasOwn(schema, 'type');
    const hasOneOf = Object.hasOwn(schema, 'oneOf');
    if (hasType && hasOneOf) violations.push(`${path} cannot declare both type and oneOf`);

    if (hasOneOf) {
      if (!Array.isArray(schema.oneOf) || schema.oneOf.length < 2) {
        violations.push(`${path}.oneOf must have at least two branches`);
      } else {
        schema.oneOf.forEach((branch, idx) => checkRawSchema(branch, `${path}.oneOf[${idx}]`, violations, seen));
      }
      for (const extra of ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const']) {
        if (Object.hasOwn(schema, extra)) violations.push(`${path}.${extra} is not allowed with oneOf`);
      }
      return;
    }

    if (!hasType) {
      for (const extra of ['properties', 'required', 'additionalProperties', 'items', 'enum', 'const']) {
        if (Object.hasOwn(schema, extra)) violations.push(`${path}.${extra} requires type`);
      }
      return;
    }

    const type = schema.type;
    if (typeof type !== 'string' || !SCHEMA_TYPES.has(type as JsonSchemaType)) {
      violations.push(`${path}.type is unsupported`);
      return;
    }
    const schemaType = type as JsonSchemaType;

    if (SCALAR_TYPES.has(schemaType)) {
      for (const extra of ['properties', 'required', 'additionalProperties', 'items']) {
        if (Object.hasOwn(schema, extra)) violations.push(`${path}.${extra} is only valid on container types`);
      }
      if (Object.hasOwn(schema, 'enum') && Object.hasOwn(schema, 'const')) violations.push(`${path} cannot declare both enum and const`);
      if (Object.hasOwn(schema, 'enum')) {
        if (!Array.isArray(schema.enum) || schema.enum.length === 0 || !schema.enum.every(v => matchesScalarType(schemaType, v))) {
          violations.push(`${path}.enum must match type ${schemaType}`);
        }
      }
      if (Object.hasOwn(schema, 'const') && !matchesScalarType(schemaType, schema.const)) {
        violations.push(`${path}.const must match type ${schemaType}`);
      }
      return;
    }

    if (schemaType === 'array') {
      for (const extra of ['properties', 'required', 'additionalProperties', 'enum', 'const']) {
        if (Object.hasOwn(schema, extra)) violations.push(`${path}.${extra} is not valid on array`);
      }
      if (Object.hasOwn(schema, 'items')) checkRawSchema(schema.items, `${path}.items`, violations, seen);
      return;
    }

    // object
    for (const extra of ['items', 'enum', 'const']) {
      if (Object.hasOwn(schema, extra)) violations.push(`${path}.${extra} is not valid on object`);
    }
    if (Object.hasOwn(schema, 'additionalProperties') && typeof schema.additionalProperties !== 'boolean') {
      violations.push(`${path}.additionalProperties must be boolean`);
    }
    let propKeys = new Set<string>();
    if (Object.hasOwn(schema, 'properties')) {
      if (!isPlainRecord(schema.properties)) {
        violations.push(`${path}.properties must be a plain object`);
      } else {
        propKeys = new Set(Object.keys(schema.properties));
        for (const [k, v] of Object.entries(schema.properties)) {
          checkRawSchema(v, `${path}.properties.${k}`, violations, seen);
        }
      }
    }
    if (Object.hasOwn(schema, 'required')) {
      if (!Array.isArray(schema.required) || !schema.required.every(k => typeof k === 'string' && propKeys.has(k))) {
        violations.push(`${path}.required must name declared properties`);
      }
    }
  } finally {
    seen.delete(schema);
  }
}

export function assertSupportedJsonSchema(schema: unknown): asserts schema is JsonSchemaNode {
  const violations: string[] = [];
  checkRawSchema(schema, '$', violations, new Set());
  if (violations.length) throw new JsonSchemaError(violations);
}

export function assertObjectJsonSchema(schema: unknown): asserts schema is ObjectJsonSchema {
  assertSupportedJsonSchema(schema);
  if (schema.type !== 'object') throw new JsonSchemaError(['$.type must be "object"']);
}

export function validateJsonSchemaValue(schema: JsonSchemaNode, value: unknown, path = '$'): string[] {
  const violations: string[] = [];

  if (schema.oneOf) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      if (validateJsonSchemaValue(branch, value, path).length === 0) matches++;
    }
    if (matches !== 1) violations.push(`${path} must match exactly one oneOf branch`);
    return violations;
  }

  if (!schema.type) {
    if (!isLosslessJson(value)) violations.push(`${path} must be a JSON value`);
    return violations;
  }

  if (SCALAR_TYPES.has(schema.type)) {
    if (!matchesScalarType(schema.type, value)) {
      violations.push(`${path} must be ${schema.type}`);
      return violations;
    }
    if (schema.const !== undefined && !Object.is(value, schema.const)) {
      violations.push(`${path} must equal ${JSON.stringify(schema.const)}`);
    }
    if (schema.enum !== undefined && !schema.enum.some(candidate => Object.is(value, candidate))) {
      violations.push(`${path} must be one of the allowed enum values`);
    }
    return violations;
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      violations.push(`${path} must be an array`);
      return violations;
    }
    for (let i = 0; i < value.length; i++) {
      if (schema.items) {
        violations.push(...validateJsonSchemaValue(schema.items, value[i], `${path}[${i}]`));
      } else if (!isLosslessJson(value[i])) {
        violations.push(`${path}[${i}] must be a JSON value`);
      }
    }
    return violations;
  }

  // object
  if (!isPlainRecord(value)) {
    violations.push(`${path} must be an object`);
    return violations;
  }
  const properties = schema.properties ?? {};
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) {
      violations.push(`${path}.${key} is required`);
    }
  }
  for (const [key, propValue] of Object.entries(value)) {
    if (Object.hasOwn(properties, key)) {
      violations.push(...validateJsonSchemaValue(properties[key]!, propValue, `${path}.${key}`));
    } else if (schema.additionalProperties === false) {
      violations.push(`${path}.${key} is not allowed`);
    } else if (!isLosslessJson(propValue)) {
      violations.push(`${path}.${key} must be a JSON value`);
    }
  }
  return violations;
}
