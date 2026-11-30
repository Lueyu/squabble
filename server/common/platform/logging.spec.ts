/**
 * Structured logging contract (KNOWN_ISSUES F1).
 *
 * The log sink is where credentials leak and where a request loses its
 * identity, so these cases pin the two properties an operator relies on:
 * secrets never reach a line, and one request or background job produces one
 * trace id across all of its lines.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { ClsServiceManager } from 'nestjs-cls';
import {
  baseLoggerOptions,
  createLogger,
  loggerModuleParams,
  registerTraceStore,
  resolveLogLevel,
  runWithTrace,
  shouldPrettyPrint,
  TRACE_HEADER,
} from './logging';

/** Collects log lines as parsed JSON. */
function sink() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      callback();
    },
  });
  return { lines, stream };
}

test('a missing LOG_LEVEL defaults to info, and to silent under test', () => {
  assert.equal(resolveLogLevel({}), 'info');
  assert.equal(resolveLogLevel({ NODE_ENV: 'test' }), 'silent');
  // An explicit level always wins over the environment default.
  assert.equal(resolveLogLevel({ NODE_ENV: 'test', LOG_LEVEL: 'debug' }), 'debug');
});

test('only development prints human-readable lines, and LOG_PRETTY can turn it off', () => {
  assert.equal(shouldPrettyPrint({ NODE_ENV: 'development' }), true);
  assert.equal(shouldPrettyPrint({ NODE_ENV: 'development', LOG_PRETTY: 'false' }), false);
  // A self-hosted or CI run must stay machine-parseable.
  assert.equal(shouldPrettyPrint({ NODE_ENV: 'production' }), false);
});

test('credentials and tokens are redacted before a line is written', () => {
  const { lines, stream } = sink();
  const logger = pino({ ...baseLoggerOptions({ LOG_LEVEL: 'info' }), name: 'redaction' }, stream);
  logger.info({ password: 'hunter2', apiKey: 'sk-live-123', credential: 'user:pass', query: 'kept' }, 'login');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].password, '[redacted]');
  assert.equal(lines[0].apiKey, '[redacted]');
  assert.equal(lines[0].credential, '[redacted]');
  // Non-secret fields survive; redaction is not blanket suppression.
  assert.equal(lines[0].query, 'kept');
});

test('every line from one background job shares its trace id', async () => {
  const cls = ClsServiceManager.getClsService();
  registerTraceStore(cls);
  const { lines, stream } = sink();
  const logger = pino({ ...baseLoggerOptions({ LOG_LEVEL: 'info' }), name: 'job' }, stream);

  await runWithTrace(cls, async () => {
    logger.info('tick started');
    await Promise.resolve();
    logger.info('tick finished');
  }, 'trace-fixed-0001');

  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map(line => line.trace_id), ['trace-fixed-0001', 'trace-fixed-0001']);
  // A job without a trace still logs, just without the field.
  logger.info('outside any trace');
  assert.equal(lines[2].trace_id, undefined);
});

test('the request logger reuses a supplied id and mints one otherwise', () => {
  const params = loggerModuleParams({ LOG_LEVEL: 'info', NODE_ENV: 'production' });
  const genReqId = params.pinoHttp?.genReqId as (req: unknown, res: unknown) => string;
  assert.equal(typeof genReqId, 'function');

  const headers: Record<string, string> = {};
  const response = { setHeader: (name: string, value: string) => { headers[name] = value; } };
  const supplied = genReqId({ headers: { [TRACE_HEADER]: 'client-trace-1234' } }, response);
  assert.equal(supplied, 'client-trace-1234');
  // The client learns the id it must quote when reporting a failure.
  assert.equal(headers[TRACE_HEADER], 'client-trace-1234');

  // A short or malformed header is not trusted as an id.
  const minted = genReqId({ headers: { [TRACE_HEADER]: 'x' } }, response);
  assert.notEqual(minted, 'x');
  assert.match(minted, /^[0-9a-f-]{36}$/u);
});
