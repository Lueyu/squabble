import assert from 'node:assert/strict';
import { test } from 'node:test';
import { researchDeliverySchema, researchWorkDeliverySchema, researchValuationDeliverySchema, researchReviewSchema, researchBatchReviewSchema, reportRevisionSchema } from './council-model-schemas';
import { candidateBlueprintSchema } from '../teams/team-blueprint-planner.rules';
import { structuredResponseFormat, decodeStructured, structuredOutputInstruction } from '../research-core/structured-output';
import { validateDelivery } from './council.tasks';

test('production delivery and review export their actual Zod acceptance contracts', () => {
  const format = structuredResponseFormat({ name: 'delivery', schema: researchDeliverySchema }, true);
  assert.equal(format.json_schema.schema.additionalProperties, false);
  assert.ok(format.json_schema.schema.required.includes('currency'));
  assert.ok(format.json_schema.schema.required.includes('response'));
  assert.equal(researchReviewSchema.safeParse({ accepted: true, feedback: '' }).success, false);
  const delivery = { conclusion: 'Missing source is a gap.', evidenceIds: [], asOf: '2026-12-02', currency: null,
    units: 'ratio', assumptions: [], gaps: ['Source unavailable'], skillVersions: [],
    response: { thesis: 'No verified conclusion', evidencePoints: [], risks: [], nextChecks: ['Verify source'] } };
  assert.equal(researchDeliverySchema.safeParse(delivery).success, true);
  assert.equal(validateDelivery(delivery, new Set(), []).currency, null);
  assert.throws(() => validateDelivery({ ...delivery, evidenceIds: ['foreign'] }, new Set(), []), /CITATION/);
});

test('all production output contracts emit closed objects with complete required keys and no default/const annotations', () => {
  const contracts = { work: researchWorkDeliverySchema, delivery: researchDeliverySchema, valuation: researchValuationDeliverySchema, review: researchReviewSchema,
    batch: researchBatchReviewSchema, revision: reportRevisionSchema, blueprint: candidateBlueprintSchema };
  for (const [name, schema] of Object.entries(contracts)) {
    const wire = structuredResponseFormat({ name, schema }, true).json_schema.schema;
    assert.equal(wire.type, 'object', name);
    const inspect = (node: typeof wire) => {
      assert.equal(Object.hasOwn(node, 'default'), false, name);
      assert.equal(Object.hasOwn(node, 'const'), false, name);
      if (node.type === 'object') {
        assert.equal(node.additionalProperties, false, name);
        assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), name);
      }
      for (const child of Object.values(node.properties ?? {})) if (typeof child !== 'boolean') inspect(child);
      for (const child of node.anyOf ?? []) if (typeof child !== 'boolean') inspect(child);
      if (node.items && !Array.isArray(node.items) && typeof node.items !== 'boolean') inspect(node.items);
      for (const child of Object.values(node.$defs ?? {})) if (typeof child !== 'boolean') inspect(child);
    };
    inspect(wire);
    if (name === 'blueprint') assert.deepEqual(wire.properties.schemaVersion, { type: 'number', enum: [1] });
  }
});

test('valuation decoding retains the calculator scenario and compact prompts keep the full schema authoritative', () => {
  const output = { name: 'valuation', schema: researchValuationDeliverySchema };
  const content = { conclusion: 'Sensitivity only', evidenceIds: [], asOf: '2026-12-03', currency: null,
    units: 'ratio', assumptions: [], gaps: ['Verify inputs'], skillVersions: [],
    response: { thesis: 'Sensitivity only', evidencePoints: [], risks: [], nextChecks: [] },
    valuationScenario: { metric: 'earnings', multiples: { bear: 10, base: 15, bull: 20 } } };
  const parsed = decodeStructured(JSON.stringify(content), output, true);
  assert.deepEqual(parsed.diagnostics, []);
  assert.deepEqual((parsed.data as typeof content).valuationScenario, content.valuationScenario);
  const wire = structuredResponseFormat(output, true).json_schema.schema;
  assert.ok(wire.required.includes('valuationScenario'));
  const prompt = structuredOutputInstruction(output);
  assert.match(prompt, /valuationScenario/u);
  assert.ok(prompt.length < 1800, 'do not consume the 6000-token context with JSON Schema metadata');
});


test('work contracts retain optional public details and legacy delivery acceptance remains compatible', () => {
  const delivery = { conclusion: 'Uncertain', evidenceIds: [], asOf: '2026-12-03', currency: null,
    units: 'unknown', assumptions: [], gaps: ['Missing evidence'], skillVersions: [],
    response: { thesis: 'Uncertain', evidencePoints: [], risks: [], nextChecks: [], details: 'Public context' } };
  assert.equal(researchWorkDeliverySchema.parse(delivery).response.details, 'Public context');
  assert.equal(validateDelivery({ ...delivery, researchStance: 'balanced' }, new Set(), []).researchStance, 'balanced');
  const workPrompt = structuredOutputInstruction({ name: 'research_work_delivery', schema: researchWorkDeliverySchema });
  assert.doesNotMatch(workPrompt, /thesisCandidates|monitorConditions/);
  const summaryPrompt = structuredOutputInstruction({ name: 'research_delivery', schema: researchDeliverySchema });
  assert.match(summaryPrompt, /thesisCandidates/); assert.match(summaryPrompt, /monitorConditions/);
});
