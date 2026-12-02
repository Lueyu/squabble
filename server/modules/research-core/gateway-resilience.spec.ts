import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { GatewayCircuitOpen, GatewayResilience, isPreConnectFailure, parseRetryAfterMs, retryDelayMs, sleepWithAbort } from './gateway-resilience';
import { gatewayCancellation } from './gateway-cancellation';
import { httpGatewayCancellation } from './gateway-http-cancellation';

const limits = { concurrency: 1, burst: 1, requestsPerSecond: 1000, failureThreshold: 2, cooldownMs: 10 };

test('provider semaphore, token bucket, idempotent release and cancelled wait', async () => {
  const gateway = new GatewayResilience(limits);
  const first = await gateway.acquire('one');
  let entered = false;
  const second = gateway.acquire('one').then(lease => { entered = true; return lease; });
  const independent = await gateway.acquire('two');
  independent.finish('success');
  await sleepWithAbort(8);
  assert.equal(entered, false);
  const abort = new AbortController();
  const cancelled = gateway.acquire('one', abort.signal);
  abort.abort();
  await assert.rejects(cancelled);
  first.finish('success'); first.finish('failure');
  (await second).finish('success');
  (await gateway.acquire('one')).finish('success');
});

test('token refill limits successive calls even with free concurrency', async () => {
  const gateway = new GatewayResilience({ ...limits, requestsPerSecond: 40 });
  (await gateway.acquire('limited')).finish('success');
  const started = performance.now();
  (await gateway.acquire('limited')).finish('success');
  assert.ok(performance.now() - started >= 18);
});

test('closed/open/half-open allows one probe and recovers only on success', async () => {
  let now = 100;
  const gateway = new GatewayResilience({ ...limits, burst: 20 }, () => now);
  (await gateway.acquire('one')).finish('failure');
  (await gateway.acquire('one')).finish('failure');
  await assert.rejects(gateway.acquire('one'), GatewayCircuitOpen);
  now += 11;
  const probe = await gateway.acquire('one');
  await assert.rejects(gateway.acquire('one'), GatewayCircuitOpen);
  probe.finish('failure');
  await assert.rejects(gateway.acquire('one'), GatewayCircuitOpen);
  now += 11;
  (await gateway.acquire('one')).finish('success');
  (await gateway.acquire('one')).finish('success');
});

test('Retry-After seconds and dates are lower bounds; full jitter stays bounded', () => {
  assert.equal(parseRetryAfterMs('12'), 12000);
  assert.equal(parseRetryAfterMs('Wed, 02 Dec 2026 01:00:10 GMT', Date.parse('2026-12-02T01:00:00Z')), 10000);
  assert.equal(parseRetryAfterMs('nonsense'), undefined);
  assert.equal(retryDelayMs(2, undefined, 250, () => 0), 0);
  assert.equal(retryDelayMs(2, undefined, 250, () => 0.999), 999);
  assert.equal(retryDelayMs(1, 12000, 250, () => 0.5), 12000);
  assert.equal(isPreConnectFailure({ code: 'ENOTFOUND' }), true);
  for (const code of ['ETIMEDOUT', 'ECONNABORTED', 'ECONNRESET', 'EPIPE', 'ERR_CANCELED']) assert.equal(isPreConnectFailure({ code }), false);
});

test('backoff and ongoing serialized guard polling observe cancellation', async () => {
  const abort = new AbortController();
  const sleep = sleepWithAbort(10000, abort.signal);
  abort.abort(); await assert.rejects(sleep);
  let active = true;
  const cancellation = gatewayCancellation(undefined, async () => active, 2);
  cancellation.start();
  await cancellation.check();
  active = false;
  await sleepWithAbort(12);
  assert.equal(cancellation.signal.aborted, true);
  cancellation.dispose();
});

test('HTTP cancellation ignores ordinary body completion, observes response disconnect, cleans listeners', () => {
  const request = Object.assign(new EventEmitter(), { res: Object.assign(new EventEmitter(), { writableEnded: false }) });
  const cancellation = httpGatewayCancellation(request as never);
  request.emit('close');
  assert.equal(cancellation.signal.aborted, false);
  request.res.emit('close');
  assert.equal(cancellation.signal.aborted, true);
  cancellation.dispose();
  assert.equal(request.listenerCount('aborted'), 0);
  assert.equal(request.res.listenerCount('close'), 0);
});

test('Retry-After above Node timer range never wakes early and remains abortable', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const timers = t.mock.method(globalThis, 'setTimeout');
  const maximum = 2_147_483_647;
  let completed = false;
  const wait = sleepWithAbort(maximum + 100, undefined, Date.now).then(() => { completed = true; });
  assert.equal(timers.mock.calls[0].arguments[1], maximum, 'never hand Node an overflowing timeout');
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(completed, false);
  t.mock.timers.tick(maximum - 1);
  await Promise.resolve();
  assert.equal(completed, false);
  assert.equal(timers.mock.calls[1].arguments[1], 100, 'retain the remaining delay after the first chunk');
  t.mock.timers.tick(99);
  await Promise.resolve();
  assert.equal(completed, false);
  t.mock.timers.tick(1);
  await wait;
  assert.equal(completed, true);
  const controller = new AbortController();
  const cancelled = sleepWithAbort(maximum + 100, controller.signal, Date.now);
  controller.abort(new Error('cancel long Retry-After'));
  await assert.rejects(cancelled, /cancel long Retry-After/);
});

test('full concurrency with available tokens waits 50ms instead of polling at 1ms', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const timers = t.mock.method(globalThis, 'setTimeout');
  const gateway = new GatewayResilience({ ...limits, burst: 20 }, Date.now);
  const first = await gateway.acquire('busy');
  let entered = false;
  const second = gateway.acquire('busy').then(lease => { entered = true; return lease; });
  assert.equal(timers.mock.calls[0].arguments[1], 50);
  first.finish('success');
  t.mock.timers.tick(49);
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  assert.equal(entered, false);
  t.mock.timers.tick(1);
  (await second).finish('success');
  assert.equal(entered, true);
});
