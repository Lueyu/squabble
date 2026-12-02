'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { createStreamingFixture, TOKEN, TEAM, COMMISSION, PREVIEW, SUFFIX, FINAL, PROGRESS } = require('./research-streaming-fixture.cjs');

async function run(options = {}) {
  const output = path.resolve(options.output || 'output/playwright/research-streaming');
  fs.mkdirSync(output, { recursive: true });
  const fixture = await createStreamingFixture({ dist: options.dist });
  let browser;
  const errors = [], blocked = [], results = [];
  try {
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
    await context.addInitScript(token => { localStorage.setItem('sq-at', token); localStorage.setItem('sq-lang', 'zh-CN'); }, TOKEN);
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin !== fixture.url) { blocked.push(route.request().url()); return route.abort(); }
      return route.continue();
    });
    for (const scenario of ['research', 'team']) {
      const id = scenario === 'research' ? 'research-session' : 'team-session';
      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(fixture.url + (scenario === 'research' ? '/research' : `/teams/${TEAM}?panel=history&commissionId=${COMMISSION}`));
      if (scenario === 'research') {
        await page.getByPlaceholder('任何投资问题都可以直接问…').fill('浏览器流式验证');
        await page.getByRole('button', { name: '发送问题', exact: true }).click();
      }
      const preview = page.getByText(PREVIEW, { exact: true });
      await preview.waitFor({ state: 'visible' });
      const painted = await preview.evaluate(element => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const rect = element.getBoundingClientRect(); resolve({ text: element.textContent, width: rect.width, height: rect.height, inViewport: rect.top >= 0 && rect.bottom <= innerHeight, at: performance.now() });
      }))));
      assert.equal(painted.text, PREVIEW); assert.ok(painted.width > 0 && painted.height > 0 && painted.inViewport);
      assert.equal(fixture.states.get(id).complete, false, 'first painted text precedes completion');
      assert.equal(await page.getByText(FINAL, { exact: true }).count(), 0);
      await page.screenshot({ path: path.join(output, scenario + '-first-text.png'), fullPage: true });
      const commandsBefore = fixture.commands.length;
      fixture.disconnect(id);
      const deadline = Date.now() + 10_000;
      while (fixture.states.get(id).requests.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(fixture.states.get(id).requests.length, 2, 'one automatic reconnect');
      assert.equal(fixture.states.get(id).requests[1].cursor, '1');
      const resumed = page.getByText(PREVIEW + SUFFIX, { exact: true });
      await resumed.waitFor({ state: 'visible' });
      assert.equal(await resumed.count(), 1, 'replayed seq=1 must not duplicate the painted preview');
      if (scenario === 'team') await page.getByText(PROGRESS, { exact: true }).waitFor({ state: 'visible' });
      fixture.complete(id);
      const final = page.getByText(FINAL, { exact: true });
      await final.waitFor({ state: 'visible' });
      assert.equal(await final.count(), 1, 'canonical response is rendered once');
      assert.equal(await resumed.count(), 0, 'terminal preview is removed');
      assert.equal(fixture.commands.length, commandsBefore, 'reconnect and completion dispatch no extra POST');
      assert.equal(fixture.authFailures.length, 0, 'all mocked API/SSE requests are authenticated');
      await page.screenshot({ path: path.join(output, scenario + '-completed.png'), fullPage: true });
      results.push({ entry: new URL(page.url()).pathname, firstPaintBeforeCompletion: true, splitUtf8Text: painted.text,
        reconnectCursor: fixture.states.get(id).requests[1].cursor, canonicalCount: await final.count(), additionalDispatches: 0 });
      await page.close();
    }
    assert.equal(fixture.dispatches.length, 1, 'only the explicit question click dispatched research');
    assert.deepEqual(fixture.commands, [{ method: 'POST', path: '/api/research-conversations' }]);
    assert.deepEqual(errors, []); assert.deepEqual(blocked, []);
    const report = { fixtureOnly: true, mockedAuthentication: true, externalRequests: 0, results };
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
    return report;
  } finally { await browser?.close(); await fixture.close(); }
}
module.exports = { run };
if (require.main === module) {
  const args = process.argv.slice(2);
  const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  run({ dist: option('--dist'), output: option('--output') }).then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error); process.exitCode = 1; });
}
