// Generated Central responses for the embedded bundle. Use the dates the pages
// actually request, including the previous month fetched by the ledger.
const captureId = '10000000-0000-4000-8000-000000000012';
const chatId = '10000000-0000-4000-8000-000000000001';
const project = 'GeneratedCrossPlatformCalendarSynchronizationPerformanceInvestigation';
const topic = 'CrossPlatformCalendarSynchronization';
const endpoints = [
  '/api/climate-map/month', '/api/plugins/life-pulse/summary', '/api/plugins/spending-ledger/summary',
  '/api/plugins/time-allocation/summary', '/api/plugins/browsing-footprint/summary',
];

function dates(period) {
  const start = Date.parse(period + (period.length === 4 ? '-01-01' : '-01'));
  const days = [];
  for (let time = start; ; time += 86400000) {
    const date = new Date(time).toISOString().slice(0, 10);
    if (!date.startsWith(period)) return days;
    days.push(date);
  }
}

function climateDay(date, today, edits) {
  const future = date > today;
  const edit = edits.get(date);
  const weather = future ? 'blank' : edit?.weather ?? ['flow', 'bright', 'calm', 'steady', 'tense', 'drained'][Number(date.slice(-2)) % 6];
  const long = date.endsWith('-13');
  const at = date + (edit?.analyzed ? 'T14:00:00Z' : 'T10:00:00Z');
  return {
    date, weather, keyword: future ? '' : edit?.analyzed ? '复盘' : '专注', energy: future ? null : 82, pressure: future ? null : 65,
    summary: future ? '' : '上午完成日历设计，下午复盘。', highlight: future ? null : '完成初稿',
    source: future ? 'empty' : edit && !edit.analyzed ? 'mixed' : 'inferred', analysisState: future ? 'quiet' : 'analyzed',
    analyzedAt: future ? null : at, updatedAt: at, ownerNote: edit?.ownerNote ?? '',
    activityMix: future ? { create: 0, collab: 0, life: 0, chores: 0 } : { create: 60, collab: 20, life: 15, chores: 5 },
    activities: future ? [] : [{ time: '10:00', category: 'create',
      title: edit?.analyzed ? 'Revised activity for ' + date : long ? project : '完成初稿' }],
    evidenceCount: future ? 0 : 1,
    evidence: future ? [] : [{ ref: 'capture:' + captureId, kind: 'note', label: long ? project.slice(0, 55) : '项目手记',
      time: '10:00', excerpt: 'Generated calendar notes for ' + date }],
  };
}

function climate(period, today, timeZone, edits) {
  const counts = { flow: 0, bright: 0, calm: 0, steady: 0, tense: 0, drained: 0, blank: 0 };
  const days = dates(period).map(date => {
    const day = climateDay(date, today, edits);
    counts[day.weather]++;
    // Month/year summaries omit the evidence payload. Only the day read supplies it.
    return { ...day, evidence: [], activities: [] };
  });
  return {
    year: Number(period.slice(0, 4)), month: Number(period.slice(5)), timeZone, today, days, modelConfigured: false,
    summary: { counts, recordedDays: days.length - counts.blank, blankDays: 0, sunnyDays: counts.flow + counts.bright + counts.calm,
      stormDays: counts.tense, avgEnergy: 82, avgPressure: 65 },
  };
}

function evidenceId(index) {
  return index ? '20000000-0000-4000-8000-' + String(index).padStart(12, '0') : captureId;
}

function pulseEvidence(date, index = 0) {
  const id = evidenceId(index);
  return { id: 'capture:' + id, kind: 'capture', title: 'Generated project note' + (index ? ' ' + (index + 1) : ''),
    excerpt: 'Review the calendar', occurredAt: date + 'T10:' + String(index).padStart(2, '0') + ':00Z',
    sourceLabel: 'Fixture', openTarget: { kind: 'capture', id } };
}

function pulseMonth(period, timeZone, compareMode, counts) {
  const month = dates(period);
  const date = period + '-12';
  const evidence = pulseEvidence(date);
  const compare = compareMode !== 'none';
  const metric = value => ({ value, previousValue: compare ? 0 : null, delta: compare ? value : null,
    deltaPct: null, sparkline: month.map(d => d === date ? value : 0) });
  return {
    granularity: 'month', periodKey: period, timeZone, from: month[0], to: month.at(-1), today: date, modelConfigured: false,
    compareMode, comparePeriodKey: compare ? new Date(Date.parse(month[0]) - 86400000).toISOString().slice(0, 7) : null,
    compareFrom: null, compareTo: null, activeDays: 1, totalDays: month.length, streakDays: 1,
    kpis: Object.fromEntries(Object.entries(counts).map(([key, n]) => [key, metric(n)])),
    sourceBreakdown: [{ key: 'capture', count: counts.records, pct: 100 }], monthlySeries: [], hourlyPulse: [], timelineNodes: [],
    dailySeries: month.map(d => ({ date: d, compareTotal: compare ? 0 : null, ...(d === date
      ? { ...counts, total: counts.records + counts.milestones + counts.insights }
      : { records: 0, memories: 0, insights: 0, milestones: 0, total: 0 }) })),
    brief: { granularity: 'month', periodKey: period, timeZone, source: 'deterministic', headline: '完成初稿',
      summary: '整理了日历设计资料。', stale: false, inputHash: 'fixture', analyzedAt: null, updatedAt: evidence.occurredAt,
      insights: [], milestones: [{ id: 'first', title: '初稿', category: '项目', date, detail: '完成图表', evidenceIds: [evidence.id] }] },
    evidenceIndex: { [evidence.id]: evidence },
  };
}

function spending(range, saved, evidenceRows, ledgerRows) {
  const entries = ['Stationery', 'Cafe'].map((merchant, i) => {
    const date = range.from.slice(0, 8) + (12 + i);
    const id = 'row-' + date;
    if (ledgerRows.has(id)) return ledgerRows.get(id);
    const at = date + 'T10:00:00Z';
    const row = { id, merchant, date, occurredAt: at, amount: 28 + i, currency: 'CNY', category: i ? 'dining' : 'shopping',
      channel: 'Card', status: 'confirmed', evidenceId: captureId, evidenceExcerpt: 'Generated receipt for ' + merchant,
      itemSummary: i ? 'Coffee' : 'Notebook', source: 'inferred', ownerNote: '', createdAt: at, updatedAt: at };
    ledgerRows.set(id, row);
    return row;
  });
  for (let i = 1; i < evidenceRows; i++) {
    const merchant = 'Bookstore ' + (i + 1);
    entries.push({ ...entries[0], id: entries[0].id + '-' + i, merchant, evidenceId: evidenceId(i),
      evidenceExcerpt: 'Generated receipt for ' + merchant });
  }
  entries.push(...saved.filter(row => row.date >= range.from && row.date <= range.to));
  const totals = key => Object.values(Object.groupBy(entries, row => row[key])).map(rows => ({
    [key]: rows[0][key], total: rows.reduce((sum, row) => sum + row.amount, 0), currency: rows[0].currency, count: rows.length,
  }));
  return { ...range, entries, defaultCurrency: 'CNY', monthlyBudget: 1000, dailyTotals: totals('date'),
    totalsByCurrency: totals('currency'), byCategory: totals('category'), topMerchants: totals('merchant') };
}

function browsing(range) {
  const date = range.to;
  const at = date + 'T10:00:00Z';
  const app = { appName: 'Browser', appId: 'test.browser' };
  const items = ['article', 'product'].map((kind, i) => ({
    id: 'item-' + i, date, capturedAt: at, platform: 'android', deviceId: 'fixture', ...app, kind, title: i ? 'Notebook' : project,
    summary: 'Generated ' + kind, topic, evidenceId: captureId, url: null, source: 'inferred', createdAt: at, updatedAt: at,
  }));
  return { ...range, items, totalItems: 2, byApp: [{ ...app, count: 2 }], topTopics: [{ topic, count: 2 }],
    byKind: { post: 0, product: 1, article: 1, video: 0, webpage: 0, chat_topic: 0, other: 0 },
    digests: [{ date, timeZone: range.timeZone, headline: '日历项目', summary: '阅读项目文章，查看笔记本。',
      topTopics: [topic], itemCount: 2, analyzedAt: at, updatedAt: at }] };
}

function allocation(range, category) {
  const totalMeasuredMs = 5400000;
  const apps = [{ appName: 'Calendar', appId: 'dev.example.' + project, platform: 'android', durationMs: totalMeasuredMs, category }];
  const categories = { communication: 0, learning: 0, work: 0, shopping: 0, entertainment: 0, life: 0, other: 0, [category]: totalMeasuredMs };
  const at = range.to + 'T10:00:00Z';
  return { ...range, totalMeasuredMs, totalMediaPlaybackMs: 0, categories, topApps: apps, overrides: [],
    days: [{ date: range.to, timeZone: range.timeZone, totalMeasuredMs, mediaPlaybackMs: 0, categories, apps, summary: '处理 ' + project,
      focusInsight: '连续专注 90 分钟', source: 'inferred', analyzedAt: at, updatedAt: at }] };
}

function pluginFixture({ analysis = false, manualEntry = false, longEvidence = false, chat = false, editEntry = false } = {}) {
  const edits = new Map();
  const ledgerRows = new Map();
  const saved = [];
  const evidenceRows = longEvidence ? 16 : 1;
  const counts = { records: longEvidence ? evidenceRows : 3, memories: 0, milestones: 1, insights: 1 };
  let today, category = 'work';
  return (url, method, body) => {
    const path = url.pathname;
    const { year, month, tz, period, compare, from, to, date } = Object.fromEntries(url.searchParams);
    const range = { from, to, today: to, timeZone: tz, modelConfigured: false };
    if (method === 'PUT' && path.startsWith('/api/climate-map/day/')) {
      if (body.ownerNote?.length > 1000) return { statusCode: 400, error: 'validation' };
      const day = path.split('/').at(-1);
      edits.set(day, { ...edits.get(day), ...body });
    } else if (analysis && method === 'POST' && path === '/api/climate-map/analyze') {
      // A month run revises the 12th. Its new activity is absent from the month summary.
      const day = body.date ?? body.year + '-' + String(body.month).padStart(2, '0') + '-12';
      edits.set(day, { ...edits.get(day), analyzed: true, weather: 'tense' });
      return { analyzed: [climateDay(day, today, edits)], skipped: [], failed: [] };
    } else if (editEntry && method === 'PATCH' && path.startsWith('/api/plugins/spending-ledger/entries/')) {
      const entry = ledgerRows.get(path.split('/').at(-1));
      if (!entry) throw Error('Unknown ledger entry ' + path);
      return Object.assign(entry, body);
    } else if (manualEntry && method === 'POST' && path === '/api/plugins/spending-ledger/entries') {
      const at = body.date + 'T12:00:00Z';
      const entry = { ...body, id: 'manual-' + saved.length, channel: body.channel ?? 'Manual', occurredAt: at,
        status: 'confirmed', source: 'owner', evidenceId: null, evidenceExcerpt: '', ownerNote: '', createdAt: at, updatedAt: at };
      saved.push(entry);
      return entry;
    } else if (method === 'PUT' && path === '/api/plugins/time-allocation/overrides') {
      category = body.category;
      return { ok: true };
    } else if (method !== 'GET') throw Error('Unexpected write to ' + path);
    if (chat) {
      if (path === '/api/conversations/main') return chat === 'revoked'
        ? { statusCode: 401, error: 'connection_revoked' } : { id: chatId };
      if (path === '/api/conversations/' + chatId) return { id: chatId, scope: {}, revision: 1, turns: [], nextCursor: null };
      if (path === '/api/conversations/' + chatId + '/assistant-tasks') return { items: [] };
    }
    if (path.startsWith('/api/climate-map/day/')) return climateDay(path.split('/').at(-1), today, edits);
    switch (path) {
      case '/api/nav-state': return { revisions: {}, badges: { ideas: 0, connections: false } };
      case '/api/devices': return { items: [] };
      case '/api/configuration': return { domains: [] };
      case '/api/ui/plugin-pages': return { pages: [] };
      case '/api/status': return { profile: 'test', agent: { configured: false }, serverTime: new Date().toISOString() };
      case '/api/features': return { schemaVersion: 1, revision: 1, features: [], capabilities: endpoints.map(endpoint => ({
        featureId: 'mote.' + endpoint.split('/').at(-2), id: 'http:GET:' + endpoint, version: '1', surface: 'data', state: 'active',
      })) };
      case '/api/operations/changes': return { ids: [], cursor: 0, hasMore: false, reset: false };
      case '/api/actions/by-evidence/' + captureId: return { items: [], hasMore: false };
      case '/api/capture-browser/' + captureId: return {
        id: captureId, source: 'note', platform: 'import', capturedAt: '2026-06-12T10:00:00Z', appName: 'Notes',
        deviceId: 'fixture', deviceName: 'Test', windowTitle: 'Calendar', ocrText: 'Generated calendar original',
        indexingStatus: 'pending', durationMs: 0, blobHash: null, privacy: { redacted: false, mode: 'standard' },
        deletion: { available: true, kind: 'capture' },
      };
      case '/api/climate-map/month': {
        const key = year + '-' + month.padStart(2, '0');
        today ??= key + '-24';
        return { ...climate(key, today, tz, edits), modelConfigured: analysis };
      }
      case '/api/climate-map/year': return climate(year, today, tz, edits);
      case '/api/climate-map/settings': return { timeZone: 'Asia/Shanghai', honestBlank: true,
        sources: { notes: true, calendar: true, recordings: true, captures: true, chat: true, memories: true } };
      case '/api/plugins/life-pulse/summary': return pulseMonth(period, tz, compare, counts);
      case '/api/plugins/life-pulse/evidence': return { date, timeZone: tz, counts,
        items: Array.from({ length: evidenceRows }, (_, i) => pulseEvidence(date, i)), brief: null };
      case '/api/plugins/spending-ledger/summary': return spending(range, saved, evidenceRows, ledgerRows);
      case '/api/plugins/browsing-footprint/summary': return browsing(range);
      case '/api/plugins/time-allocation/summary': return allocation(range, category);
      default: throw Error('Unexpected read of ' + path);
    }
  };
}

module.exports = { pluginFixture, project, topic };
