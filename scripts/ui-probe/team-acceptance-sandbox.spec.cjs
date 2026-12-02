const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sandboxUrl } = require('../team-acceptance/sandbox.cjs');

test('team acceptance accepts the CI fixture and the dedicated local test cluster', () => {
  for (const target of ['55491/squ_acceptance_test', '55450/squabble_w2_test', '55450/test']) {
    const url = `postgres://postgres:test-only@127.0.0.1:${target}`;
    assert.equal(sandboxUrl(url).href, url);
  }
});

test('team acceptance rejects non-test, remote and parameterized database targets', () => {
  for (const url of [undefined, 'postgres://postgres:pw@127.0.0.1/squabble_test',
    'postgres://postgres:pw@127.0.0.1:5432/squabble_test', 'postgres://postgres:pw@127.0.0.1:5433/squabble_test',
    'postgres://postgres:pw@127.0.0.1:55491/other_test', 'postgres://postgres:pw@127.0.0.1:55450/contest',
    'postgres://postgres:pw@db.example:55450/test', 'postgres://postgres:pw@127.0.0.1:55450/test?search_path=public',
    'postgres://postgres:pw@127.0.0.1:55450/test#public', 'https://postgres:pw@127.0.0.1:55450/test']) {
    assert.throws(() => sandboxUrl(url));
  }
});
