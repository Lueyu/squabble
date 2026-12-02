'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createStreamingFixture, TOKEN } = require('./research-streaming-fixture.cjs');

test('stream fixture requires mocked authentication and an explicit POST before research dispatch', async t => {
  const fixture = await createStreamingFixture();
  t.after(() => fixture.close());
  const mode = await (await fetch(fixture.url + '/api/auth/mode')).json();
  assert.equal(mode.mode, 'account');
  const denied = await fetch(fixture.url + '/api/research-conversations/research-session/events');
  assert.equal(denied.status, 401); assert.equal(fixture.dispatches.length, 0);
  const profile = await (await fetch(fixture.url + '/api/auth/me', { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  assert.equal(profile.id, 'fixture-owner'); assert.equal(fixture.dispatches.length, 0);
  const accepted = await fetch(fixture.url + '/api/research-conversations', { method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'fictional question' }) });
  assert.equal(accepted.status, 200); assert.equal(fixture.dispatches.length, 1);
});
