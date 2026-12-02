'use strict';
const assert = require('node:assert/strict');
const { start } = require('./fixture-server.cjs');
const TOKEN = 'fictional-stream-smoke-token';
const TEAM = 'aaaaaa00-0000-4000-8000-000000000001';
const COMMISSION = '11111111-0000-4000-8000-000000000001';
const PREVIEW = '首字😀真实预览';
const SUFFIX = ' · 续传完成';
const FINAL = '最终研究结论：仅为本地浏览器验证。';
const PROGRESS = '已完成证据核对，正在整理公开结论。';
const at = '2026-12-02T00:00:00.000Z';
const frame = (event, data, id) => `${id ? `id: ${id}\r\n` : ''}event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
function session(id, complete) {
  return { id, title: 'Fictional streaming research', revision: 1, status: complete ? 'completed' : 'running',
    mode: 'single', stage: complete ? 'completed' : 'discussion', createdAt: at, updatedAt: at,
    members: [], memberStates: [], actualExecutors: [], unavailableMembers: [], reports: [], outcome: null,
    messages: [{ id: id + '-question', role: 'user', memberName: 'User', content: '浏览器流式验证', revision: 1, createdAt: at },
      ...(complete ? [{ id: id + '-final', role: 'researcher', memberId: 'member', memberName: 'Fixture researcher', content: FINAL, revision: 1, createdAt: at }] : [])] };
}
function commission(complete) {
  return { id: COMMISSION, teamId: TEAM, accountId: 'fixture-account', bindingId: 'fixture-binding', bindingRevision: 1,
    teamVersionId: 'fixture-version', scopeRevision: 1, commissionRevision: 1, state: complete ? 'completed' : 'running',
    sessionId: 'team-session', cycleId: 'fixture-cycle', members: [], links: [], decisions: [], inputSnapshot: {},
    plan: { objective: 'Fictional live commission', leadRoleId: 'member', deadlineAt: '2099-01-01T00:00:00Z',
      dataCutoffAt: at, work: [{ workKey: 'summary', roleId: 'member', objective: 'Fictional summary' }] },
    budgetLimit: { callLimit: 10, ceiling: { amount: '1', currency: 'USD' } }, budgetLimitRevision: 1,
    cost: { confirmed: { amount: '0', currency: 'USD' }, reserved: { amount: '0', currency: 'USD' }, externalUsageUnknown: false, unknownAttemptIds: [] },
    tasks: complete ? [{ id: 'fixture-task', key: 'summary', memberId: 'member', workKey: 'summary', state: 'accepted',
      attempts: [], acceptedAttemptId: null, delivery: { conclusion: FINAL, evidenceIds: [], asOf: at.slice(0, 10), currency: null,
        units: 'fixture', assumptions: [], gaps: [], response: { thesis: 'Local fixture delivery' } } }] : [],
    createdAt: at, updatedAt: at, completedAt: complete ? at : null };
}
async function createStreamingFixture(options = {}) {
  const states = new Map(['research-session', 'team-session'].map(id => [id, { id, requests: [], complete: false, response: null }]));
  const dispatches = [], commands = [], authFailures = [], connections = new Set();
  const json = (res, value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  const fixture = await start({ ...options, port: 0, onApiRequest: async (req, res, url, body) => {
    const pathname = url.pathname;
    if (req.method !== 'GET') commands.push({ method: req.method, path: pathname });
    if (pathname === '/api/auth/mode') { json(res, { mode: 'account' }); return true; }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      authFailures.push(pathname); json(res, { error: { code: 'AUTH_REQUIRED' } }, 401); return true;
    }
    if (pathname === '/api/auth/me') { json(res, { id: 'fixture-owner', username: 'fixture', displayName: 'Fictional owner' }); return true; }
    const match = pathname.match(/^\/api\/research-conversations\/([^/]+)(\/events)?$/u);
    if (match && states.has(match[1])) {
      const state = states.get(match[1]);
      if (!match[2]) { json(res, session(state.id, state.complete)); return true; }
      state.requests.push({ cursor: req.headers['last-event-id'], authenticated: true }); state.response = res;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' }); res.flushHeaders();
      if (state.requests.length === 1) {
        res.write(frame('snapshot', session(state.id, false)));
        const payload = Buffer.from(frame('text_delta', { revision: 1, streamId: state.id, memberId: 'member', text: PREVIEW, provisional: true }, '1'));
        const offset = payload.indexOf(Buffer.from('首'));
        // Separate HTTP writes split a real three-byte character AND the final CRLF.
        res.write(payload.subarray(0, offset + 1));
        await new Promise(resolve => setTimeout(resolve, 30));
        res.write(payload.subarray(offset + 1, payload.length - 1));
        await new Promise(resolve => setTimeout(resolve, 30)); res.write(payload.subarray(-1));
      } else {
        assert.equal(req.headers['last-event-id'], '1', 'reconnect must preserve committed cursor');
        res.write(frame('text_delta', { revision: 1, streamId: state.id, memberId: 'member', text: PREVIEW, provisional: true }, '1'));
        res.write(frame('progress', { revision: 1, status: 'running', summary: PROGRESS }, '2'));
        res.write(frame('text_delta', { revision: 1, streamId: state.id, memberId: 'member', text: SUFFIX, provisional: true }, '3'));
      }
      return true;
    }
    if (pathname === '/api/research-conversations' && req.method === 'POST') {
      dispatches.push(body); json(res, session('research-session', false)); return true;
    }
    if (pathname === '/api/research-conversations') { json(res, { items: dispatches.length ? [session('research-session', states.get('research-session').complete)] : [] }); return true; }
    if (pathname === '/api/research-runtime') { json(res, []); return true; }
    if (pathname === `/api/teams/${TEAM}/commissions`) { json(res, { items: [commission(states.get('team-session').complete)], nextCursor: null }); return true; }
    if (pathname === `/api/teams/${TEAM}/commissions/${COMMISSION}`) { json(res, commission(states.get('team-session').complete)); return true; }
    if (req.method !== 'GET') { throw new Error('Unexpected fixture command: ' + req.method + ' ' + pathname); }
    return false;
  } });
  fixture.server.on('connection', socket => { connections.add(socket); socket.on('close', () => connections.delete(socket)); });
  return { ...fixture, states, dispatches, commands, authFailures,
    disconnect(id) { states.get(id).response.destroy(); },
    complete(id) { const state = states.get(id); state.complete = true;
      state.response.write(frame('reset', { streamId: id, revision: 1 }, '4'));
      state.response.end(frame('snapshot', session(id, true))); },
    async close() { for (const socket of connections) socket.destroy(); await new Promise(resolve => fixture.server.close(resolve)); },
  };
}
module.exports = { createStreamingFixture, TOKEN, TEAM, COMMISSION, PREVIEW, SUFFIX, FINAL, PROGRESS };
