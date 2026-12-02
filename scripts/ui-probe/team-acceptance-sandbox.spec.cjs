const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sandboxUrl } = require('../team-acceptance/sandbox.cjs');

test('team acceptance accepts an explicit loopback test database across local and CI ports', () => {
  for (const port of [5432, 55450, 55491]) {
    const url = `postgres://postgres:test-only@127.0.0.1:${port}/squabble_test`;
    assert.equal(sandboxUrl(url).href, url);
  }
  assert.equal(sandboxUrl('postgres://postgres:test-only@127.0.0.1/squabble_test').port, '');
});

test('team acceptance rejects non-test, remote and parameterized database targets', () => {
  for (const url of [undefined, 'postgres://postgres:pw@127.0.0.1/production',
    'postgres://postgres:pw@db.example/test', 'postgres://postgres:pw@127.0.0.1/test?search_path=public',
    'postgres://postgres:pw@127.0.0.1/test#public', 'https://127.0.0.1/test']) {
    assert.throws(() => sandboxUrl(url));
  }
});
