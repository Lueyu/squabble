/**
 * Inbound MCP authorization and validation (KNOWN_ISSUES A8).
 *
 * The regression this pins down: a read-only agent session used to be able to
 * call `import_holdings` and write real holdings, because only
 * `place_paper_order` checked `permission`. Argument validation was absent
 * altogether, and tool failures surfaced as JSON-RPC transport errors.
 *
 * These tests drive `McpService` directly with stubbed collaborators, so they
 * assert the gate itself rather than any downstream business rule.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpService } from './mcp.service';
import type { McpSessionContext } from './mcp.service';
import { WRITE_TOOLS } from './mcp.requests';

/** Build a service whose collaborators record whether they were reached. */
function serviceWithProbes() {
  const calls = { committed: 0, ordered: 0 };
  const importService = {
    commit: async () => {
      calls.committed += 1;
      return { imported: 1 };
    },
  };
  const paperTrading = {
    placeOrder: async () => {
      calls.ordered += 1;
      return { id: 'order-1', ticker: 'AAPL', side: 'buy', quantity: '1', status: 'filled', filledPrice: '10', reason: null };
    },
    getOverview: async () => {
      throw new Error('getOverview should not be reached in these cases');
    },
  };
  const db = { select: () => { throw new Error('unexpected query'); } };
  const service = new McpService(
    db as never,
    paperTrading as never,
    { getBatchQuotes: async () => [] } as never,
    importService as never,
  );
  return { service, calls };
}

function session(permission: McpSessionContext['permission']): McpSessionContext {
  return {
    sessionId: 'session-1',
    userId: 'user-1',
    name: 'readonly-probe',
    dailyLimitUsd: 500,
    permission,
    approvalMode: 'auto',
  };
}

test('a read-only session cannot import holdings', async () => {
  const { service, calls } = serviceWithProbes();
  await assert.rejects(
    service.callTool(session('read'), 'import_holdings', {
      rows: [{ ticker: 'AAPL', shares: 10 }],
    }),
    /read-only/,
  );
  assert.equal(calls.committed, 0, 'the import service must never be reached');
});

test('a read-only session cannot place a paper order', async () => {
  const { service, calls } = serviceWithProbes();
  await assert.rejects(
    service.callTool(session('read'), 'place_paper_order', {
      accountId: '3f1b7c2e-0000-4000-8000-000000000000',
      ticker: 'AAPL',
      side: 'buy',
      quantity: 1,
    }),
    /read-only/,
  );
  assert.equal(calls.ordered, 0, 'the order path must never be reached');
});

test('the authorization gate runs before argument validation', async () => {
  const { service } = serviceWithProbes();
  // Malformed arguments would fail validation; the permission error must win so
  // a caller cannot use validation messages to probe the write surface.
  await assert.rejects(
    service.callTool(session('read'), 'import_holdings', { rows: 'not-an-array' }),
    /read-only/,
  );
});

test('a trade session still gets validated arguments', async () => {
  const { service, calls } = serviceWithProbes();
  await assert.rejects(
    service.callTool(session('trade'), 'import_holdings', { rows: [] }),
    /Invalid arguments for import_holdings/,
  );
  assert.equal(calls.committed, 0, 'invalid rows never reach the import service');
});

test('unknown tools are rejected as bad requests, not dispatched', async () => {
  const { service } = serviceWithProbes();
  await assert.rejects(service.callTool(session('trade'), 'drop_database', {}), /未知工具/);
});

test('read-only sessions do not see the write tools at all', () => {
  const { service } = serviceWithProbes();
  const readOnly = service.getTools(session('read')).map((tool) => tool.name);
  const trading = service.getTools(session('trade')).map((tool) => tool.name);
  for (const name of WRITE_TOOLS) {
    assert.equal(readOnly.includes(name), false, `${name} must be hidden from a read-only session`);
    assert.equal(trading.includes(name), true, `${name} must be offered to a trading session`);
  }
});

test('advertised input schemas come from the validating schemas', () => {
  const { service } = serviceWithProbes();
  const tools = service.getTools(session('trade'));
  const order = tools.find((tool) => tool.name === 'place_paper_order');
  assert.ok(order, 'place_paper_order must be advertised');
  const schema = order.inputSchema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  // `idempotencyKey` only exists because the schema validates it; this is the
  // check that the advertised surface cannot drift from the enforced one.
  assert.ok(schema.properties?.idempotencyKey, 'the retry key must be advertised');
  assert.deepEqual(schema.required?.sort(), ['accountId', 'quantity', 'side', 'ticker']);
});
