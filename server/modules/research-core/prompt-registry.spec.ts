import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { isPromptVersion, registeredPrompt, registeredWorkflowPrompt } from './prompt-registry';

test('prompt stamp is stable id@semver#sha256 of the exact registered template', () => {
  for (const id of ['runtime.final-convergence', 'council.workflow-work', 'council.workflow-review', 'teams.blueprint-planner', 'llm.json-protocol'] as const) {
    const prompt = registeredPrompt(id);
    assert.equal(prompt.promptVersion, `${id}@1.0.0#${createHash('sha256').update(prompt.template).digest('hex')}`);
    assert.ok(isPromptVersion(prompt.promptVersion));
    assert.deepEqual(prompt, registeredPrompt(id));
  }
  assert.equal(isPromptVersion(`x@1.0.0#${'A'.repeat(64)}`), false);
  assert.equal(isPromptVersion('x@1.0.0#secret'), false);
});

const frozenStamps = new Map<string, string>([
  [
    "teams.blueprint-repair",
    "teams.blueprint-repair@1.0.0#0958f6c663644c2a559d4108a3f6e9c5b1dbe29b3d0ada70d0407960506efc7b"
  ],
  [
    "runtime.frozen-input",
    "runtime.frozen-input@1.0.0#4da00c7e80c3c5c00c3489911e95fa3533242ad3df445620a0b6b2ef541b2454"
  ],
  [
    "llm.json-protocol",
    "llm.json-protocol@1.0.0#eed2406204859154e1a149074dc5eca8f116dbddca1b410e11263b4c462f9733"
  ],
  [
    "runtime.final-convergence",
    "runtime.final-convergence@1.0.0#60d51097c3eadb1709262bde08420013526d8fc12989f403dc5b33d2ff00c38f"
  ],
  [
    "council.workflow-review",
    "council.workflow-review@1.0.0#a58a0b6b2df8b157fe571c8178218273015f77d4fd5df6c4a0ce50b74cb2e778"
  ],
  [
    "council.workflow-work",
    "council.workflow-work@1.0.0#e015950b856e291ce3f9a7b1110bd024649b66fba32ce639ebf2b600560b3865"
  ],
  [
    "council.discussion",
    "council.discussion@1.0.0#1f09d2cbe41527b8a07baf201179e5760782d81ab14b81406b5f72e2942c1039"
  ],
  [
    "teams.blueprint-planner",
    "teams.blueprint-planner@1.0.0#38665248662ce3407526af5a171d18e90c3534aa2367ee7ab69de861c8c43bfc"
  ]
]);
test('template changes require an explicit golden stamp review, including task-specialized work', () => {
  for (const id of ['runtime.frozen-input', 'runtime.final-convergence', 'council.workflow-work', 'council.workflow-review', 'council.discussion', 'teams.blueprint-planner', 'teams.blueprint-repair', 'llm.json-protocol'] as const) {
    assert.equal(registeredPrompt(id).promptVersion, frozenStamps.get(id));
  }
  const work = registeredWorkflowPrompt('financials');
  assert.ok(isPromptVersion(work.promptVersion));
  assert.equal(work.sha256, createHash('sha256').update(work.template).digest('hex'));
  assert.match(work.template, /Verify financial quality/);
  assert.notEqual(work.promptVersion, registeredWorkflowPrompt('valuation').promptVersion);
});
