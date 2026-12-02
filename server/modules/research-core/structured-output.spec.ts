import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { decodeStructured, structuredResponseFormat, structuredOutputInstruction } from './structured-output';

test('strict schema and local validation derive from one Zod source, optional null sentinels restore correctly', () => {
  const schema = z.object({ decision: z.enum(['wait', 'reject']), reason: z.string().optional(), currency: z.string().nullable(),
    nested: z.object({ details: z.string().optional() }), values: z.array(z.object({ note: z.string().optional() })) }).strict();
  const output = { name: 'decision', schema };
  const format = structuredResponseFormat(output, true);
  assert.equal(format.type, 'json_schema');
  assert.equal(format.json_schema.strict, true);
  assert.deepEqual(format.json_schema.schema.required, ['decision', 'reason', 'currency', 'nested', 'values']);
  assert.deepEqual(decodeStructured('{"decision":"wait","reason":null,"currency":null,"nested":{"details":null},"values":[{"note":null}]}', output, true),
    { data: { decision: 'wait', currency: null, nested: {}, values: [{}] }, diagnostics: [] });
  assert.deepEqual(structuredResponseFormat(output, false), { type: 'json_object' });
  assert.ok(decodeStructured('{"decision":17}', output).diagnostics.some(line => line.startsWith('decision:')));
});

test('parser accepts one complete document or fence, never greedy prose extraction, diagnostics redact values', () => {
  assert.deepEqual(decodeStructured('```json\n{"ok":true}\n```').data, { ok: true });
  assert.ok(decodeStructured('prefix {"ok":true} suffix').diagnostics.length);
  assert.ok(decodeStructured('{"ok":true} {"second":true}').diagnostics.length);
  const parsed = decodeStructured('{"value":"private-secret"}', { name: 'redacted', schema: z.object({ value: z.number() }) });
  assert.doesNotMatch(JSON.stringify(parsed), /private-secret/);
});

test('optional nullable values survive, unknown null keys fail and nested union sentinels restore', () => {
  const shape = z.object({ optionalNullable: z.string().nullable().optional(),
    detail: z.discriminatedUnion('kind', [z.object({ kind: z.literal('a'), note: z.string().optional() }).strict(),
      z.object({ kind: z.literal('b'), count: z.number().optional() }).strict()]) }).strict();
  const output = { name: 'union', schema: shape };
  assert.deepEqual(decodeStructured('{"optionalNullable":null,"detail":{"kind":"a","note":null}}', output, true),
    { data: { optionalNullable: null, detail: { kind: 'a' } }, diagnostics: [] });
  assert.ok(decodeStructured('{"extra":null,"detail":{"kind":"a"}}', output).diagnostics.length);
});

test('plain JSON mode does not treat invalid null values as strict-wire optional sentinels', () => {
  const output = { name: 'optional', schema: z.object({ note: z.string().optional() }).strict() };
  assert.deepEqual(decodeStructured('{"note":null}', output).diagnostics, ['note: invalid_type']);
  assert.deepEqual(decodeStructured('{"note":null}', output, true), { data: {}, diagnostics: [] });
});

test('strict export omits defaults and represents literals as enum while Zod keeps defaults and refinements', () => {
  const schema = z.object({ version: z.literal(1).default(1), start: z.number(), end: z.number() })
    .strict().refine(value => value.start < value.end);
  const output = { name: 'interval', schema };
  const wire = structuredResponseFormat(output, true).json_schema.schema;
  assert.deepEqual(wire.properties.version, { type: 'number', enum: [1] });
  assert.deepEqual(decodeStructured('{"start":1,"end":2}', output).data, { version: 1, start: 1, end: 2 });
  assert.ok(decodeStructured('{"version":1,"start":2,"end":1}', output, true).diagnostics.length);
});

test('strict requests reject unsupported roots, open maps and tuples instead of silently changing their schema', () => {
  for (const schema of [z.array(z.string()), z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]),
    z.object({ map: z.record(z.string(), z.string()) }), z.object({ pair: z.tuple([z.string(), z.number()]) }),
    z.looseObject({ note: z.string() })]) {
    assert.throws(() => structuredResponseFormat({ name: 'unsupported', schema }, true), /LLM_JSON_SCHEMA_UNSUPPORTED/);
  }
  assert.throws(() => structuredResponseFormat({ name: 'invalid/schema', schema: z.object({}) }, true), /NAME_INVALID/);
});

test('compact schema prompts distinguish nullable alternatives from arrays', () => {
  const instruction = structuredOutputInstruction({ name: 'shape', schema: z.object({
    currency: z.string().nullable(), choice: z.union([z.literal('a'), z.literal('b')]), evidenceIds: z.array(z.string()),
  }) });
  const description = JSON.parse(instruction.slice(instruction.indexOf('{')));
  assert.equal(description.currency, 'string|null');
  assert.equal(description.choice, 'a|b');
  assert.deepEqual(description.evidenceIds, ['string']);
});


test('long derived shapes retain every nested field, enum and optional marker with explicit type aliases', () => {
  const fields = Object.fromEntries(Array.from({ length: 24 }, (_, index) => ['field' + index,
    z.object({ note: z.string(), at: z.iso.datetime().optional(), metric: z.enum(['price', 'volume']),
      values: z.array(z.number().int()) }).strict()]));
  const instruction = structuredOutputInstruction({ name: 'large_shape', schema: z.object(fields).strict() });
  assert.match(instruction, /s=string/); assert.match(instruction, /i=integer/); assert.match(instruction, /d=date-time/);
  for (let index = 0; index < 24; index++) assert.ok(instruction.includes('field' + index + ':{note:s,at?:d,metric:price|volume,values:[i]}'));
});


test('repair eligibility comes only from nonempty Zod field paths, never syntax or root diagnostics', () => {
  const output = { name: 'fields', schema: z.object({ items: z.array(z.object({ count: z.number() }).strict()) }).strict() };
  const field = decodeStructured('{"items":[{"count":"private-value"}]}', output);
  assert.equal(field.fieldErrorsOnly, true);
  assert.deepEqual(field.diagnostics, ['items.0.count: invalid_type']);
  assert.doesNotMatch(JSON.stringify(field), /private-value/);
  for (const content of ['{"items":', 'private damaged document', 'null',
    '{"items":[],"private-extra":true}', '{"items":[{"count":false}],"private-extra":true}']) {
    assert.equal(decodeStructured(content, output).fieldErrorsOnly, false);
  }
  assert.equal(decodeStructured('{"items":[]}', { ...output,
    schema: output.schema.refine(() => false, 'private root message') }).fieldErrorsOnly, false);
});
