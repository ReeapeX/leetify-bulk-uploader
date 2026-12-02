const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });
const row = '<a href="https://www.faceit.com/en/cs2/room/demo?leetifyExtension=importAndClose">Upload Demo</a>';
const url = 'https://leetify.com/app/matches';

async function setup(t, html = '', cfg = {}, storage = {}, { worker = false, entryUrl = url, timezoneId } = {}) {
  const page = await browser.newPage({ timezoneId });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => route.request().url() === entryUrl
    ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<body>' + html + '</body>' }) : route.abort());
  if (!worker) await page.clock.install({ time: new Date('2026-11-18T12:00:00') });
  if (!worker) await page.clock.pauseAt(new Date('2026-11-18T12:01:00'));
  await page.addInitScript(({ cfg, storage, worker }) => {
    window.store = { cfg: { v3: true, autoRange: false, ...cfg }, tourDone: true, ...storage };
    window.tabs = [];
    window.unsafeWindow = window;
    if (!worker) window.Worker = undefined; // Test the documented main-thread timer fallback.
    window.GM_getValue = (k, d) => structuredClone(store[k] ?? d);
    window.GM_setValue = (k, v) => { store[k] = structuredClone(v); };
    window.listeners = {};
    window.GM_addValueChangeListener = (k, fn) => { listeners[k] = fn; };
    window.GM_notification = window.GM_registerMenuCommand = () => {};
    window.GM_openInTab = url => {
      const tab = { url, closed: false, close() { this.closed = true; this.onclose?.(); } };
      tabs.push(tab);
      return tab;
    };
  }, { cfg, storage, worker });
  await page.addInitScript({ path: path.resolve(__dirname, '../leetify-bulk-uploader.user.js') });
  await page.goto(entryUrl);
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
function datedRow(id, date, source = 'FACEIT') {
  return '<tr><td>' + row.replace('/demo?', '/' + id + '?') + '</td><td>' + date + '</td><td>' + source + '</td></tr>';
}

async function installRecentPicker(page, { presetCap = null, customCap = null, unlockAfterStart = false, applyPreset = false, todayListDelay = 0, calendarToday = null } = {}) {
  await page.evaluate(({ presetCap, customCap, unlockAfterStart, applyPreset, todayListDelay, calendarToday, row }) => {
    const field = document.querySelector('#range');
    const format = (year, month, day) => `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const iso = date => format(date.getFullYear(), date.getMonth(), date.getDate());
    document.addEventListener('keydown', event => { if (event.key === 'Escape') document.querySelector('#picker')?.remove(); });
    field.onclick = () => {
      if (document.querySelector('#picker')) return;
      const browserToday = new Date();
      const today = calendarToday ? new Date(`${calendarToday}T12:00:00`) : browserToday;
      const picker = document.createElement('section');
      picker.id = 'picker';
      picker.innerHTML = '<ul><li>Last 7 Days</li><li>Last 15 Days</li><li>Last 30 Days</li><li>Custom range</li></ul>';
      const apply = document.createElement('button');
      apply.textContent = 'Apply';
      let selected = [];
      const commit = () => {
        if (selected.length !== 2) return;
        const [start, end] = selected;
        field.value = `${start} – ${end}`;
        picker.remove();
        const updateList = () => {
          document.querySelector('#matches').innerHTML = '<tr><td>' + row.replace('/demo?', `/${end}?`) + '</td><td>' + end + '</td></tr>';
        };
        if (todayListDelay && end === iso(today)) setTimeout(updateList, todayListDelay);
        else updateList();
      };
      for (const offset of [-1, 0]) {
        const month = new Date(today.getFullYear(), today.getMonth() + offset, 1);
        const year = month.getFullYear();
        const index = month.getMonth();
        const table = document.createElement('table');
        const label = month.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
        table.innerHTML = `<thead><tr><th>${label}</th></tr></thead><tbody><tr></tr></tbody>`;
        for (let day = 1; day <= new Date(year, index + 1, 0).getDate(); day++) {
          const date = format(year, index, day);
          const cell = table.querySelector('tbody tr').insertCell();
          cell.textContent = day;
          if (date > (customCap || iso(today))) cell.classList.add('disabled');
          cell.onclick = () => {
            if (cell.classList.contains('disabled')) return;
            selected.push(date);
            if (selected.length === 1 && unlockAfterStart) {
              picker.querySelectorAll('td[data-unlock]').forEach(item => item.classList.remove('disabled'));
            }
          };
          if (date <= iso(today)) cell.dataset.unlock = '';
        }
        picker.append(table);
      }
      for (const preset of picker.querySelectorAll('li')) {
        preset.onclick = () => {
          const days = Number(preset.textContent.match(/\d+/)?.[0]);
          if (!days) return;
          const start = new Date(browserToday.getFullYear(), browserToday.getMonth(), browserToday.getDate() - days + 1);
          selected = [iso(start), presetCap || iso(browserToday)];
          if (!applyPreset) commit();
        };
      }
      apply.onclick = commit;
      picker.append(apply);
      document.body.prepend(picker);
    };
  }, { presetCap, customCap, unlockAfterStart, applyPreset, todayListDelay, calendarToday, row });
}

test('Start includes the current day on both runs in the same tab, through a stale November calendar', async t => {
  const p = await setup(t, '<input id="range" value="2026-11-24 – 2026-11-29"><table id="matches"></table>',
    { autoRange: true, daysBack: 7 });
  await installRecentPicker(p, { customCap: '2026-11-29' });
  const clockUrls = [];
  await p.route(clockRequest, async route => {
    clockUrls.push(route.request().url());
    const date = await p.evaluate(() => new Date().toUTCString());
    await route.fulfill({ status: 200, headers: { date } });
  });
  await p.clock.setSystemTime(new Date('2026-12-02T12:01:00'));
  await press(p, 'start');
  await p.clock.runFor(18000);
  assert.equal(await p.locator('#range').inputValue(), '2026-11-26 – 2026-12-02');
  assert.match(await p.evaluate(() => tabs[0]?.url), /room\/2026-12-02\?/);

  await press(p, 'stop');
  await p.evaluate(() => tabs[0].close());
  await p.clock.runFor(6000);
  await p.clock.setSystemTime(new Date('2026-12-09T12:01:00'));
  await press(p, 'start');
  await p.clock.runFor(18000);
  assert.equal(await p.locator('#range').inputValue(), '2026-12-03 – 2026-12-09');
  assert.match(await p.evaluate(() => tabs[1]?.url), /room\/2026-12-09\?/);
  assert.equal(new Set(clockUrls).size, 2);
});

for (const scenario of [
  { zone: 'America/Los_Angeles', instant: '2026-12-02T03:00:00Z', expected: '2026-11-25 – 2026-12-01', end: '2026-12-01' },
  { zone: 'Pacific/Auckland', instant: '2026-12-01T14:00:00Z', expected: '2026-11-26 – 2026-12-02', end: '2026-12-02' },
]) test(`Start uses browser-local today near midnight in ${scenario.zone}`, async t => {
  const p = await setup(t, '<input id="range" value="2026-11-24 – 2026-11-29"><table id="matches"></table>',
    { autoRange: true, daysBack: 7 }, {}, { timezoneId: scenario.zone });
  await installRecentPicker(p, { customCap: '2026-11-29' });
  await p.clock.setSystemTime(new Date(scenario.instant));
  await press(p, 'start');
  await p.clock.runFor(18000);
  assert.equal(await p.locator('#range').inputValue(), scenario.expected);
  assert.equal(await p.evaluate(() => new URL(tabs[0].url).pathname), `/en/cs2/room/${scenario.end}`);
});

const clockRequest = /^https:\/\/leetify\.com\/app\/matches\?/;

test('Start uses the Leetify clock and converts it to the browser timezone when the device date is wrong', async t => {
  const p = await setup(t, '<input id="range" value="2026-11-24 – 2026-11-29"><table id="matches"></table>',
    { autoRange: true, daysBack: 7 }, {}, { timezoneId: 'America/Los_Angeles' });
  await installRecentPicker(p, { calendarToday: '2026-12-02' });
  await p.clock.setSystemTime(new Date('2026-12-09T20:01:00Z'));
  await p.context().addCookies([{ name: 'leetify_session', value: 'test-session', domain: 'leetify.com', path: '/' }]);
  await p.route(clockRequest, route => route.fulfill({ status: 200, headers: { date: 'Thu, 03 Dec 2026 03:00:00 GMT' } }));
  const requested = p.waitForRequest(request => clockRequest.test(request.url()));
  await press(p, 'start');
  await p.clock.runFor(19000);
  const request = await requested;
  assert.equal(request.method(), 'HEAD');
  assert.equal(await request.headerValue('cookie'), null);
  assert.equal(await p.locator('#range').inputValue(), '2026-11-26 – 2026-12-02');
  assert.match(await p.evaluate(() => tabs[0]?.url), /room\/2026-12-02\?/);
  assert.match(await p.locator('#ldu-log').innerText(), /Leetify-Serverzeit.*2026-12-02/);
});

for (const scenario of [
  { name: 'cached', headers: { date: 'Wed, 02 Dec 2026 11:00:00 GMT', age: '3600' } },
  { name: 'unavailable', headers: null },
  { name: 'malformed', headers: { date: '02/12/2026' } },
]) test(`Start logs the local fallback when the online clock is ${scenario.name}`, async t => {
  const p = await setup(t, '<input id="range" value="2026-11-24 – 2026-11-29"><table id="matches"></table>',
    { autoRange: true, daysBack: 7 });
  await installRecentPicker(p, { customCap: '2026-11-29' });
  await p.clock.setSystemTime(new Date('2026-12-09T12:01:00'));
  await p.route(clockRequest, route => scenario.headers ? route.fulfill({ status: 200, headers: scenario.headers }) : route.abort());
  await press(p, 'start');
  await p.clock.runFor(19000);
  assert.equal(await p.locator('#range').inputValue(), '2026-12-03 – 2026-12-09');
  assert.match(await p.evaluate(() => tabs[0]?.url), /room\/2026-12-09\?/);
  assert.match(await p.locator('#ldu-log').innerText(), /Online-Zeitprüfung.*Gerätezeit/);
});

for (const stop of [false, true]) test(`A hanging online clock ${stop ? 'cannot restart a stopped run' : 'falls back after the startup timeout'}`, async t => {
  const initial = '2026-11-24 – 2026-11-29';
  const p = await setup(t, `<input id="range" value="${initial}"><table id="matches"></table>`,
    { autoRange: true, daysBack: 7 });
  await installRecentPicker(p, { customCap: '2026-11-29' });
  await p.clock.setSystemTime(new Date('2026-12-09T12:01:00'));
  const pending = Promise.withResolvers();
  t.after(() => pending.resolve());
  await p.route(clockRequest, async route => {
    await pending.promise;
    await route.fulfill({ status: 200, headers: { date: 'Wed, 02 Dec 2026 11:00:00 GMT' } }).catch(() => {});
  });
  const requested = p.waitForRequest(request => clockRequest.test(request.url()));
  await press(p, 'start');
  await requested;
  assert.equal(await opened(p), 0);
  if (stop) {
    await press(p, 'stop');
    pending.resolve();
  }
  await p.clock.runFor(19000);
  assert.equal(await p.locator('#range').inputValue(), stop ? initial : '2026-12-03 – 2026-12-09');
  assert.equal(await opened(p), stop ? 0 : 1);
  if (stop) {
    const events = await p.evaluate(() => store.runlog.map(event => event.y).filter(name => /^run_(start|end)$/.test(name)));
    assert.deepEqual(events, ['run_start', 'run_end']);
  }
});

test('A stale recent preset falls back to a custom range through today across New Year', async t => {
  const p = await setup(t, '<input id="range" value="2026-12-24 – 2026-12-29"><table id="matches"></table>',
    { autoRange: true, daysBack: 7 });
  await installRecentPicker(p, { presetCap: '2026-12-30', customCap: '2026-12-30', unlockAfterStart: true, todayListDelay: 5000 });
  await p.clock.setSystemTime(new Date('2027-01-02T12:01:00'));
  await press(p, 'start');
  await p.clock.runFor(22000);
  assert.equal(await p.locator('#range').inputValue(), '2026-12-27 – 2027-01-02');
  assert.match(await p.evaluate(() => tabs[0]?.url), /room\/2027-01-02\?/);
});

test('Start reports each missed day when neither the preset nor the calendar can include it', async t => {
  const p = await setup(t, '<input id="range" value="2026-11-24 – 2026-11-29"><table id="matches"></table>',
    { autoRange: true, daysBack: 7, autoPasses: 1 });
  await installRecentPicker(p, { presetCap: '2026-11-29', customCap: '2026-11-29' });
  await p.clock.setSystemTime(new Date('2026-12-02T12:01:00'));
  await press(p, 'start');
  await p.clock.runFor(22000);
  assert.equal(await p.locator('#range').inputValue(), '2026-11-26 – 2026-11-29');
  assert.match(await p.evaluate(() => tabs[0]?.url), /room\/2026-11-29\?/);
  await p.evaluate(() => tabs[0].close());
  await p.clock.runFor(22000);
  assert.match(await p.locator('#ldu-log').innerText(), /ausgelassene Tage: 2026-11-30, 2026-12-01, 2026-12-02/);
});

for (const scenario of [
  { days: 15, expected: '2026-11-18 – 2026-12-02' },
  { days: 30, expected: '2026-11-03 – 2026-12-02' },
]) test(`Last ${scenario.days} Days also works when the preset requires Apply`, async t => {
  const p = await setup(t, '<input id="range" value="2026-11-24 – 2026-11-29"><table id="matches"></table>',
    { autoRange: true, daysBack: scenario.days, windowDays: scenario.days });
  await installRecentPicker(p, { customCap: '2026-11-29', applyPreset: true });
  await p.clock.setSystemTime(new Date('2026-12-02T12:01:00'));
  await press(p, 'start');
  await p.clock.runFor(18000);
  assert.equal(await p.locator('#range').inputValue(), scenario.expected);
  assert.match(await p.evaluate(() => tabs[0]?.url), /room\/2026-12-02\?/);
});

test('Broken calendar processes only visible dated matches within the configured scope', async t => {
  const html = '<table>' + datedRow('recent','12 hours ago') + datedRow('historic','2 weeks ago') +
    datedRow('unknown','?') + datedRow('other','today','Premier') + '</table>';
  const p = await setup(t, html, { autoRange: true, daysBack: 7, minDelay: 1, maxDelay: 1 });
  await press(p, 'start');
  await p.clock.runFor(30000);
  assert.deepEqual(await p.evaluate(() => tabs.map(tab => new URL(tab.url).pathname)), ['/en/cs2/room/recent']);
  await p.evaluate(() => tabs[0].close());
  await p.clock.runFor(3000);
  assert.match(await p.locator('#ldu-log').innerText(), /unvollständig/i);
});
test('Relative age filters reject weeks-old demos alongside absolute dates', async t => {
  const p = await setup(t, '<table>'+datedRow('weeks','2 weeks ago')+datedRow('last','2026-10-10')+datedRow('today','2 hours ago')+'</table>', {maxAgeDays: 3});
  await press(p, 'test');
  await p.clock.runFor(2500);
  assert.match(await p.evaluate(() => tabs[0].url), /room\/today/);
});
test('Hidden controls and disabled links with cached URLs cannot start uploads', async t => {
  const p = await setup(t, '<div hidden>'+row.replace('/demo?', '/hidden?')+'</div>'+row);
  await press(p, 'start');
  await p.evaluate(() => document.querySelector('body > a').setAttribute('aria-disabled','true'));
  await p.clock.runFor(25000);
  assert.equal(await opened(p), 0);
});
test('A hidden range input does not take precedence over the active date field', async t => {
  const p = await setup(t, '<input hidden value="2025-01-01 - 2025-01-02"><input value="2026-11-18 - 2026-11-18">'+row, {autoRange:true,daysBack:1});
  await press(p, 'test');
  await p.clock.runFor(16000);
  assert.equal(await opened(p), 1);
});
test('Losing the cross-tab lock while resolving a URL prevents opening a duplicate', async t => {
  const p = await setup(t, '<table><tr><td><a href="/app/match-details/m">Match</a></td><td class="__faceit-to-leetify"><button>Upload Demo</button></td></tr></table>');
  await p.evaluate(() => { window.fetch = () => new Promise(resolve => { window.done = () => resolve({ok:true,json:async ()=>'room-id'}); }); });
  await press(p, 'test');
  await p.clock.runFor(2500);
  await p.evaluate(() => { store.lock = {id:'another',t:Date.now()}; done(); });
  await p.clock.runFor(2500);
  assert.equal(await opened(p), 0);
  assert.equal(await p.evaluate(() => store.lock.id), 'another');
});
test('A page change during a lookup defers opening until back on Matches', async t => {
  const html='<table><tr><td><a href="/app/match-details/m">Match</a></td><td class="__faceit-to-leetify"><button>Upload Demo</button></td></tr></table>';
  const p = await setup(t, html, {minDelay:1,maxDelay:1});
  await p.evaluate(() => { window.fetch = () => new Promise(resolve => { window.done = () => resolve({ok:true,json:async ()=>'room-id'}); }); });
  await press(p, 'test');
  await p.clock.runFor(2500);
  await p.evaluate(() => { history.pushState({},'', '/app/dashboard'); done(); });
  await p.clock.runFor(3000);
  assert.equal(await opened(p), 0);
  await p.evaluate(() => history.pushState({},'', '/app/matches'));
  await p.clock.runFor(3000);
  assert.equal(await opened(p), 1);
});
test('An open tab marked too old by its helper is not reported as a successful test', async t => {
  const p = await setup(t, '<table><tr><td><a href="/app/match-details/m">Match</a></td><td>'+row+'</td></tr></table>');
  await press(p,'test');
  await p.clock.runFor(2500);
  await p.evaluate(() => { listeners.signal('signal',null,{leetifyId:'m',old:true,t:Date.now()},true); tabs[0].close(); });
  assert.equal(await p.evaluate(() => store.hist['L:m'].s),'old');
  assert.doesNotMatch(await p.locator('#ldu-log').innerText(),/Test erfolgreich/);
});
test('API match without a score does not become a fabricated draw', async t => {
  const steam='76561198000000000';
  const p=await setup(t,'',{}, {ai:{steam}});
  await p.evaluate(steam => { window.GM_xmlhttpRequest = req => req.onload({status:200,responseText:JSON.stringify(
    req.url.includes('/matches?') ? [{map_name:'de_nuke',stats:[{steam64_id:steam,total_kills:10}]}] : {})}); },steam);
  await press(p,'ai-api');
  const output=await p.locator('#ldu-ai-modal textarea').inputValue();
  assert.doesNotMatch(output,/NaN|0W\/0L\/1D/);
});
test('Stored invalid concurrency recovers to a usable default', async t => {
  const p=await setup(t,row,{concurrency:0});
  await press(p,'test');
  await p.clock.runFor(3000);
  assert.equal(await opened(p),1);
});

test('A kept timeout tab is not opened again while the original tab stays open', async t => {
  const p = await setup(t, row, {keepFailedTabs:true, timeoutSec:30, maxFails:5, retryFailed:true});
  await press(p,'start');
  await p.clock.runFor(155000);
  assert.equal(await opened(p),1);
  assert.equal(await p.evaluate(() => tabs[0].closed),false);
});
test('An older helper signal cannot close the current upload attempt', async t => {
  const p=await setup(t,'<table><tr><td><a href="/app/match-details/m">Match</a></td><td>'+row+'</td></tr></table>');
  await press(p,'test');
  await p.clock.runFor(2500);
  await p.evaluate(() => listeners.signal('signal',null,{leetifyId:'m',old:true,t:Date.now()-60000},true));
  await p.clock.runFor(5000);
  assert.equal(await p.evaluate(() => tabs[0].closed),false);
});
test('Worker timer starts and completes a one-demo run', async t => {
  const p=await setup(t,row,{}, {}, {worker:true});
  await press(p,'test');
  await p.waitForFunction(() => tabs.length === 1,null,{polling:'raf',timeout:5000});
  await p.evaluate(() => tabs[0].close());
  assert.equal(await p.locator('#ldu-start').isEnabled(),true);
});
test('Max per run holds across multiple identical links and queued matches', async t => {
  const p=await setup(t,row+row+row.replace('/demo?', '/second?')+row.replace('/demo?', '/third?'),
    {concurrency:1,maxPerRun:2,minDelay:1,maxDelay:1});
  await press(p,'start');
  await p.clock.runFor(8000);
  assert.equal(await opened(p),1);
  await p.evaluate(() => tabs[0].close());
  await p.clock.runFor(4000);
  assert.equal(await opened(p),2);
  await p.evaluate(() => tabs[1].close());
  await p.clock.runFor(6000);
  assert.equal(await opened(p),2);
  assert.match(await p.locator('#ldu-log').innerText(), /Limit von 2/);
});
test('Stored history prevents reopening a recently completed match', async t => {
  const html='<table><tr><td><a href="/app/match-details/m">Match</a></td><td>'+row+'</td></tr></table>';
  const p=await setup(t,html);
  await p.evaluate(() => {store.hist={'L:m':{s:'ok',okN:1,t:Date.now()}};});
  await press(p,'start');
  await p.clock.runFor(4000);
  assert.equal(await opened(p),0);
});
test('Blocked tab opening records a single test failure', async t => {
  const p=await setup(t,row);
  await p.evaluate(() => { window.GM_openInTab=()=>null; });
  await press(p,'test');
  await p.clock.runFor(10000);
  assert.equal(await opened(p),0);
  assert.equal(await p.evaluate(() => Object.values(store.hist)[0].failN),1);
  assert.match(await p.locator('#ldu-log').innerText(), /Tab konnte nicht geöffnet/);
});
test('SPA route changes hide then restore exactly one panel', async t => {
  const p=await setup(t,row);
  await p.evaluate(() => history.pushState({},'', '/app/dashboard'));
  await p.clock.runFor(2500);
  assert.equal(await p.locator('#ldu-panel').isVisible(),false);
  await p.evaluate(() => {document.querySelector('#ldu-panel').remove(); history.pushState({},'', '/app/matches');});
  await p.clock.runFor(2500);
  assert.equal(await p.locator('#ldu-panel').count(),1);
  await press(p,'scan');
  assert.match(await p.locator('#ldu-log').innerText(), /Scan: 1/);
});
test('Visible count excludes controls hidden by CSS', async t => {
  const p=await setup(t,'<div style="visibility:hidden">'+row+'</div>'+row.replace('/demo?', '/visible?'));
  await press(p,'scan');
  assert.match(await p.locator('#ldu-log').innerText(),/Scan: 1/);
});

for (const owned of [true, false]) test('Helper redirect requires tracked match, tracked=' + owned, async t => {
  const now = new Date('2026-11-18T12:01:00').getTime();
  const storage = {activeUntil:now + 60000, hist:owned ? {'L:m':{s:'running',t:now}} : {}};
  const p=await setup(t,'',{},storage,{entryUrl:'https://leetify.com/app/match-details/m?faceit-to-leetify=done'});
  assert.equal(await p.evaluate(() => store.signal?.leetifyId),owned ? 'm' : undefined);
});
test('A kept timeout tab is excluded on manual restart too', async t => {
  const p=await setup(t,row,{keepFailedTabs:true,timeoutSec:30,maxFails:1});
  await press(p,'test');
  await p.clock.runFor(35000);
  await press(p,'start');
  await p.clock.runFor(6000);
  assert.equal(await opened(p),1);
});
test('Calendar fallback never guesses dates or opens matches outside the requested interval', async t => {
  const p=await setup(t,'<table>'+datedRow('before','2026-11-11')+datedRow('tomorrow','2026-11-19')+datedRow('missing','?')+'</table>',{autoRange:true,daysBack:7});
  await press(p,'start');
  await p.clock.runFor(26000);
  assert.equal(await opened(p),0);
  assert.match(await p.locator('#ldu-log').innerText(), /unvollständig/);
  assert.doesNotMatch(await p.locator('#ldu-log').innerText(), /komplett durchsucht/);
});
test('A helper-confirmed close is identified in the exported report', async t => {
  const p=await setup(t,'<table><tr><td><a href="/app/match-details/m">Match</a></td><td>'+row+'</td></tr></table>');
  await press(p,'test');
  await p.clock.runFor(2500);
  await p.evaluate(() => {listeners.signal('signal',null,{leetifyId:'m',t:Date.now()},true); tabs[0].close();
    const create=URL.createObjectURL.bind(URL);
    URL.createObjectURL=blob=>{window.report=blob.text();return create(blob);};
  });
  await press(p,'report');
  assert.match(await p.evaluate(()=>window.report), /davon 1 mit Rückmeldung/);
});
test('A visibly loading match list is not treated as an empty completed window', async t => {
  const p=await setup(t,'<input value="2026-11-18 - 2026-11-18"><app-matches-list aria-busy="true"></app-matches-list>',
    {autoRange:true,daysBack:1});
  await press(p,'test');
  await p.clock.runFor(11000);
  await p.evaluate(row => {
    const list=document.querySelector('app-matches-list');
    list.setAttribute('aria-busy','false');
    list.innerHTML=row;
  },row);
  await p.clock.runFor(10000);
  assert.equal(await opened(p),1);
});
test('Export redacts the Steam ID from older stored API error messages', async t => {
  const id='76561198000000000';
  const p=await setup(t,'',{}, {runlog:[{t:1,y:'log',m:'keine mit deiner Steam64-ID ('+id+'). ID prüfen.'}]});
  await p.evaluate(() => { const create=URL.createObjectURL.bind(URL); URL.createObjectURL=blob=>{
    window.report=blob.text();return create(blob);
  };});
  await press(p,'report');
  assert.doesNotMatch(await p.evaluate(()=>window.report),/76561198000000000/);
});
