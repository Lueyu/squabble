const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
function load(http) {
  const exports = {};
  const source = fs.readFileSync(path.join(__dirname, '../api/research-stream.ts'), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, TextDecoder, require: name => { assert.equal(name, './http'); return { default: http }; } });
  return exports;
}
test('client parser handles one-byte CRLF/UTF8 splits and exact cursor/data, ignores heartbeat', () => {
  const { ResearchSseParser } = load({}); const seen = [];
  const parser = new ResearchSseParser(frame => seen.push(frame));
  const data = ': heartbeat\r\n\r\nid: 9007199254740993\r\nevent: text_delta\r\ndata: {"text":"中文😀"}\r\n\r\n';
  for (const byte of new TextEncoder().encode(data)) parser.push(Uint8Array.of(byte));
  assert.equal(seen.length, 1); assert.equal(seen[0].id, '9007199254740993');
  assert.equal(seen[0].event, 'text_delta'); assert.equal(JSON.parse(seen[0].data).text, '中文😀');
});
test('subscription uses shared authenticated HTTP client, fetch streaming and Last-Event-ID; never posts a model request', async () => {
  const abort = new AbortController(), calls = [], seen = [];
  const { readResearchStream } = load({ get: async (url, config) => {
    calls.push({ url, config });
    return { data: new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('id: 3\nevent: progress\ndata: {}\n\n'));
      controller.close();
    } }) };
  } });
  await readResearchStream('fixture/session', '2', abort.signal, frame => seen.push(frame));
  assert.equal(calls[0].url, '/api/research-conversations/fixture%2Fsession/events');
  assert.equal(calls[0].config.headers['Last-Event-ID'], '2'); assert.equal(calls[0].config.adapter, 'fetch');
  assert.equal(calls[0].config.signal, abort.signal); assert.equal(seen[0].id, '3');
  assert.equal(calls.length, 1);
});


test('real React hook renders first public text before completion, resumes cursor without duplication, clears terminal and stale-session previews', async () => {
  const { JSDOM } = require('jsdom');
  const React = require('react');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/research' });
  global.window = dom.window; global.document = dom.window.document;
  Object.defineProperty(global, 'navigator', { configurable: true, value: dom.window.navigator });
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = require('react-dom/client');
  const exports = {}, connections = [], updates = [];
  let cached = { id: 'fixture', revision: 1, status: 'running', messages: [] };
  const queryClient = { getQueryData: () => cached, setQueryData: (_key, snapshot) => { cached = snapshot; updates.push(snapshot); }, invalidateQueries() {} };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../features/research-workspace/use-research-stream.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, AbortController, setTimeout, clearTimeout, require(name) {
    if (name === 'react') return React;
    if (name === '@tanstack/react-query') return { useQueryClient: () => queryClient };
    if (name === 'zod') return require('zod');
    if (name === '@/api/research-stream') return { readResearchStream: (id, cursor, signal, emit) => new Promise((resolve, reject) => {
      connections.push({ id, cursor, signal, emit, resolve, reject });
      signal.addEventListener('abort', resolve, { once: true });
    }) };
    throw new Error(name);
  } });
  function Host({ id = 'fixture', active = true }) {
    const previews = exports.useResearchStream(id, active);
    return React.createElement('p', null, Object.values(previews).map(item => item.text).join(''));
  }
  const root = createRoot(document.getElementById('root'));
  const frame = (id, text, revision = 1) => ({ id, event: 'text_delta', data: JSON.stringify({ revision, streamId: 'stream', memberId: 'member', text, provisional: true }) });
  try {
    await React.act(async () => { root.render(React.createElement(Host)); });
    await React.act(async () => { connections[0].emit(frame('1', '<img src=x>first')); });
    assert.equal(document.querySelector('p').textContent, '<img src=x>first'); assert.equal(document.querySelector('img'), null);
    await React.act(async () => { connections[0].reject(new Error('fixture disconnected')); await new Promise(resolve => setTimeout(resolve, 300)); });
    assert.equal(connections[1].cursor, '1');
    await React.act(async () => { connections[1].emit(frame('1', 'DUPLICATE')); connections[1].emit(frame('2', 'last')); });
    assert.equal(document.querySelector('p').textContent, '<img src=x>firstlast');
    await React.act(async () => { connections[1].emit({ event: 'reset', data: JSON.stringify({ cursor: '0', reason: 'replay_gap' }) }); connections[1].emit(frame('1', 'restored after reset')); });
    assert.equal(document.querySelector('p').textContent, 'restored after reset', 'explicit cursor compensation permits replayed lower IDs after clearing stale previews');
    await React.act(async () => { connections[1].emit({ event: 'snapshot', data: JSON.stringify({ id: 'fixture', revision: 1, status: 'completed', messages: [] }) }); connections[1].resolve(); });
    assert.equal(document.querySelector('p').textContent, ''); assert.equal(updates.at(-1).status, 'completed');
    await React.act(async () => { root.render(React.createElement(Host, { id: 'new-session' })); });
    await React.act(async () => { connections[1].emit(frame('3', 'STALE')); });
    assert.equal(document.querySelector('p').textContent, '', 'aborted session callbacks cannot populate a different conversation');
  } finally { await React.act(async () => root.unmount()); dom.window.close(); }
});
