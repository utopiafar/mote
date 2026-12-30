// Run from the repository root after building @mote/web with build:embedded.
// Use --controls to check the generated server, browser and healthy journeys separately.
require('./fixture-background.cjs');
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

function fixtureServer(requests, errors) {
  const respond = pluginFixture();
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
  return createServer(async (req, res) => {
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
        requests.push({ method: req.method, path, query: Object.fromEntries(url.searchParams), body });
        const data = respond(url, req.method, body);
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
}

// A new partition and API per journey, but the same live document throughout
// each fold. No replacement DOM, stylesheet, dimensions or ResizeObserver.
async function journey({ route, embed = 'mobile', lang = 'zh-CN', platform = 'android', run }) {
  const requests = [], errors = [];
  const server = fixtureServer(requests, errors);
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
  const resize = async (width, height) => {
    await send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, screenWidth: width, screenHeight: height, mobile: Boolean(embed),
    });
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
  const type = async (selector, text) => {
    await tap(selector);
    assert.ok(await evaluate(s => document.activeElement === document.querySelector(s), selector), 'Focus ' + selector);
    await send('Input.insertText', { text });
    await until((s, value) => document.querySelector(s).value === value, selector, text);
  };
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
    await bounded('interactions on ' + route, run({ evaluate, resize, insets, ready, until, target, tap, type, change, back, requests }), 20000);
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

async function main() {
  assert.equal(JSON.parse(readFileSync(join(bundle, 'build-info.json'), 'utf8')).embedded, true);
  let failed = 0;
  for (const item of cases) {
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
