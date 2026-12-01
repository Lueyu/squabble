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
import { EventEmitter } from 'node:events';
import {
  baseLoggerOptions,
  currentTraceId,
  loggerModuleParams,
  registerProcessErrorHandlers,
  registerTraceStore,
  resolveLogLevel,
  runWithTrace,
  shouldPrettyPrint,
  TRACE_HEADER,
  withTraceContext,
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

test('withTraceContext attaches trace_id without ClsService DI and yields to an active CLS scope', async () => {
  registerTraceStore(undefined);
  const { lines, stream } = sink();
  const logger = pino({ ...baseLoggerOptions({ LOG_LEVEL: 'info' }), name: 'scheduler' }, stream);

  assert.equal(currentTraceId(), undefined);
  await Promise.all([
    withTraceContext(async () => {
      logger.info('job-a-1');
      await Promise.resolve();
      assert.equal(currentTraceId(), 'bg-trace-a');
      logger.info('job-a-2');
    }, 'bg-trace-a'),
    withTraceContext(async () => {
      logger.info('job-b-1');
      await Promise.resolve();
      assert.equal(currentTraceId(), 'bg-trace-b');
      logger.info('job-b-2');
    }, 'bg-trace-b'),
  ]);
  assert.equal(currentTraceId(), undefined);

  const byMsg = new Map(lines.map(line => [line.msg, line.trace_id]));
  assert.equal(byMsg.get('job-a-1'), 'bg-trace-a');
  assert.equal(byMsg.get('job-a-2'), 'bg-trace-a');
  assert.equal(byMsg.get('job-b-1'), 'bg-trace-b');
  assert.equal(byMsg.get('job-b-2'), 'bg-trace-b');

  // When ClsService is registered and active, CLS takes precedence; outside CLS, fallback still works.
  const cls = ClsServiceManager.getClsService();
  registerTraceStore(cls);
  await withTraceContext(async () => {
    assert.equal(currentTraceId(), 'fallback-outer');
    await runWithTrace(cls, async () => {
      assert.equal(currentTraceId(), 'cls-inner');
    }, 'cls-inner');
    assert.equal(currentTraceId(), 'fallback-outer');
  }, 'fallback-outer');
});

test('registerProcessErrorHandlers logs fatal, flushes and exits(1) on unhandledRejection and uncaughtException', () => {
  const { lines, stream } = sink();
  const events: string[] = [];
  const rawLogger = pino({ ...baseLoggerOptions({ LOG_LEVEL: 'info' }), name: 'process' }, stream);
  const logger = {
    fatal(obj: unknown, msg?: string) {
      events.push('fatal');
      rawLogger.fatal(obj as object, msg);
    },
    flush() {
      events.push('flush');
      rawLogger.flush();
    },
  };
  const emitter = new EventEmitter();
  const exitCodes: Array<number | undefined> = [];
  const target = {
    on(event: 'unhandledRejection' | 'uncaughtException', listener: (...args: any[]) => void) {
      emitter.on(event, listener);
      return target;
    },
    exit(code?: number) {
      events.push(`exit:${code}`);
      exitCodes.push(code);
    },
  };

  registerProcessErrorHandlers(logger, target);

  emitter.emit('unhandledRejection', new Error('boom-rejection'));
  assert.deepEqual(events, ['fatal', 'flush', 'exit:1']);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 60);
  assert.equal(lines[0].msg, 'unhandled promise rejection');

  events.length = 0;
  emitter.emit('uncaughtException', new Error('boom-exception'));
  assert.deepEqual(events, ['fatal', 'flush', 'exit:1']);
  assert.deepEqual(exitCodes, [1, 1]);
  assert.equal(lines.length, 2);
  assert.equal(lines[1].level, 60);
  assert.equal(lines[1].msg, 'uncaught exception');
});
