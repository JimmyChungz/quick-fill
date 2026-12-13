import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const build = resolve(import.meta.dirname, '../../.build/extension');
const id = 'neilinbkkjgcnflgamepebchiapfcibm';
const fixture = `<!doctype html><meta charset="utf-8">
<form onsubmit="event.preventDefault()">
  <input autocomplete="username" value="synthetic-user">
  <input type="password" autocomplete="current-password" value="synthetic-password">
  <button type="button" onclick="this.form.requestSubmit()">Continue</button>
</form>`;

async function until(read) {
  const end = Date.now() + 8000;
  do {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < end);
  throw Error('Timed out waiting for the synthetic login operation');
}

// Inspect only the close control in the disposable Chromium context. Keep
// the production shadow root closed and interact through the actual mouse.
async function closeBanner(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const nodeId = await until(async () => {
      const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
      function find(node) {
        if (node.nodeName === 'BUTTON' && node.attributes?.includes('close')) return node.nodeId;
        for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
          const found = find(child);
          if (found) return found;
        }
      }
      return find(root);
    });
    const { model: { content: q } } = await cdp.send('DOM.getBoxModel', { nodeId });
    await page.mouse.click((q[0] + q[4]) / 2, (q[1] + q[5]) / 2);
  } finally { await cdp.detach(); }
}

test('one click plus requestSubmit creates one prompt; close allows the next identical attempt', { timeout: 45000 }, async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(fixture);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let context;
  try {
    context = await chromium.launchPersistentContext('', {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${build}`, `--load-extension=${build}`],
    });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    assert.equal(new URL(worker.url()).hostname, id);
    const diagnostics = await context.newPage();
    await diagnostics.goto(`chrome-extension://${id}/diagnostics.html`);
    await diagnostics.evaluate(() => chrome.runtime.sendMessage({ type: 'qf.trace_set', enabled: true }));
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/login`);
    const state = () => worker.evaluate(async () => {
      const keys = ['qf.pending.v2', 'qf.capture-permits', 'qf.receipts'];
      const data = await chrome.storage.session.get(keys);
      return {
        counts: keys.map(key => Object.keys(data[key] ?? {}).length),
        alarm: !!await chrome.alarms.get('qf.pending:cleanup'),
      };
    });
    for (const attempt of [1, 2]) {
      await page.getByRole('button', { name: 'Continue' }).click();
      await closeBanner(page);
      await until(async () => (await state()).counts[2] === attempt);
      assert.deepEqual(await state(), { counts: [0, 0, attempt], alarm: true });
      const puts = await diagnostics.evaluate(async () => {
        const { events } = await chrome.runtime.sendMessage({ type: 'qf.trace_read' });
        return events.filter(event => event.event === 'pending_put_sent').length;
      });
      assert.equal(puts, attempt);
    }
    await page.close();
    await until(async () => !(await state()).alarm);
    assert.deepEqual(await state(), { counts: [0, 0, 0], alarm: false });
  } finally {
    await context?.close();
    server.close();
  }
});
