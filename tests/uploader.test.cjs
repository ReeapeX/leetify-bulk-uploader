const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });
const row = '<a href="https://www.faceit.com/en/cs2/room/demo?leetifyExtension=importAndClose">Upload Demo</a>';
const url = 'https://leetify.com/app/matches';

async function setup(t, html = '', cfg = {}, storage = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => route.request().url() === url
    ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<body>' + html + '</body>' }) : route.abort());
  await page.clock.install({ time: new Date('2026-11-18T12:00:00') });
  await page.clock.pauseAt(new Date('2026-11-18T12:01:00'));
  await page.addInitScript(({ cfg, storage }) => {
    window.store = { cfg: { v3: true, autoRange: false, ...cfg }, tourDone: true, ...storage };
    window.tabs = [];
    window.unsafeWindow = window;
    window.Worker = undefined; // Test the documented main-thread timer fallback.
    window.GM_getValue = (k, d) => structuredClone(store[k] ?? d);
    window.GM_setValue = (k, v) => { store[k] = structuredClone(v); };
    window.GM_addValueChangeListener = window.GM_notification = window.GM_registerMenuCommand = () => {};
    window.GM_openInTab = url => {
      const tab = { url, closed: false, close() { this.closed = true; this.onclose?.(); } };
      tabs.push(tab);
      return tab;
    };
  }, { cfg, storage });
  await page.addInitScript({ path: path.resolve(__dirname, '../leetify-bulk-uploader.user.js') });
  await page.goto(url);
  return page;
}
const press = (p, name) => p.locator('#ldu-' + name).click({ timeout: 1800 });
const opened = p => p.evaluate(() => tabs.length);
test('First installation accepts the first Start click and keeps help accessible', async t => {
  const p = await setup(t, row, {}, { tourDone: false });
  await press(p, 'start');
  assert.equal(await p.locator('#ldu-stop').isEnabled(), true);
  await press(p, 'stop');
  await press(p, 'help');
  await press(p, 'tskip');
  assert.equal(await p.locator('#ldu-tour').count(), 0);
});
test('Current view waits for asynchronously mounted matches', async t => {
  const p = await setup(t);
  await press(p, 'start');
  await p.clock.runFor(2500);
  await p.evaluate(row => document.body.insertAdjacentHTML('afterbegin', row), row);
  await p.clock.runFor(2000);
  assert.equal(await opened(p), 1);
});
test('Autopilot accepts a delayed date field with an en dash', async t => {
  const p = await setup(t, '', { autoRange: true, daysBack: 1 });
  await press(p, 'start');
  await p.clock.runFor(2500);
  await p.evaluate(row => document.body.insertAdjacentHTML('afterbegin',
    '<input value="2026-11-18 – 2026-11-18">' + row), row);
  await p.clock.runFor(12000);
  assert.equal(await opened(p), 1);
});
test('Disabled upload controls are excluded from scans', async t => {
  const p = await setup(t, '<button disabled><span>Upload Demo</span></button>');
  await press(p, 'scan');
  assert.match(await p.locator('#ldu-log').innerText(), /Scan: 0/);
});
test('Pause, resume and one-demo limit work through the panel', async t => {
  const p = await setup(t, row + row.replace('/demo?', '/demo2?'));
  await press(p, 'test');
  await press(p, 'pause');
  await p.clock.runFor(4000);
  assert.equal(await opened(p), 0);
  await press(p, 'pause');
  await p.clock.runFor(3000);
  assert.equal(await opened(p), 1);
  await p.evaluate(() => tabs[0].close());
  await p.clock.runFor(25000);
  assert.equal(await opened(p), 1);
  assert.equal(await p.locator('#ldu-start').isEnabled(), true);
});
test('Another active tab owns its run lock', async t => {
  const p = await setup(t, row);
  await p.evaluate(() => { store.lock = { id: 'other', t: Date.now() }; });
  await press(p, 'start');
  assert.match(await p.locator('#ldu-log').innerText(), /anderen Leetify-Tab/);
  assert.equal(await p.locator('#ldu-stop').isEnabled(), false);
});
test('A late lookup failure after Stop does not record a failed upload', async t => {
  const p = await setup(t, '<table><tr><td><a href="/app/match-details/m">Match</a></td><td class="__faceit-to-leetify"><button>Upload Demo</button></td></tr></table>');
  await p.evaluate(() => { window.fetch = () => new Promise((_, reject) => { window.failLookup = reject; }); });
  await press(p, 'start');
  await p.clock.runFor(2500);
  await press(p, 'stop');
  await p.evaluate(() => failLookup(new Error('delayed error')));
  assert.equal(await p.evaluate(() => store.hist?.['L:m']?.s), undefined);
});
test('Missing API configuration and empty list show actionable feedback', async t => {
  const p = await setup(t);
  await press(p, 'ai-api');
  await press(p, 'ai');
  const log = await p.locator('#ldu-log').innerText();
  assert.match(log, /fehlt deine Steam64-ID/);
  assert.match(log, /Keine Match-Zeilen/);
});
test('Stop during calendar startup cancels delayed picker clicks', async t => {
  const p = await setup(t, '<input id="range" value="2026-10-01 - 2026-10-02">', { autoRange: true });
  await p.evaluate(() => {
    window.clicks = 0;
    document.querySelector('#range').onclick = () => clicks++;
  });
  await press(p, 'start');
  await p.clock.runFor(2500);
  assert.equal(await p.evaluate(() => clicks), 1);
  await press(p, 'stop');
  await p.clock.runFor(12000);
  assert.equal(await p.evaluate(() => clicks), 1);
});
test('A timeout closes the tab, records failure and pauses at the configured limit', async t => {
  const p = await setup(t, row, { timeoutSec: 30, maxFails: 1 });
  await press(p, 'start');
  await p.clock.runFor(35000);
  assert.equal(await p.evaluate(() => tabs[0].closed), true);
  assert.match(await p.locator('#ldu-log').innerText(), /Auto-Pause/);
  assert.equal(await p.evaluate(() => Object.values(store.hist)[0].s), 'timeout');
});
test('A stopped run drains before another one-demo test can start', async t => {
  const p = await setup(t, row);
  await press(p, 'start');
  await p.clock.runFor(2500);
  await press(p, 'stop');
  assert.equal(await p.locator('#ldu-test').isDisabled(), true);
  await p.evaluate(() => tabs[0].close());
  await p.clock.runFor(2000);
  assert.equal(await p.locator('#ldu-test').isEnabled(), true);
});
test('Current view discards cached links from a previous scan', async t => {
  const p = await setup(t, '<main>' + row + '</main>');
  await press(p, 'scan');
  await p.evaluate(row => { document.querySelector('main').innerHTML = row; }, row.replace('/demo?', '/new?'));
  await press(p, 'test');
  await p.clock.runFor(2500);
  assert.match(await p.evaluate(() => tabs[0].url), /new\?/);
});
test('List export reads scores without spaces and reports a denied clipboard write', async t => {
  const html = '<table><thead><tr>' + ['Map','Datum','Score','Kills','Deaths','K/D','ADR','Rating'].map(h => '<th>'+h+'</th>').join('') +
    '</tr></thead><tbody><tr>' + ['Mirage','2026-11-18','13:8','18','12','1.5','78','0.02'].map(v => '<td>'+v+'</td>').join('') + '</tr></tbody></table>';
  const p = await setup(t, html);
  await p.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw Error(); } } });
    document.execCommand = () => false;
  });
  await press(p, 'ai');
  const modal = p.locator('#ldu-ai-modal');
  assert.equal(await modal.count(), 1);
  assert.match(await modal.locator('textarea').inputValue(), /Mirage/);
  assert.match(await p.locator('#ldu-ai-copy').innerText(), /manuell/i);
  await press(p, 'ai-close');
  assert.equal(await modal.count(), 0);
});
test('API export handles a malformed matches payload and a rate limit', async t => {
  const p = await setup(t, '', {}, { ai: { steam: '76561198000000000' } });
  await p.evaluate(() => { window.GM_xmlhttpRequest = req => req.onload({ status: 200, responseText: '{"matches":{}}' }); });
  await press(p, 'ai-api');
  assert.match(await p.locator('#ldu-log').innerText(), /Format/);
  await p.evaluate(() => { window.GM_xmlhttpRequest = req => req.onload({ status: 429 }); });
  await press(p, 'ai-api');
  assert.match(await p.locator('#ldu-log').innerText(), /429.*Rate-Limit/);
});
test('API export skips invalid match rows and preserves valid player stats', async t => {
  const steam = '76561198000000000';
  const p = await setup(t, '', {}, { ai: { steam } });
  await p.evaluate(steam => {
    window.GM_xmlhttpRequest = req => req.onload({ status: 200, responseText: JSON.stringify(
      req.url.includes('/matches?') ? [null, { stats: {} }, { map_name: 'de_nuke', finished_at: '2026-11-18',
        stats: [null, { steam64_id: steam, rounds_won: 13, rounds_lost: 6, total_kills: 20 }] }] : {}) });
  }, steam);
  await press(p, 'ai-api');
  assert.equal(await p.locator('#ldu-ai-modal').count(), 1);
  assert.match(await p.locator('#ldu-ai-modal textarea').inputValue(), /nuke.*13 : 6/);
});
test('Empty API result keeps player configuration out of the downloaded report', async t => {
  const ai = { steam: '76561198000000000', key: 'secret-test-key', profile: 'private-profile' };
  const p = await setup(t, '', {}, { ai });
  await p.evaluate(() => { window.GM_xmlhttpRequest = req => req.onload({ status: 200, responseText: '[]' }); });
  await press(p, 'ai-api');
  await p.evaluate(() => {
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => { window.reportText = blob.text(); return create(blob); };
  });
  await press(p, 'report');
  const report = await p.evaluate(() => window.reportText);
  assert.match(report, /BERICHT/);
  for (const secret of Object.values(ai)) assert.equal(report.includes(secret), false);
});
for (const scenario of [
  { name: 'March picker applies the requested day and reads the resulting en-dash range', now: '2027-03-18', days: 1, expected: '2027-03-18 – 2027-03-18', header: 'March 2027' },
  { name: 'Autopilot opens a demo when Apply silently shortens today to yesterday', now: '2026-11-27', days: 7, expected: '2026-11-21 – 2026-11-26', header: 'November 2026', shorten: true },
  { name: 'Two linked calendars navigate back using the outer previous arrow', now: '2026-11-27', days: 7, expected: '2026-11-21 – 2026-11-27', header: 'November 2026', linked: true },
]) test(scenario.name, async t => {
  const p = await setup(t, '<input id="range" value="2026-03-01 – 2026-03-08">', { autoRange: true, daysBack: scenario.days });
  await p.clock.setSystemTime(new Date(scenario.now + 'T12:01:00'));
  await p.evaluate(({ row, scenario }) => {
    const field = document.querySelector('#range');
    field.onclick = () => {
      if (document.querySelector('#picker')) return;
      const picker = document.createElement('section');
      picker.id = 'picker';
      picker.innerHTML = '<table><thead><tr><th>' + scenario.header + '</th></tr></thead><tbody><tr>' +
        Array.from({ length: 31 }, (_, i) => '<td>' + (i + 1) + '</td>').join('') +
        '</tr></tbody></table><button>Apply</button>';
      if (scenario.linked) {
        const left = picker.querySelector('table');
        const right = left.cloneNode(true);
        left.after(right);
        left.querySelector('th').textContent = 'December 2026';
        right.querySelector('th').textContent = 'January 2027';
        left.querySelector('th').insertAdjacentHTML('beforebegin', '<th class="prev">←</th>');
        right.querySelector('th').insertAdjacentHTML('beforebegin', '<th></th>');
        left.querySelector('.prev').onclick = () => {
          left.querySelector('th:last-child').textContent = 'November 2026';
          right.querySelector('th:last-child').textContent = 'December 2026';
        };
      }
      document.body.prepend(picker);
      const selected = [];
      picker.querySelectorAll('td').forEach(cell => { cell.onclick = () => selected.push(cell.textContent); });
      picker.querySelector('button').onclick = () => {
        if (scenario.shorten) selected[1] = String(Number(selected[1]) - 1);
        field.value = selected.map(d => scenario.now.slice(0, 8) + d.padStart(2, '0')).join(' – ');
        picker.remove();
        document.body.insertAdjacentHTML('afterbegin', row);
      };
    };
  }, { row, scenario });
  await press(p, 'test');
  await p.clock.runFor(18000);
  assert.equal(await p.locator('#range').inputValue(), scenario.expected);
  assert.equal(await opened(p), 1);
});
