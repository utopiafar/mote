require('./fixture-background.cjs');
// Run from the repository root after building @mote/web with build:embedded.
// Use --controls to check the generated server, browser and healthy journeys separately.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { extname, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pluginFixture, project, topic } = require('../apps/web/test/fixtures/foldable-plugins.cjs');

const bundle = join(__dirname, '../apps/web/dist-embedded');
const scratch = mkdtempSync(join(tmpdir(), 'mote-plugin-fold-'));
app.setPath('userData', scratch);
app.on('window-all-closed', () => {});

// A renderer or CDP command can stall before the DOM polling loop gets a turn.
// Keep the timer in Electron's main process and let journey's finally clean up.
function bounded(label, pending, ms = 5000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('Timed out after ' + ms + 'ms waiting for ' + label)), ms);
  });
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
}

function fixtureServer(requests, errors, fixture) {
  const respond = pluginFixture(fixture);
  let owner, revoked = false;
  // Pause just the next matching request, before its effects become visible to other reads.
  // All other requests (including a different day's detail) keep flowing.
  let pending;
  async function duringRequest(method, path, trigger, interact) {
    const arrived = Promise.withResolvers();
    const resume = Promise.withResolvers();
    pending = { method, path, arrived, resume };
    try {
      await trigger();
      const request = await bounded(method + ' ' + path, arrived.promise, 2000);
      await interact(request);
    } finally {
      pending = undefined;
      resume.resolve();
    }
  }
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (path === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: ready\ndata: {"revisions":{}}\n\n');
        return;
      }
      if (path.startsWith('/api/')) {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : undefined;
        const request = { method: req.method, path, query: Object.fromEntries(url.searchParams), body };
        requests.push(request);
        owner ??= req.headers.authorization;
        if (fixture?.chat) {
          assert.ok(owner && req.headers.authorization === owner, 'Navigation must stay on the original connection');
          assert.ok(!revoked || req.method === 'GET', 'Write after the connection was revoked');
        }
        if (pending?.method === req.method && pending.path === path) {
          const gate = pending;
          pending = undefined;
          gate.arrived.resolve(request);
          await gate.resume.promise;
        }
        const data = respond(url, req.method, body);
        if (fixture?.longClimateDay && path.startsWith('/api/climate-map/day/') && path.endsWith('-12')) {
          // Give the drawer real content below the note so clamping can leave it above the pane.
          for (let hour = 11; hour <= 18; hour++) {
            data.activities.push({ time: hour + ':00', category: 'create', title: 'Calendar revision ' + (hour - 10) });
          }
        }
        request.status = res.statusCode = data.statusCode ?? 200;
        if (request.status === 401) revoked = true;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(data));
        return;
      }
      const file = path === '/' ? 'index.html' : path.slice(1);
      if (!/^(?:assets\/)?[\w.-]+$/.test(file) || !types[extname(file)]) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', types[extname(file)]);
      res.end(readFileSync(join(bundle, file)));
    } catch (error) {
      errors.push(error.message);
      res.writeHead(500).end();
    }
  });
  // Replay only a GET from this journey, bypassing both the page cache and its drafts.
  async function readBack({ method, path, query }) {
    assert.ok(method === 'GET' && owner && !revoked);
    const response = await fetch('http://127.0.0.1:' + server.address().port + path + '?' + new URLSearchParams(query),
      { headers: { Authorization: owner }, cache: 'no-store', signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 200);
    return response.json();
  }
  return { server, duringRequest, readBack };
}

// A new partition and API per journey, but the same live document throughout
// each fold. No replacement DOM, stylesheet, dimensions or ResizeObserver.
async function journey({ route, embed = 'mobile', lang = 'zh-CN', platform = 'android', fixture, run }) {
  const requests = [], errors = [];
  const { server, duringRequest, readBack } = fixtureServer(requests, errors, fixture);
  const win = new BrowserWindow({ width: 1380, height: 960, frame: false,
    webPreferences: { partition: randomUUID(), sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const wc = win.webContents;
  const send = (method, params) => bounded(method, wc.debugger.sendCommand(method, params));
  const evaluate = (fn, ...args) => bounded('renderer ' + String(fn).slice(0, 100),
    wc.executeJavaScript('(' + fn + ')(...' + JSON.stringify(args) + ')'));
  const frames = () => evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  const until = async (predicate, ...args) => {
    for (const end = Date.now() + 6000; Date.now() < end; await delay(35)) {
      if (errors.length) throw Error(errors.join('\n'));
      if (await evaluate(predicate, ...args)) return;
    }
    const state = await evaluate(() => [location.hash, innerWidth, innerHeight,
      visualViewport.width, visualViewport.height, document.body.innerText.slice(0, 250)]);
    throw Error('Timed out waiting for ' + predicate + ' ' + JSON.stringify({ args, state }));
  };
  const ready = async selector => {
    await until(s => document.querySelector(s)?.getBoundingClientRect().width > 0, selector);
    await frames();
  };
  const setMetrics = (width, height, screenWidth = width, screenHeight = height) =>
    send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, screenWidth, screenHeight, mobile: Boolean(embed),
    });
  const resize = async (width, height, screenWidth, screenHeight) => {
    await setMetrics(width, height, screenWidth, screenHeight);
    // In mobile emulation an overflowing page can expand innerWidth beyond the
    // visible pane. Let the actual bounds/hit tests diagnose that overflow.
    await until((w, h, mobile) => mobile
      ? Math.abs(visualViewport.width - w) < 1 && Math.abs(visualViewport.height - h) < 1
      : innerWidth === w && innerHeight === h, width, height, Boolean(embed));
    await frames();
  };
  const insets = async edges => {
    await send('Emulation.setSafeAreaInsetsOverride', { insets: edges });
    await frames();
    // Distinguish an unsupported emulator from a product failure.
    const measured = await evaluate(names => {
      const probe = document.createElement('div');
      probe.style.position = 'fixed';
      document.body.append(probe);
      const values = names.map(side => {
        probe.style.paddingLeft = 'env(safe-area-inset-' + side + ')';
        return parseFloat(getComputedStyle(probe).paddingLeft);
      });
      probe.remove();
      return values;
    }, Object.keys(edges));
    assert.deepEqual(measured, Object.values(edges), 'Chromium must expose the requested safe area');
  };
  const target = async (selector, { scroll = true, top = 0, right = 0, bottom = 0, left = 0 } = {}) => {
    await ready(selector);
    if (scroll) {
      await evaluate(s => document.querySelector(s).scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }), selector);
      await frames();
    }
    const rect = await evaluate(s => {
      const el = document.querySelector(s);
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      return { x, y, top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: visualViewport.width, height: visualViewport.height,
        hit: !el.matches(':disabled') && el.contains(document.elementFromPoint(x, y)) };
    }, selector);
    assert.ok(rect.hit && rect.left >= left - 1 && rect.right <= rect.width - right + 1 &&
      rect.top >= top - 1 && rect.bottom <= rect.height - bottom + 1, selector + ' unreachable or occluded ' + JSON.stringify(rect));
    return { x: rect.x, y: rect.y };
  };
  const tap = async (selector, options) => {
    const point = await target(selector, options);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
    await frames();
  };
  const insertText = text => send('Input.insertText', { text });
  const type = async (selector, text, { replace = false } = {}) => {
    await tap(selector);
    assert.ok(await evaluate(s => document.activeElement === document.querySelector(s), selector), 'Focus ' + selector);
    if (replace) await evaluate(s => document.querySelector(s).select(), selector);
    await insertText(text);
    await until((s, value) => document.querySelector(s).value === value, selector, text);
  };
  const press = async (code, windowsVirtualKeyCode, text) => {
    for (const type of text ? ['rawKeyDown', 'char', 'keyUp'] : ['rawKeyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: text ?? code, code, windowsVirtualKeyCode,
        ...(type === 'char' && { text }) });
    }
    await frames();
  };
  const enter = () => press('Enter', 13);
  const change = async (selector, value) => {
    await target(selector);
    await evaluate((s, v) => {
      const el = document.querySelector(s);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, v);
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, selector, value);
    await frames();
  };
  const back = async () => {
    const handled = await evaluate(() => window.__moteHandleBack());
    await frames();
    return handled;
  };
  try {
    await bounded('loopback server', new Promise((resolve, reject) => {
      server.once('error', reject).listen(0, '127.0.0.1', resolve);
    }));
    const origin = 'http://127.0.0.1:' + server.address().port;
    // Electron 41 needs a committed document before Page.enable can respond.
    await bounded('about:blank', win.loadURL('about:blank'));
    wc.debugger.attach('1.3');
    await send('Page.enable', {});
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await send('Emulation.setTouchEmulationEnabled', { enabled: Boolean(embed) });
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: embed
      ? 'window.moteNative = {platform:' + JSON.stringify(platform) + ', getAuthConfig: () => ({token:crypto.randomUUID()})}'
      : "sessionStorage.setItem('mote.connection', JSON.stringify({token:crypto.randomUUID(),viewScope:crypto.randomUUID()}))" });
    const params = new URLSearchParams({ lang, ...(embed ? { embed } : {}) });
    await bounded('embedded bundle ' + route, win.loadURL(origin + '/?' + params + '#/' + route), 10000);
    wc.focus();
    await ready('.content[data-session=ready][data-page="' + route + '"] h1');
    assert.equal(await evaluate(() => document.documentElement.dataset.embed || ''), embed);
    if (embed) assert.equal(await evaluate(() => document.documentElement.dataset.nativePlatform), platform);
    assert.equal(await evaluate(() => document.documentElement.lang), lang);
    assert.equal(await evaluate(() => Boolean(document.querySelector('.main > .topbar'))), embed !== 'mobile');
    await bounded('interactions on ' + route, run({
      evaluate, resize, setMetrics, insets, ready, until, frames, target, tap, type, insertText, enter, press, change, back, requests, duringRequest, readBack,
      wheel: (x, y, deltaY) => send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY }),
    }), 20000);
    assert.deepEqual(errors, []);
  } catch (error) {
    if (errors.length) console.error(errors);
    throw error;
  } finally {
    if (!win.isDestroyed()) win.destroy();
    server.close();
    server.closeAllConnections();
  }
}

const cases = [];
const control = (route, name, run, options) => cases.push({ route, name, run, ...options, control: true });
const regression = (route, name, run, options) => cases.push({ route, name, run, ...options, control: false });

// html/body clip horizontal overflow. The document width alone cannot distinguish
// wrapped content from a long value painted under its neighbour or off screen.
async function fitsText(page, selector, boundary, expected) {
  await page.ready(selector);
  const result = await page.evaluate((s, parent) => {
    const el = document.querySelector(s);
    const box = el.closest(parent).getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const lines = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
    return { text: el.textContent, left: Math.min(...lines.map(r => r.left)), right: Math.max(...lines.map(r => r.right)),
      start: Math.max(0, box.left), end: Math.min(visualViewport.width, box.right) };
  }, selector, boundary);
  assert.ok(result.text.includes(expected), selector + ' is populated');
  assert.ok(result.left < result.right && result.left >= result.start - 1 && result.right <= result.end + 1,
    selector + ' exceeds ' + boundary + ' ' + JSON.stringify(result));
}

const climate = 'climate-map';
const day12 = '[data-climate-day$="-12"]';
const yearTab = '.cm-topbar [role=tab]:nth-child(2)';
const heatmap = '.cm-ribbon [role=tab]:nth-child(2)';
const postcard = '.cm-ribbon .cm-actions > .cm-btn';
const draft = '.cm-drawer .cm-field-row input';
const stamp = '.cm-topbar .cm-actions button';
const writes = requests => requests.filter(r => r.method !== 'GET');

async function selectDay(page, selector) {
  await page.tap(selector);
  // The optimistic month record has a date but no activities. Opening evidence
  // during that intermediate render races the day effect that resets the drawer.
  await page.until(s => document.querySelector('.cm-drawer-date')?.textContent ===
    document.querySelector(s)?.dataset.climateDay && !!document.querySelector('.cm-drawer .cm-act-item'), selector);
}

async function openPostcard(page) {
  await page.ready('.cm-drawer .cm-act-item');
  await page.tap(yearTab);
  // The month pressure tab and the year heatmap use the same ribbon selector.
  await page.ready('.cm-barcode-sliver.selected');
  await page.tap(heatmap);
  await page.ready('.cm-heatmap-cell.selected');
  await page.tap(postcard);
  await page.ready('.cm-postcard-strip');
}

async function checkPostcard(page) {
  const strip = await page.evaluate(() => {
    const bar = document.querySelector('.cm-postcard-strip');
    const days = [...bar.children].map(el => el.getBoundingClientRect());
    return { count: days.length, painted: days.filter(d => d.width > 0 && d.height > 0).length,
      overflow: bar.scrollWidth - bar.clientWidth };
  });
  assert.ok([365, 366].includes(strip.count), 'Full year from the API');
  assert.equal(strip.painted, strip.count, 'Each daily colour needs visible area in the preview');
  assert.ok(strip.overflow <= 1, 'The end of the year must fit in the postcard');
  await page.target('.cm-modal .cm-btn.primary');
}

control(climate, 'ordinary desktop keeps adjacent calendar and detail, including the full postcard', async page => {
  await page.resize(1360, 900);
  await page.ready('.cm-drawer .cm-act-item');
  await page.ready(day12 + ' svg');
  assert.ok(await page.evaluate(() => document.querySelector('.cm-grid').getBoundingClientRect().right <=
    document.querySelector('.cm-drawer').getBoundingClientRect().left));
  await openPostcard(page);
  await checkPostcard(page);
  await page.tap('.cm-modal .cm-ribbon-head button');
  await page.ready('.cm-heatmap-cell.selected');
  assert.equal(await page.evaluate(() => document.querySelector('.cm-modal') === null), true);
}, { embed: '' });

control(climate, 'selected mood, pressure, filter, evidence and both drafts survive folding; save once to the selected day', async page => {
  await page.resize(390, 810);
  await page.ready('.cm-drawer .cm-act-item');
  await page.tap(stamp);
  await page.tap('.cm-stamp-bar .cm-pill:nth-child(2)');
  await page.type('.cm-stamp-bar input', 'Quick draft');
  await page.tap('.cm-ribbon .cm-pill:nth-child(2)');
  await page.tap('.cm-ribbon [role=tab]:nth-child(2)');
  await selectDay(page, day12);
  await page.tap('.cm-ev-btn');
  await page.ready('.cm-ev-card');
  const date = await page.evaluate(s => document.querySelector(s).dataset.climateDay, day12);
  await page.type(draft, 'Fold draft');
  await page.evaluate(() => {
    window.noteField = document.activeElement;
    window.noteField.setSelectionRange(2, 6);
  });
  const dayReads = () => page.requests.filter(r => r.path.endsWith('/day/' + date)).length;
  const reads = dayReads();
  assert.ok(reads > 0);
  for (const [w, h] of [[1024, 700], [320, 430], [844, 590]]) {
    await page.resize(w, h);
    assert.ok(await page.evaluate((s, date) => {
      const el = document.querySelector(s);
      return el === window.noteField && el === document.activeElement && el.value === 'Fold draft' &&
        el.selectionStart === 2 && el.selectionEnd === 6 && document.querySelector('.cm-ev-excerpt')?.textContent.includes(date) &&
        document.querySelector('.cm-drawer-date')?.textContent === date &&
        document.querySelector('.cm-tile.selected .cm-tile-metric')?.textContent === '65%' &&
        document.querySelector('.cm-ribbon .cm-pill:nth-child(2).active') &&
        document.querySelector('.cm-stamp-bar input')?.value === 'Quick draft' &&
        !!document.querySelector('.cm-stamp-bar .cm-pill:nth-child(2).active');
    }, draft, date), 'Draft, caret, selection and open evidence at ' + w);
    assert.equal(dayReads(), reads, 'Layout changes must not restart the day request');
    assert.deepEqual(writes(page.requests), []);
  }
  await page.tap('.cm-drawer .cm-field-row button');
  await page.ready('.cm-status-msg');
  assert.deepEqual(writes(page.requests).map(r => [r.method, r.path, r.body.ownerNote]),
    [['PUT', '/api/climate-map/day/' + date, 'Fold draft']]);
});

regression(climate, 'tapping an early day on the cover brings the newly selected observation into view', async page => {
  await page.resize(340, 640);
  await selectDay(page, '[data-climate-day$="-02"]');
  // Do not scroll to the drawer on behalf of the user.
  await page.target('.cm-drawer .cm-drawer-date', { scroll: false });
});

regression(climate, 'returning to the same day from the folded calendar keeps its unsaved note', async page => {
  await page.resize(1080, 720);
  await selectDay(page, day12);
  await page.type(draft, 'Afternoon walk');
  await page.resize(340, 640);
  const selected = day12 + '.selected';
  const date = await page.evaluate(s => document.querySelector(s).dataset.climateDay, selected);
  assert.equal(await page.evaluate(s => document.querySelector(s).value, draft), 'Afternoon walk');
  await page.tap(selected);
  assert.equal(await page.evaluate(() => document.querySelector('.cm-drawer-date').textContent), date);
  assert.equal(await page.evaluate(s => document.querySelector(s).value, draft), 'Afternoon walk');
  assert.deepEqual(writes(page.requests), []);
});

regression(climate, 'a long activity and evidence title do not widen the grid or hide day actions in a single pane', async page => {
  await page.resize(1080, 720);
  await selectDay(page, '[data-climate-day$="-13"]');
  await page.tap('.cm-ev-btn');
  await page.ready('.cm-ev-card');
  await page.resize(320, 600);
  await fitsText(page, '.cm-act-item span:last-child', '.cm-drawer', project);
  await fitsText(page, '.cm-ev-head span:first-child', '.cm-ev-card', project.slice(0, 55));
  await page.target('.cm-field-row button');
  await page.target('.cm-ev-card');
  await page.target('.cm-grid [data-climate-day]:last-child');
});

regression(climate, 'folding an open full-year postcard preserves its colours and reachable actions', async page => {
  await page.resize(1060, 750);
  await openPostcard(page);
  await checkPostcard(page);
  await page.resize(320, 410);
  await checkPostcard(page);
  await page.tap('.cm-modal .cm-ribbon-head button');
  await page.ready('.cm-heatmap-cell.selected');
});

control(climate, 'one-handed weather change in a narrow pane reaches the correct day after unfolding', async page => {
  await page.resize(860, 650);
  await page.ready('.cm-drawer .cm-act-item');
  await page.tap('.cm-topbar [role=tab]:nth-child(3)');
  await page.ready('.cm-phone-stamp-btn:first-child.active');
  const today = await page.evaluate(() => document.querySelector('.cm-phone-top strong').textContent);
  await page.resize(320, 590);
  await page.tap('.cm-phone-stamp-btn:nth-child(5)');
  await page.ready('.cm-phone-stamp-btn:nth-child(5).active');
  await page.resize(1024, 720);
  await page.tap('.cm-topbar [role=tab]:first-child');
  await page.ready('.cm-weather-opt:nth-child(5).active');
  assert.equal(await page.evaluate(() => document.querySelector('.cm-drawer-date').textContent), today);
  assert.deepEqual(writes(page.requests).map(r => [r.method, r.path, r.body.weather]),
    [['PUT', '/api/climate-map/day/' + today, 'tense']]);
}, { platform: 'ios' });

regression(climate, 'seven English weather labels fit their days after folding the widget preview', async page => {
  await page.resize(880, 650);
  await page.ready(day12);
  await page.tap('.cm-topbar [role=tab]:nth-child(3)');
  await page.ready('.cm-week-strip .cm-week-pill:nth-child(7)');
  for (const [w, h] of [[880, 650], [320, 610]]) {
    await page.resize(w, h);
    const boxes = await page.evaluate(() => [...document.querySelectorAll('.cm-week-pill')].map(pill => {
      const box = pill.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(pill.lastElementChild);
      const label = range.getBoundingClientRect();
      return { text: range.toString(), left: label.left - Math.max(box.left, 0),
        right: Math.min(box.right, visualViewport.width) - label.right, width: label.width };
    }));
    assert.equal(boxes.length, 7);
    assert.ok(boxes.every(b => b.text && b.width > 0 && b.left >= -1 && b.right >= -1),
      'Weather label outside its own day at ' + w + ' ' + JSON.stringify(boxes));
  }
  await page.tap('.cm-topbar [role=tab]:last-child');
  await page.ready('.cm-settings');
}, { lang: 'en' });

async function climateCutout(page) {
  const edges = { left: 32, right: 58 };
  await page.resize(984, 640);
  await page.insets(edges);
  await page.ready('.cm-drawer .cm-act-item');
  await page.target(stamp, edges);
  await page.target('.cm-drawer .cm-field-row button', edges);
}
control(climate, 'direct plugin honours lateral cutouts on the inner display', climateCutout);
regression(climate, 'workspace rail and right cutout leave both climate actions reachable', climateCutout, { embed: 'shell' });

const pulse = 'life-pulse';
const ledger = 'spending-ledger';

async function openDayEvidence(page) {
  await page.ready('.lp-kpi .lp-delta');
  await page.change('.lp-select select', 'none');
  await page.until(() => document.querySelector('.lp-kpi') && !document.querySelector('.lp-delta'));
  await page.tap('.lp-calendar [data-date$="-12"]');
  await page.ready('.lp-drawer .lp-evidence button');
}

async function openReceipt(page) {
  await page.tap('.sp-chart [data-day$="-12"]');
  await page.ready('.sp-evidence blockquote');
  assert.equal(await page.evaluate(() => document.querySelector('.sp-evidence strong').textContent), 'Stationery');
}

const overlays = [
  { route: climate, open: openPostcard, panel: '.cm-modal', close: '.cm-modal .cm-ribbon-head button',
    retained: () => !!document.querySelector('.cm-heatmap-cell.selected') },
  { route: pulse, open: openDayEvidence, panel: '.lp-drawer', close: '.lp-drawer .lp-between button',
    retained: () => document.querySelector('.lp-select select')?.value === 'none' && !!document.querySelector('.lp-calendar') },
  { route: ledger, open: openReceipt, panel: '.sp-drawer', close: '.sp-drawer header button',
    retained: () => !!document.querySelector('.sp-filters') && document.querySelectorAll('.sp-row').length === 1 &&
      document.querySelector('.sp-row strong')?.textContent === 'Stationery' },
];

for (const { route, open, panel, close, retained } of overlays) {
  async function foldedPanel(page) {
    await page.resize(1024, 720);
    await open(page);
    await page.resize(360, 630);
    await page.ready(panel);
    await page.target(close, { scroll: false });
    assert.ok(await page.evaluate(retained), 'Preserve selection while the panel is open');
  }

  control(route, 'on-screen Close after folding retains the current view and releases Back', async page => {
    await foldedPanel(page);
    await page.tap(close);
    await page.until(s => !document.querySelector(s), panel);
    assert.ok(await page.evaluate(retained));
    assert.equal(await page.back(), false, 'Back at the root belongs to the native host');
    assert.deepEqual(writes(page.requests), []);
  });

  regression(route, 'native Back after folding closes only the open plugin overlay', async page => {
    await foldedPanel(page);
    const hash = await page.evaluate(() => location.hash);
    assert.equal(await page.back(), true, 'The host would otherwise navigate away with ' + panel + ' still open');
    await page.until(s => !document.querySelector(s), panel);
    assert.equal(await page.evaluate(() => location.hash), hash);
    assert.ok(await page.evaluate(retained));
    assert.equal(await page.back(), false, 'The dismissed overlay must not consume the next Back');
    assert.deepEqual(writes(page.requests), []);
  });

  regression(route, 'Close stays clear of top and right cutouts when the open panel expands', async page => {
    await foldedPanel(page);
    await page.resize(730, 310);
    const edges = { top: 48, right: 64 };
    await page.insets(edges);
    await page.tap(close, { ...edges, scroll: false });
    await page.until(s => !document.querySelector(s), panel);
    assert.ok(await page.evaluate(retained));
  });
}

control(ledger, 'filtered ledger and unsaved manual entry survive a short pane and refold without posting', async page => {
  await page.resize(1000, 680);
  await page.ready('.sp-chart [data-day$="-12"]');
  await page.type('.sp-search input', 'Cafe');
  await page.until(() => document.querySelectorAll('.sp-row').length === 1);
  await page.tap('.sp-controls button:nth-child(4)');
  const merchant = '.sp-panel[open] input[name=merchant]';
  await page.type(merchant, 'Bookshop');
  await page.evaluate(() => { window.merchantField = document.activeElement; });
  for (const [w, h] of [[320, 560], [780, 260], [390, 720]]) {
    await page.resize(w, h);
    assert.ok(await page.evaluate(s => {
      const field = document.querySelector(s);
      return field === window.merchantField && field === document.activeElement && field.value === 'Bookshop';
    }, merchant), 'Entry focus and draft at ' + w);
    await page.target('.sp-panel button[type=submit]');
  }
  await page.tap('.sp-panel header button');
  assert.equal(await page.evaluate(() => document.querySelector('.sp-search input').value), 'Cafe');
  assert.equal(await page.evaluate(() => document.querySelector('.sp-row strong').textContent), 'Cafe');
  assert.deepEqual(writes(page.requests), []);
});

const allocation = 'time-allocation';
control(allocation, 'date and category override survive reflow; the measured app remains actionable', async page => {
  await page.resize(390, 800);
  await page.ready('.ta-row select');
  const end = await page.evaluate(() => document.querySelector('.ta-controls input:last-of-type').value);
  await page.change('.ta-controls input', end);
  await page.ready('.ta-row select');
  await page.resize(280, 520);
  await fitsText(page, '.ta-row .muted', '.ta-row', project);
  await page.change('.ta-row select', 'learning');
  await page.until(() => document.querySelector('.ta-row select')?.value === 'learning');
  await page.resize(1024, 710);
  await page.resize(320, 640);
  assert.equal(await page.evaluate(() => document.querySelector('.ta-controls input').value), end);
  assert.equal(await page.evaluate(() => document.querySelector('.ta-row select').value), 'learning');
  const last = page.requests.filter(r => r.path.endsWith('/summary')).at(-1);
  assert.equal(last.query.from, end);
  assert.equal(last.query.to, end);
  assert.deepEqual(writes(page.requests).map(r => [r.method, r.path, r.body]),
    [['PUT', '/api/plugins/time-allocation/overrides', { appId: 'dev.example.' + project, category: 'learning' }]]);
});

regression(allocation, 'daily insight containing the project identifier fits the folded card', async page => {
  await page.resize(1080, 720);
  await fitsText(page, 'article.ta-card p', '.ta-card', project);
  await page.resize(320, 620);
  await fitsText(page, 'article.ta-card p', '.ta-card', project);
});

const browsing = 'browsing-footprint';
control(browsing, 'article filter and evidence stay usable across the rail breakpoint and reader Back', async page => {
  await page.resize(980, 720);
  await page.ready('.ip-row:nth-child(2)');
  await page.tap('.ip-chip:nth-child(4)');
  await page.resize(320, 540);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.ip-row').length), 1);
  await fitsText(page, '.ip-row-main strong', '.ip-row', project);
  await page.tap('.ip-row .ip-actions button:first-child');
  await page.ready('.evidence-text pre');
  await page.resize(860, 510);
  assert.equal(await page.evaluate(() => document.querySelector('.evidence-text pre').textContent), 'Generated calendar original');
  assert.equal(await page.back(), true);
  await page.until(() => !document.querySelector('.evidence-reader') && !location.hash.includes('evidence='));
  assert.equal(await page.evaluate(() => document.querySelector('.ip-row-main strong').textContent), project);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.ip-row').length), 1);
  assert.equal(await page.back(), false);
  assert.deepEqual(writes(page.requests), []);
}, { embed: 'shell' });

regression(browsing, 'the populated top topic stays within its own KPI at inner and cover widths', async page => {
  for (const [w, h] of [[850, 660], [320, 600]]) {
    await page.resize(w, h);
    await fitsText(page, '.ip-cards .ip-card:last-child strong', '.ip-card', topic);
  }
});

// --review-only runs the delayed responses and long drawers without repeating the original journeys.
const reviewStart = cases.length;

async function submitNotes(page, overlap) {
  await page.resize(1024, 720);
  await page.ready('.cm-drawer .cm-act-item');
  await selectDay(page, day12);
  const date = await page.evaluate(() => document.querySelector('.cm-drawer-date').textContent);
  const path = '/api/climate-map/day/' + date;
  const save = '.cm-drawer .cm-field-row button';
  const submissions = () => writes(page.requests).map(r => [r.method, r.path, r.body.ownerNote]);
  const first = 'First draft', final = 'Final draft';
  const expected = [first, final].map(note => ['PUT', path, note]);
  const submitFinal = async () => {
    await page.type(draft, final, { replace: true });
    await page.enter();
  };

  await page.type(draft, first);
  let submitted = false;
  await page.duringRequest(overlap ?? 'PUT', path, page.enter, async () => {
    assert.deepEqual(submissions(), [expected[0]]);
    await page.resize(360, 630);
    const field = await page.evaluate(s => {
      const input = document.querySelector(s);
      return { text: input.value, locked: input.readOnly || input.disabled };
    }, draft);
    assert.equal(field.text, first);
    // An explicitly locked field can defer editing. If editing is accepted, the
    // second Enter must count without a third press after the response.
    if (overlap && !field.locked) {
      await submitFinal();
      submitted = true;
    }
  });
  if (!submitted) {
    await page.ready(save + ':enabled');
    assert.deepEqual(submissions(), [expected[0]]);
    await submitFinal();
  }
  // Synchronize on the form's completion, never on the potentially missing PUT.
  await page.ready(save + ':enabled');
  const result = await page.evaluate(async (s, path) => {
    const response = await fetch(path + '?tz=' + encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone),
      { cache: 'no-store' });
    return { displayed: document.querySelector(s).value, persisted: (await response.json()).ownerNote,
      feedback: document.querySelector('.cm-status-msg')?.textContent };
  }, draft, path);
  assert.deepEqual({ ...result, submissions: submissions() },
    { displayed: final, persisted: final, feedback: '手记已保存', submissions: expected },
    'A saved confirmation must describe the displayed revision, with one write per submission');
}

control(climate, 'two successive Enter saves persist exactly once each after folding', page => submitNotes(page));
regression(climate, 'Enter during a pending note PUT persists the final revision', page => submitNotes(page, 'PUT'));
regression(climate, 'Enter during the post-save day GET persists the final revision', page => submitNotes(page, 'GET'));

async function finishAnalysis(page, { switchDay = false, singleDay = false } = {}) {
  const day11 = '[data-climate-day$="-11"]';
  await page.resize(1024, 720);
  await page.ready('.cm-drawer .cm-act-item');
  await selectDay(page, switchDay ? day11 : day12);
  const date = await page.evaluate(s => document.querySelector(s).dataset.climateDay, day12);
  const button = singleDay ? '.cm-drawer-prov button:not(.primary)' : '.cm-ribbon .cm-actions > button';
  const endpoint = '/api/climate-map/analyze';
  const dayReads = () => page.requests.filter(r => r.path.endsWith('/day/' + date)).length;
  let reads;
  await page.duringRequest('POST', endpoint, () => page.tap(button), async ({ body }) => {
    if (singleDay) assert.equal(body.date, date.slice(0, -2) + '11');
    else {
      assert.equal(body.date, undefined);
      assert.equal(body.year + '-' + String(body.month).padStart(2, '0'), date.slice(0, 7));
    }
    if (switchDay) await selectDay(page, day12);
    await page.resize(360, 630);
    await page.type(draft, 'Unsubmitted note');
    reads = dayReads();
    assert.ok(reads > 0);
    assert.equal(await page.evaluate(() => document.querySelector('.cm-act-item span:last-child').textContent), '完成初稿');
  });
  // The grid and completion notice are independent of whether the drawer refreshed.
  await page.ready((singleDay ? day11 : day12) + '.w-tense');
  await page.ready('.cm-status-msg');
  assert.deepEqual(writes(page.requests).map(r => [r.method, r.path]), [['POST', endpoint]]);
  const detail = await page.evaluate(s => ({
    selected: document.querySelector('.cm-tile.selected')?.dataset.climateDay,
    date: document.querySelector('.cm-drawer-date')?.textContent,
    revised: document.querySelector('.cm-drawer-weather')?.textContent.includes('复盘'),
    activity: document.querySelector('.cm-act-item span:last-child')?.textContent,
    draft: document.querySelector(s)?.value,
  }), draft);
  assert.deepEqual(detail, { selected: date, date, revised: !singleDay,
    activity: singleDay ? '完成初稿' : 'Revised activity for ' + date, draft: 'Unsubmitted note' });
  if (singleDay) assert.equal(dayReads(), reads, 'A different day was analyzed');
}

const withAnalysis = { fixture: { analysis: true } };
control(climate, 'monthly analysis updates the unchanged selection and keeps its draft',
  page => finishAnalysis(page), withAnalysis);
control(climate, 'a delayed single-day analysis leaves the new selection alone',
  page => finishAnalysis(page, { switchDay: true, singleDay: true }), withAnalysis);
regression(climate, 'monthly analysis updates the day selected while the analysis was pending',
  page => finishAnalysis(page, { switchDay: true }), withAnalysis);

async function finishEntry(page, reopen) {
  const endpoint = '/api/plugins/spending-ledger/entries';
  const form = '.sp-panel[open] .sp-form';
  const fill = async (merchant, amount) => {
    await page.tap('.sp-controls button:nth-child(4)');
    await page.type(form + ' input[name=merchant]', merchant);
    await page.type(form + ' input[name=amount]', amount);
  };
  const fields = () => page.evaluate(s => {
    const node = document.querySelector(s);
    return node && [node.elements.merchant.value, node.elements.amount.value];
  }, form);
  await page.resize(1000, 680);
  await page.ready('.sp-row');
  await fill('Bakery', '42');
  const date = await page.evaluate(s => document.querySelector(s).elements.date.value, form);
  await page.duringRequest('POST', endpoint, () => page.tap(form + ' button[type=submit]'), async () => {
    await page.resize(390, 660);
    assert.deepEqual(await fields(), ['Bakery', '42']);
    if (reopen) {
      assert.equal(await page.back(), true);
      assert.equal(await fields(), null);
      await fill('Bookshop', '17');
      assert.deepEqual(await fields(), ['Bookshop', '17']);
    }
  });
  // The saved row proves the first POST completed even when another modal is on top.
  await page.until(() => [...document.querySelectorAll('.sp-row .sp-meta strong')].some(el => el.textContent === 'Bakery'));
  await page.frames();
  assert.deepEqual(writes(page.requests).map(r => [r.method, r.path, r.body.date, r.body.merchant, r.body.amount]),
    [['POST', endpoint, date, 'Bakery', 42]]);
  assert.deepEqual(await fields(), reopen ? ['Bookshop', '17'] : null, 'Only the submitting form should close');
  if (reopen) assert.equal(await page.back(), true);
  assert.equal(await page.back(), false);
}

const withManualEntry = { fixture: { manualEntry: true } };
control(ledger, 'a delayed entry save posts once and closes its own form', page => finishEntry(page, false), withManualEntry);
regression(ledger, 'Back then Add preserves a new draft when the old POST completes', page => finishEntry(page, true), withManualEntry);

for (const { route, open, row, title } of [
  { route: pulse, open: openDayEvidence, row: '.lp-evidence', title: 'button' },
  { route: ledger, open: openReceipt, row: '.sp-evidence', title: 'strong' },
]) {
  const longDrawer = { fixture: { longEvidence: true } };
  const anchor = row + ':nth-of-type(10)';
  const marker = anchor + ' ' + title;
  async function position(page) {
    // Hit-test the actual record without scrolling it back into view after a fold.
    const { y } = await page.target(marker, { scroll: false });
    return page.evaluate((s, y) => {
      const node = document.querySelector(s);
      let port = node.parentElement;
      while (port && !port.scrollTop) port = port.parentElement;
      return { text: node.textContent.trim(), y, offset: y - (port?.getBoundingClientRect().top ?? 0),
        line: node.getBoundingClientRect().height };
    }, marker, y);
  }
  async function readAcrossResize(page, from, to) {
    await page.resize(1024, 720);
    await open(page);
    await page.resize(840, from);
    const labels = await page.evaluate((row, title) =>
      [...document.querySelectorAll(row)].map(el => el.querySelector(title).textContent.trim()), row, title);
    assert.equal(new Set(labels).size, 16, 'The drawer contains distinct records for one day');
    assert.ok(await page.evaluate(s => document.querySelector(s).getBoundingClientRect().top > visualViewport.height, anchor),
      'The tenth record must start below the visible pane');
    await page.evaluate(s => document.querySelector(s).scrollIntoView({ block: 'start', behavior: 'instant' }), anchor);
    const before = await position(page);
    assert.equal(before.text, labels[9]);
    await page.resize(840, to);
    const after = await position(page);
    assert.equal(after.text, before.text);
    // A header may join or leave the scrolling region. Accept the same screen
    // position or the same offset in the visible content, within one text line.
    assert.ok(Math.min(Math.abs(after.y - before.y), Math.abs(after.offset - before.offset)) <= before.line,
      'Lost reading position ' + JSON.stringify({ before, after }));
    assert.deepEqual(writes(page.requests), []);
    assert.equal(await page.back(), true);
  }
  for (const [from, to] of [[630, 500], [310, 340]]) {
    control(route, 'a long drawer retains the visible record within one layout at ' + from + ' → ' + to + 'px',
      page => readAcrossResize(page, from, to), longDrawer);
  }
  for (const [from, to] of [[630, 310], [310, 630]]) {
    regression(route, 'a long drawer retains the visible record at ' + from + ' → ' + to + 'px',
      page => readAcrossResize(page, from, to), longDrawer);
  }
}

// --mobile-only replays the WebView bounds measured with the keyboard already
// open. Each tuple gives WebView width and height, then screen width and height
// in CSS pixels (390 dpi Android bounds converted to dp, iOS bounds in points).
// Electron exercises the actual web layout here. Native QA drives the OS IME.
const mobileStart = cases.length;
const cover = [443, 539, 443, 994];
const inner = [852, 450, 852, 883];
const book = [418, 450, 852, 883];
const tabletop = [883, 305, 883, 852];
const rotated = [883, 419, 883, 852];
const duoCover = [382, 260, 466, 678];
const duoInner = [562, 292, 951, 669];
const duoRotated = [404, 405, 669, 951];
const phone = [402, 370, 402, 874];
const phoneLandscape = [750, 65, 874, 402];
const saveNote = '.cm-drawer .cm-field-row button';

async function startEditing(page, pane) {
  await page.resize(...pane);
  await page.ready('.cm-drawer .cm-act-item');
  await selectDay(page, day12);
  await page.type(draft, 'Morning draft');
  await page.evaluate(s => {
    window.noteField = document.querySelector(s);
    window.noteField.setSelectionRange(8, 13);
    window.noteField.addEventListener('blur', () => { window.noteBlurred = true; });
  }, draft);
  await page.frames();
}

// Observe both controls without scrolling, tapping, re-focusing or typing.
// A center hit alone misses the partially clipped row seen on refold.
async function editorState(page) {
  return page.evaluate((field, button) => {
    const input = document.querySelector(field);
    const { offsetLeft: left, offsetTop: top, width, height } = visualViewport;
    const measure = el => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = (cx, cy) => el.contains(document.elementFromPoint(cx, cy));
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom,
        visible: r.width > 0 && r.height > 0 && r.left >= left - 0.5 && r.top >= top - 0.5 &&
          r.right <= left + width + 0.5 && r.bottom <= top + height + 0.5 &&
          !el.matches(':disabled') && hit(x, y) && hit(x, r.top + 2) && hit(x, r.bottom - 2) &&
          hit(r.left + 2, y) && hit(r.right - 2, y) };
    };
    return { width, height, scrollY, note: measure(input), save: measure(document.querySelector(button)),
      focused: input === document.activeElement, uninterrupted: input === window.noteField && !window.noteBlurred,
      day: document.querySelector('.cm-drawer-date')?.textContent,
      text: input?.value, selection: [input?.selectionStart, input?.selectionEnd] };
  }, draft, saveNote);
}

function checkEditing(page, states, text = 'Morning draft', selection = [8, 13]) {
  assert.deepEqual(writes(page.requests), [], 'Editing and resizing must not submit the draft');
  assert.deepEqual(states.filter(s => !s.focused || !s.uninterrupted || !s.day?.endsWith('-12') || s.text !== text ||
    s.selection[0] !== selection[0] || s.selection[1] !== selection[1]), [], 'Lost the focused draft or selection');
  const clipped = states.filter(s => !s.note?.visible || !s.save?.visible);
  assert.ok(!clipped.length, 'The complete focused note and Save must both remain visible and hittable ' + JSON.stringify(clipped));
}

control(climate, 'ordinary editing and a small keyboard resize leave an already visible row in place', async page => {
  await startEditing(page, phone);
  const before = await editorState(page);
  checkEditing(page, [before]);
  await page.insertText('walk');
  await page.frames();
  const edited = await editorState(page);
  await page.resize(402, 324, 402, 874);
  const resized = await editorState(page);
  checkEditing(page, [edited, resized], 'Morning walk', [12, 12]);
  for (const state of [edited, resized]) {
    assert.ok(Math.abs(state.scrollY - before.scrollY) <= 1 && Math.abs(state.note.top - before.note.top) <= 1,
      'An already visible editor jumped ' + JSON.stringify({ before, state }));
  }
}, { platform: 'ios' });

control(climate, 'folding while reading the calendar does not jump back to an unfocused draft', async page => {
  await startEditing(page, cover);
  await page.tap('.cm-topbar [role=tab]:first-child');
  for (const pane of [[443, 851], [852, 738], [418, 738]]) {
    await page.resize(...pane);
    const state = await editorState(page);
    assert.equal(state.focused, false);
    assert.equal(state.text, 'Morning draft');
    assert.ok(state.scrollY <= 1, 'The user returned to the top of the calendar ' + JSON.stringify(state));
    await page.target('.cm-topbar [role=tab]:first-child', { scroll: false });
  }
  assert.deepEqual(writes(page.requests), []);
}, { lang: 'en' });

async function foldWhileEditing(page, first, ...panes) {
  await startEditing(page, first);
  const initial = await editorState(page);
  checkEditing(page, [initial]);
  const reads = () => page.requests.filter(r => r.path.endsWith('/day/' + initial.day)).length;
  const before = reads();
  assert.ok(before > 0);
  const states = [];
  for (const pane of panes) {
    await page.resize(...pane);
    await page.frames();
    states.push(await editorState(page));
  }
  assert.equal(reads(), before, 'No repeated day load during the fold');
  assert.ok(states.every(s => s.day === initial.day), 'Keep the selected date across every resize');
  checkEditing(page, states);
}

regression(climate, 'open keyboard keeps the full note and Save through book, tabletop and repeated refolds',
  page => foldWhileEditing(page, cover, inner, book, tabletop, rotated, cover, inner, book, cover), { lang: 'en' });
regression(climate, 'Duo calendar reflow keeps the full note and Save through unfold, rotation and refold',
  page => foldWhileEditing(page, duoCover, duoInner, duoRotated, duoCover, duoInner, duoCover), { platform: 'ios' });
regression(climate, 'phone rotation with the keyboard open keeps both controls inside the short WebView',
  page => foldWhileEditing(page, phone, phoneLandscape, phone), { platform: 'ios' });

regression(climate, 'Duo unfold with a negative visual height and stale offset keeps the note and Save reachable', async page => {
  await startEditing(page, duoCover);
  await page.ready('.cm-drawer .cm-act-item:nth-child(9)');
  const before = await editorState(page);
  checkEditing(page, [before]);
  const detail = page.requests.find(r => r.method === 'GET' && r.path === '/api/climate-map/day/' + before.day);
  assert.ok(detail);

  // Chromium would otherwise anchor the focused input as the calendar shrinks.
  // Keep the real reflow and shadow only the two broken WKWebView readings.
  await page.evaluate(coverY => {
    document.scrollingElement.style.overflowAnchor = 'none';
    Object.defineProperties(visualViewport, {
      height: { configurable: true, value: -45 },
      offsetTop: { configurable: true, value: 98.3 },
    });
    // WKWebView retains the cover scroll during reflow. Let Chromium clamp that
    // measured position to the new document before the app can reveal the row.
    window.addEventListener('resize', () => {
      window.scrollTo({ top: coverY, behavior: 'instant' });
      window.foldTop = window.noteField.getBoundingClientRect().top;
    }, { capture: true, once: true });
  }, before.scrollY);
  await page.frames();
  await page.setMetrics(...duoInner);
  await page.until((w, h) => innerWidth === w && innerHeight === h && window.foldTop !== undefined, ...duoInner);
  await page.frames();
  const fold = await page.evaluate(() => {
    const state = { clippedTop: window.foldTop, top: window.noteField.getBoundingClientRect().top,
      scrollY, height: visualViewport.height, offset: visualViewport.offsetTop };
    delete visualViewport.height;
    delete visualViewport.offsetTop;
    return state;
  });
  assert.ok(fold.clippedTop < 0 && fold.height === -45, 'The fold must clip the editor ' + JSON.stringify(fold));
  assert.ok(fold.top >= 0 && fold.top < fold.offset, 'Reveal without applying the stale pan ' + JSON.stringify(fold));
  const after = await editorState(page);
  assert.equal(after.scrollY, fold.scrollY, 'Restoring native measurements must not rescue the row');
  assert.equal(after.day, before.day);
  checkEditing(page, [after]);
  await page.tap(saveNote, { scroll: false });
  await page.ready('.cm-status-msg');
  assert.deepEqual(writes(page.requests).map(r => [r.method, r.path, r.body.ownerNote]), [['PUT', detail.path, before.text]]);
  assert.equal((await page.readBack(detail)).ownerNote, before.text);
}, { platform: 'ios', fixture: { longClimateDay: true } });

async function scrollAfterKeyboardSplit(page, userGesture) {
  await startEditing(page, duoInner);
  // The split keyboard briefly expands the WebView, then pans the document
  // after the last resize and its immediate animation frames have finished.
  await page.resize(562, 476, 951, 669);
  await page.resize(...duoInner);
  await delay(160);
  const before = await editorState(page);
  checkEditing(page, [before]);
  await page.evaluate(() => {
    window.splitEvents = [];
    document.addEventListener('scroll', () => window.splitEvents.push('document scroll'), { once: true });
    window.addEventListener('wheel', () => window.splitEvents.push('wheel'), { once: true, passive: true });
    window.addEventListener('resize', () => window.splitEvents.push('window resize'));
    visualViewport.addEventListener('resize', () => window.splitEvents.push('viewport resize'));
    visualViewport.addEventListener('scroll', () => window.splitEvents.push('viewport scroll'));
  });
  const delta = Math.round(before.note.top) + 10;
  if (userGesture) {
    await page.wheel(8, 100, delta);
    await page.until(y => Math.abs(scrollY - y) <= 1, before.scrollY + delta);
  } else {
    await page.evaluate(top => window.scrollBy({ top, behavior: 'instant' }), delta);
  }
  await page.frames();
  const clipped = await editorState(page);
  assert.ok(clipped.focused && clipped.uninterrupted && [clipped.note, clipped.save].every(r => Math.abs(r.top + 10) <= 1 && r.bottom > 0),
    'The late scroll must clip the top of the focused note and Save by 10px ' + JSON.stringify(clipped));

  await delay(600);
  await page.frames();
  const settled = await editorState(page);
  assert.deepEqual(await page.evaluate(() => window.splitEvents.sort()), userGesture ? ['document scroll', 'wheel'] : ['document scroll'],
    'No viewport event should rescue the row');
  assert.equal(settled.day, before.day);
  if (userGesture) {
    assert.deepEqual(settled, clipped, 'The user must be able to scroll away without losing focus or being pulled back');
    assert.deepEqual(writes(page.requests), []);
  } else {
    checkEditing(page, [settled]);
  }
}

const splitKeyboard = { platform: 'ios', fixture: { longClimateDay: true } };
control(climate, 'a deliberate wheel scroll after the keyboard splits keeps the user’s position',
  page => scrollAfterKeyboardSplit(page, true), splitKeyboard);
regression(climate, 'a late document scroll after the keyboard splits leaves the full note and Save reachable',
  page => scrollAfterKeyboardSplit(page, false), splitKeyboard);

regression(climate, 'a small overlap with the keyboard requires revealing the entire row even if its center fits', async page => {
  await startEditing(page, cover);
  const before = await editorState(page);
  checkEditing(page, [before]);
  const height = Math.floor(before.save.bottom - 6);
  assert.ok(height > (before.save.top + before.save.bottom) / 2 && height > before.note.bottom - before.note.top);
  await page.resize(443, height, 443, 994);
  await page.frames();
  checkEditing(page, [await editorState(page)]);
}, { lang: 'en' });

async function checkSaveLabel(page, pane, split) {
  await page.resize(...pane);
  await page.ready('.cm-drawer .cm-act-item');
  await page.target(saveNote);
  const label = await page.evaluate(s => {
    const button = document.querySelector(s);
    const box = button.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(button);
    const lines = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
    return { text: button.innerText.trim(), split: document.querySelector('.cm-grid').getBoundingClientRect().right <=
        document.querySelector('.cm-drawer').getBoundingClientRect().left,
      lines: lines.map(r => [r.left, r.top, r.right, r.bottom]),
      fits: lines.every(r => r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1) };
  }, saveNote);
  assert.equal(label.split, split);
  assert.equal(label.text, 'Save');
  assert.ok(label.fits && label.lines.length === 1, 'Save must fit on one line ' + JSON.stringify(label));
  assert.deepEqual(writes(page.requests), []);
}

control(climate, 'English Save fits on one line on the cover', page => checkSaveLabel(page, cover, false), { lang: 'en' });
regression(climate, 'English Save stays on one line in the narrow side-by-side drawer', async page => {
  await checkSaveLabel(page, inner, true);
  await checkSaveLabel(page, rotated, true);
}, { lang: 'en' });

async function closePostcard(page, expected) {
  await page.resize(443, 851);
  await openPostcard(page);
  const close = '.cm-modal .cm-ribbon-head button';
  const { label, selection } = await page.evaluate(s => ({
    label: document.querySelector(s).innerText.trim(), selection: document.querySelector('.cm-heatmap-cell.selected').title,
  }), close);
  await page.tap(close, { scroll: false });
  await page.until(() => !document.querySelector('.cm-modal'));
  await page.ready('.cm-heatmap-cell.selected');
  assert.equal(await page.evaluate(() => document.querySelector('.cm-heatmap-cell.selected').title), selection);
  assert.equal(await page.back(), false);
  assert.deepEqual(writes(page.requests), []);
  assert.match(label, expected, 'Use the localized dismissal action on the postcard');
}

control(climate, 'Chinese postcard Close returns to the selected heatmap', page => closePostcard(page, /^关闭/));
regression(climate, 'English postcard dismissal reads Close and returns to the selected heatmap',
  page => closePostcard(page, /^Close\b/), { lang: 'en' });

// --state-only isolates the three save races and their controls.
const stateStart = cases.length;

async function openNote(page) {
  await page.resize(1024, 720);
  await page.ready('.cm-drawer .cm-act-item');
  await selectDay(page, day12);
  const date = await page.evaluate(() => document.querySelector('.cm-drawer-date').textContent);
  return page.requests.find(r => r.method === 'GET' && r.path === '/api/climate-map/day/' + date);
}

async function navigateAfterSave(page, when) {
  const detail = await openNote(page);
  const first = 'Morning walk', final = 'Evening walk';
  const submissions = () => writes(page.requests).map(r => [r.method, r.path, r.body.ownerNote, r.status]);
  const expected = [first, final].map(note => ['PUT', detail.path, note, 200]);
  const openChat = async () => {
    await page.tap('.cm-drawer > button.cm-btn');
    await page.ready(when === 'revoked' ? '.content[data-page=ask][data-session=signed-out] .settings-sign-in'
      : '.content[data-page=ask][data-session=ready] .conversation-layout[aria-busy=false]');
    assert.equal(await page.evaluate(() => !!document.querySelector('.cm-root')), false);
  };

  await page.type(draft, first);
  await page.duringRequest('GET', detail.path, () => page.tap(saveNote), async () => {
    assert.deepEqual(submissions(), [expected[0]]);
    await page.type(draft, final, { replace: true });
    await page.tap(saveNote);
    if (when !== 'settled') await openChat();
  });
  if (when === 'revoked') {
    await page.frames();
    const expired = page.requests.findIndex(r => r.status === 401);
    assert.ok(expired >= 0);
    assert.deepEqual(writes(page.requests.slice(expired + 1)), [], 'A revoked API cannot drain queued saves');
    return;
  }
  if (when === 'settled') {
    await page.ready('.cm-status-msg');
    await openChat();
  }
  // Give a queued PUT time to settle while still in Chat. Always read the
  // persisted revision, even if the write never arrived.
  const end = Date.now() + 2000;
  while (!writes(page.requests)[1]?.status && Date.now() < end) await delay(35);
  const persisted = (await page.readBack(detail)).ownerNote;
  await page.evaluate(() => history.back());
  await page.ready('.content[data-page=climate-map][data-session=ready] .cm-drawer .cm-act-item');
  await selectDay(page, day12);
  const displayed = await page.evaluate(s => document.querySelector(s).value, draft);
  assert.deepEqual({ submissions: submissions(), persisted, displayed }, { submissions: expected, persisted: final, displayed: final });
}

const withChat = { fixture: { chat: true } };
control(climate, 'two completed saves survive a trip to Chat and back', page => navigateAfterSave(page, 'settled'), withChat);
control(climate, 'a revoked connection cannot submit a queued note after sign-out',
  page => navigateAfterSave(page, 'revoked'), { embed: '', fixture: { chat: 'revoked' } });
regression(climate, 'switching to Chat during the first save refresh preserves the second save for the same owner',
  page => navigateAfterSave(page, 'pending'), withChat);

async function rejectNote(page, switchDay) {
  const detail = await openNote(page);
  const invalid = 'x'.repeat(1001);
  const feedback = () => page.evaluate(() => {
    const alert = document.querySelector('.cm-root [role=alert]');
    return { error: alert?.checkVisibility() ? alert.innerText.trim() : '', saved: !!document.querySelector('.cm-status-msg') };
  });
  await page.type(draft, invalid);
  await page.duringRequest('PUT', detail.path, () => page.tap(saveNote), async ({ body }) => {
    assert.equal(body.ownerNote, invalid);
    if (switchDay) await selectDay(page, '[data-climate-day$="-11"]');
  });
  // Weather controls remain disabled across days until the pending save settles.
  await page.ready('.cm-drawer .cm-weather-opt:enabled');
  assert.equal(writes(page.requests)[0].status, 400);
  assert.equal((await page.readBack(detail)).ownerNote, '');
  if (switchDay) {
    assert.deepEqual(await feedback(), { error: '', saved: false });
    assert.equal(await page.evaluate(s => document.querySelector(s).value, draft), '');
    await selectDay(page, day12);
  }
  assert.equal(await page.evaluate(s => document.querySelector(s).value, draft), invalid);
  const { error, saved } = await feedback();
  assert.equal(saved, false);
  assert.ok(error, 'The rejected draft must have a visible failure on its own day');
  await page.type(draft, 'Corrected note', { replace: true });
  await page.tap(saveNote);
  await page.ready('.cm-status-msg');
  assert.deepEqual(await feedback(), { error: '', saved: true });
  assert.equal((await page.readBack(detail)).ownerNote, 'Corrected note');
  assert.deepEqual(writes(page.requests).map(r => [r.method, r.path, r.status]),
    [['PUT', detail.path, 400], ['PUT', detail.path, 200]]);
}

control(climate, 'a rejected note on the current day shows its error and can be corrected', page => rejectNote(page, false));
regression(climate, 'a rejection while viewing another day follows the draft back to its own day', page => rejectNote(page, true));

async function editConfirmedEntry(page, switchFilter) {
  const form = '#sp-ledger .sp-row.confirmed .sp-form';
  const edit = '#sp-ledger .sp-row.confirmed button[aria-label=Edit]';
  const amount = form + ' input[name=amount]';
  const save = form + ' button[type=submit]';
  await page.resize(1024, 720);
  await page.type('.sp-search input', 'Stationery');
  await page.until(() => document.querySelectorAll('#sp-ledger .sp-row').length === 1);
  const month = await page.evaluate(() => document.querySelector('.sp-month input').value);
  const summary = page.requests.find(r => r.path === '/api/plugins/spending-ledger/summary' && r.query.from === month + '-01');
  const id = 'row-' + month + '-12';
  const path = '/api/plugins/spending-ledger/entries/' + id;
  await page.tap(edit);
  // Tab through currency to the native category picker and type H for Health.
  await page.tap(amount);
  await page.press('Tab', 9);
  await page.press('Tab', 9);
  assert.ok(await page.evaluate(s => document.activeElement === document.querySelector(s).elements.category, form));
  await page.press('KeyH', 72, 'h');
  await page.duringRequest('PATCH', path, () => page.tap(save), async ({ body }) => {
    assert.equal(body.category, 'health');
    if (switchFilter) {
      await page.tap('#sp-ledger [data-choice=detected]');
      await page.ready('#sp-ledger .sp-empty');
      await page.tap('#sp-ledger [data-choice=all]');
      await page.ready('#sp-ledger .sp-row.confirmed');
    }
  });
  // The refreshed chart reflects the saved row independently of the editor.
  await page.ready('.sp-legend [data-category=health]');
  if (!await page.evaluate(s => !!document.querySelector(s), form)) await page.tap(edit);
  await page.type(amount, '43', { replace: true });
  await page.tap(save);
  await page.until(() => document.querySelector('#sp-ledger .sp-row-total strong')?.textContent === 'CNY 43.00');
  assert.deepEqual(writes(page.requests).map(r => [r.method, r.path, r.status]), [['PATCH', path, 200], ['PATCH', path, 200]]);
  const entry = (await page.readBack(summary)).entries.find(row => row.id === id);
  assert.deepEqual([entry.merchant, entry.amount, entry.category], ['Stationery', 43, 'health'],
    'Changing only the amount must preserve the category saved by the first PATCH');
}

const withEntryEdit = { lang: 'en', fixture: { editEntry: true } };
control(ledger, 'an amount edit preserves the category saved before reopening the row',
  page => editConfirmedEntry(page, false), withEntryEdit);
regression(ledger, 'Pending then All during a category save cannot undo it on the next amount edit',
  page => editConfirmedEntry(page, true), withEntryEdit);

async function main() {
  assert.equal(JSON.parse(readFileSync(join(bundle, 'build-info.json'), 'utf8')).embedded, true);
  let failed = 0;
  const selected = process.argv.includes('--state-only') ? cases.slice(stateStart)
    : process.argv.includes('--mobile-only') ? cases.slice(mobileStart, stateStart)
    : process.argv.includes('--review-only') ? cases.slice(reviewStart, mobileStart) : cases;
  for (const item of selected) {
    if (process.argv.includes('--controls') && !item.control) continue;
    const title = [item.control ? 'control' : 'regression', item.route, item.name].join(' / ');
    try {
      console.log('RUN', title);
      await journey(item);
      console.log('PASS', title);
    } catch (error) {
      failed++;
      console.error('FAIL', title, error);
    }
  }
  if (failed) throw Error(failed + ' plugin fold journey(s) failed');
}

bounded('Electron startup', app.whenReady(), 10000).then(main).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  rmSync(scratch, { recursive: true, force: true });
  app.exit(process.exitCode || 0);
});
