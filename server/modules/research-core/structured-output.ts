import { z } from 'zod';

export interface StructuredOutput<T = unknown> {
  name: string;
  schema: z.ZodType<T>;
  /** A field-level repair is a new, charged generation; syntax/root failures do not authorize it. */
  repair?: boolean;
  /** The business packer already included this generated contract, including for native/runtime routes. */
  schemaInMessages?: boolean;
}

/** A compact schema-derived prompt describes shape; complete bounds/refinements
 * stay in the wire schema and local validator rather than consuming the context twice. */
export function structuredOutputInstruction(output: StructuredOutput): string {
  const source = z.toJSONSchema(output.schema, { target: 'draft-7' });
  function shape(node: z.core.JSONSchema.JSONSchema): unknown {
    if (node.const !== undefined) return node.const;
    if (node.enum) return node.enum.join('|');
    if (node.anyOf) {
      const choices = node.anyOf.map(child => typeof child === 'boolean' ? 'unknown' : shape(child));
      return choices.every(choice => typeof choice === 'string') ? choices.join('|') : { union: choices };
    }
    if (node.properties) {
      const required = new Set(node.required ?? []);
      return Object.fromEntries(Object.entries(node.properties).map(([key, child]) =>
        [required.has(key) ? key : `${key}?`, typeof child === 'boolean' ? 'unknown' : shape(child)]));
    }
    if (node.items && !Array.isArray(node.items) && typeof node.items !== 'boolean') return [shape(node.items)];
    return node.format ?? (Array.isArray(node.type) ? node.type.join('|') : node.type) ?? node.$ref ?? 'unknown';
  }
  const derived = shape(source);
  const description = JSON.stringify(derived);
  if (description.length > 700) {
    const aliases: Record<string, string> = { string: 's', number: 'n', integer: 'i', 'date-time': 'd', uuid: 'u' };
    function compact(value: unknown): string {
      if (typeof value === 'string') return value.split('|').map(part => aliases[part] ?? part).join('|');
      if (Array.isArray(value)) return '[' + value.map(compact).join(',') + ']';
      if (value && typeof value === 'object') return '{' + Object.entries(value)
        .map(([key, child]) => key + ':' + compact(child)).join(',') + '}';
      return JSON.stringify(value) ?? 'unknown';
    }
    return 'JSON(s=string,n=number,i=integer,d=date-time,u=uuid,?=optional):' + compact(derived);
  }
  return `${description.includes('?"') ? 'JSON (? optional): ' : 'JSON:'}${description}`;
}

/** Strict providers require all object keys; optional keys use an explicit null sentinel on the wire. */
export function strictOutputSchema(output: StructuredOutput): z.core.JSONSchema.JSONSchema {
  const schema = z.toJSONSchema(output.schema, { target: 'draft-7' });
  const unsupported = () => { throw new Error('LLM_JSON_SCHEMA_UNSUPPORTED'); };
  function visit(node: z.core.JSONSchema.JSONSchema) {
    // OpenAI's strict subset does not accept Zod's default annotations. Literal
    // constraints use enum, while defaults/refinements remain enforced locally.
    delete node.$schema;
    delete node.default;
    if (Object.hasOwn(node, 'const')) {
      node.enum = [node.const];
      delete node.const;
    }
    for (const key of ['allOf', 'oneOf', 'not', 'if', 'then', 'else', 'dependentRequired', 'dependentSchemas', 'patternProperties', 'propertyNames', 'prefixItems']) {
      if (Object.hasOwn(node, key)) unsupported();
    }
    if (node.additionalProperties !== undefined && node.additionalProperties !== false) unsupported();
    if (node.type === 'object' && !node.properties) unsupported();
    if (Array.isArray(node.items)) unsupported();
    const definitions = node.definitions;
    if (definitions && typeof definitions === 'object' && !Array.isArray(definitions)) {
      // This is trusted Zod-exported draft-7 metadata, not an external schema.
      node.$defs = definitions as Record<string, z.core.JSONSchema.JSONSchema>;
      delete node.definitions;
    }
    if (node.$ref?.startsWith('#/definitions/')) node.$ref = node.$ref.replace('#/definitions/', '#/$defs/');
    if (node.properties) {
      const required = new Set(node.required ?? []);
      for (const [key, child] of Object.entries(node.properties)) {
        if (typeof child === 'boolean') continue;
        visit(child);
        if (!required.has(key)) node.properties[key] = { anyOf: [child, { type: 'null' }] };
      }
      node.required = Object.keys(node.properties);
      node.additionalProperties = false;
    }
    for (const child of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) if (typeof child !== 'boolean') visit(child);
    if (node.items && !Array.isArray(node.items) && typeof node.items !== 'boolean') visit(node.items);
    for (const child of Object.values(node.$defs ?? {})) if (typeof child !== 'boolean') visit(child);
  }
  visit(schema);
  if (schema.type !== 'object' || schema.anyOf || schema.$ref) unsupported();
  return schema;
}

export function structuredResponseFormat(output: StructuredOutput, supportsJsonSchema: boolean) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(output.name)) throw new Error('LLM_JSON_SCHEMA_NAME_INVALID');
  return supportsJsonSchema
    ? { type: 'json_schema', json_schema: { name: output.name, strict: true,
      schema: strictOutputSchema(output) } }
    : { type: 'json_object' };
}

export function decodeStructured(content: string, output?: StructuredOutput, strictWire = false): { data?: unknown; diagnostics: string[]; fieldErrorsOnly?: boolean } {
  let data: unknown;
  try {
    // Only a complete fenced document is tolerated; never greedily extract braces from prose.
    const text = content.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/iu, '$1');
    data = JSON.parse(text);
  } catch { return { diagnostics: ['$: invalid JSON document'], fieldErrorsOnly: false }; }
  if (!output) return { data, diagnostics: [] };
  // Remove only optional-null wire sentinels. Required nullable business fields remain null.
  const source = z.toJSONSchema(output.schema, { target: 'draft-7' });
  function resolve(node: z.core.JSONSchema.JSONSchema): z.core.JSONSchema.JSONSchema {
    if (!node.$ref?.startsWith('#/')) return node;
    let target: unknown = source;
    for (const part of node.$ref.slice(2).split('/')) {
      if (!target || typeof target !== 'object') return node;
      target = Reflect.get(target, part.replace(/~1/gu, '/').replace(/~0/gu, '~'));
    }
    // The pointer is resolved only inside our own Zod-exported schema, never external JSON.
    return target && typeof target === 'object' && !Array.isArray(target) ? target as z.core.JSONSchema.JSONSchema : node;
  }
  function allowsNull(raw: z.core.JSONSchema.JSONSchema): boolean {
    const node = resolve(raw);
    return node.type === 'null' || Array.isArray(node.type) && node.type.includes('null')
      || (node.anyOf ?? node.oneOf ?? []).some(child => typeof child !== 'boolean' && allowsNull(child));
  }
  function restore(value: unknown, node: z.core.JSONSchema.JSONSchema): unknown {
    node = resolve(node);
    const variants = node.anyOf ?? node.oneOf;
    if (variants) {
      const branch = variants.filter(child => typeof child !== 'boolean').map(resolve).find(child => {
        if (value === null) return child.type === 'null';
        if (Array.isArray(value)) return child.type === 'array';
        if (value && typeof value === 'object' && child.properties) {
          return Object.entries(child.properties).every(([key, property]) =>
            typeof property === 'boolean' || property.const === undefined || Reflect.get(value, key) === property.const);
        }
        return child.type === typeof value;
      });
      return branch ? restore(value, branch) : value;
    }
    const items = node.items;
    if (Array.isArray(value) && items && !Array.isArray(items) && typeof items !== 'boolean') {
      return value.map(item => restore(item, items));
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && node.properties) {
      const required = new Set(node.required ?? []);
      return Object.fromEntries(Object.entries(value).filter(([key, item]) => item !== null || required.has(key) || !Object.hasOwn(node.properties, key)
        || typeof node.properties[key] !== 'boolean' && allowsNull(node.properties[key]))
        .map(([key, item]) => [key, node.properties[key] && typeof node.properties[key] !== 'boolean' ? restore(item, node.properties[key]) : item]));
    }
    return value;
  }
  if (strictWire) data = restore(data, source);
  const parsed = output.schema.safeParse(data);
  if (parsed.success) return { data: parsed.data, diagnostics: [] };
  // Paths and issue codes only: raw values and validation messages can disclose private content.
  return { diagnostics: parsed.error.issues.slice(0, 12).map(issue => `${issue.path.join('.') || '$'}: ${issue.code}`),
    fieldErrorsOnly: parsed.error.issues.length > 0 && parsed.error.issues.every(issue => issue.path.length > 0) };
}
