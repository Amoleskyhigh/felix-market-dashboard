const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PORT = Number(process.env.PORT || 8899);
const SNAPSHOT_PATH = path.join(__dirname, 'docs', 'market-data-snapshot.json');
let lastGoodCreditSpread = null;
let lastPayloadCache = null;

// The breadth pages can be slow while the other market sources are fetched in
// parallel.  Give the scheduled snapshot job enough time to obtain a fresh
// source before falling back to the previous snapshot.
const API_BUDGET_MS = 20000;
const PACIFIC_TZ = 'America/Los_Angeles';

function pacificToday() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: PACIFIC_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function isFuturePacificDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date > pacificToday();
}

try {
  if (fs.existsSync(SNAPSHOT_PATH)) {
    const snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
    if (Number.isFinite(snap?.creditSpread?.value)) {
      lastGoodCreditSpread = {
        value: snap.creditSpread.value,
        symbol: snap.creditSpread.symbol || 'BAMLH0A0HYM2',
        asOf: snap.creditSpread.asOf || null,
        source: snap.creditSpread.source || 'snapshot-cache',
        stale: true
      };
    }
  }
} catch {}

function fetchURL(url, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchURL(res.headers.location, timeoutMs).then(resolve).catch(reject);
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`timeout ${timeoutMs}ms: ${url}`));
    });
    req.on('error', reject);
  });
}

async function fetchYahooChart(symbol, range = '1y', interval = '1d') {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=${range}&interval=${interval}`;
    const raw = await fetchURL(url);
    const data = JSON.parse(raw);
    const result = data?.chart?.result?.[0];
    if (!result) return null;
    const meta = result.meta || {};
    return {
      symbol,
      currentPrice: meta.regularMarketPrice ?? null,
      previousClose: meta.chartPreviousClose ?? null,
      timestamps: (result.timestamp || []).map(t => t * 1000),
      closes: result?.indicators?.quote?.[0]?.close || []
    };
  } catch {
    return null;
  }
}

async function fetchShillerPE() {
  const urls = [
    'https://www.multpl.com/shiller-pe/table/by-month',
    'https://r.jina.ai/http://www.multpl.com/shiller-pe/table/by-month'
  ];
  for (const url of urls) {
    try {
      const body = await fetchURL(url, 20000);
      const rows = [];
      const regex = url.startsWith('https://r.jina.ai/')
        ? /\|\s*([A-Z][a-z]{2}\s+\d{1,2},\s+\d{4})\s*\|\s*([\d]+(?:\.[\d]+)?)\s*\|/g
        : /<td>([A-Z][a-z]+\s+\d{1,2},\s+\d{4})<\/td>\s*<td>\s*[\s\S]*?([\d]+(?:\.[\d]+)?)\s*<\/td>/g;
      let m;
      while ((m = regex.exec(body)) !== null) {
        const value = Number.parseFloat(m[2]);
        if (Number.isFinite(value)) rows.push({ date: m[1], value });
      }
      const validRows = rows
        .map((row) => ({ ...row, parsed: new Date(row.date) }))
      .filter((row) => !Number.isNaN(row.parsed.getTime()) && !isFuturePacificDate(row.parsed.toISOString().slice(0, 10)))
        .sort((a, b) => b.parsed - a.parsed);
      if (!validRows.length) continue;
      const latest = validRows[0];
      const asOf = latest.parsed.toISOString().slice(0, 10);
      return {
        current: latest.value,
        history: validRows.slice(0, 120).map(({ date, value }) => ({ date, value })).reverse(),
        status: 'available',
        source: 'Multpl monthly table via Jina Reader',
        asOf,
        freshness: { asOf, maxAgeDays: 45, isFresh: true },
        sourceStatus: 'ok'
      };
    } catch {}
  }
  return { current: null, history: [], dailyHistory: [], status: 'unavailable', source: null, asOf: null,
    freshness: { asOf: null, maxAgeDays: 45, isFresh: false }, sourceStatus: 'failed' };
}

function normalizeShillerMetadata(input) {
  const shiller = input && typeof input === 'object' ? { ...input } : {};
  const history = Array.isArray(shiller.history) ? shiller.history.filter((row) => {
    if (!row || !Number.isFinite(Number(row.value))) return false;
    const parsed = new Date(row.date);
    return !Number.isNaN(parsed.getTime()) && !isFuturePacificDate(parsed.toISOString().slice(0, 10));
  }) : [];
  const latest = history.reduce((best, row) => {
    const parsed = new Date(row.date);
    return !best || parsed > best.parsed ? { row, parsed } : best;
  }, null);
  if (!latest) return { current: null, history: [], dailyHistory: [], status: 'unavailable', source: null, asOf: null,
    freshness: { asOf: null, maxAgeDays: 45, isFresh: false }, sourceStatus: 'failed' };
  const asOf = latest.parsed.toISOString().slice(0, 10);
  const today = pacificToday();
  const ageDays = Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86400000);
  const isFresh = ageDays >= 0 && ageDays <= 45;
  return { ...shiller, current: Number(latest.row.value), history, status: isFresh ? 'available' : 'stale',
    source: 'Multpl monthly table via Jina Reader', asOf,
    freshness: { asOf, ageDays, maxAgeDays: 45, isFresh }, sourceStatus: isFresh ? 'ok' : 'stale' };
}

async function fetchFearGreed() {
  try {
    const html = await fetchURL('https://feargreedmeter.com/');
    const m = html.match(/Fear\s+and\s+Greed\s+Index(?:\s+is\s+currently\s+at|:)\s*(\d{1,3})\s*\(([^)]+)\)/i)
      || html.match(/"value"\s*:\s*(\d{1,3})\s*,\s*"unitText"\s*:\s*"([^"]+)"/i);
    if (!m) return null;
    return { score: Math.max(0, Math.min(100, parseInt(m[1], 10))), rating: (m[2] || '').trim() };
  } catch {
    return null;
  }
}

async function fetchCreditSpread() {
  const urls = [
    'https://fred.stlouisfed.org/graph/fredgraph.csv?id=BAMLH0A0HYM2',
    'https://fred.stlouisfed.org/graph/fredgraph.csv?id=BAMLH0A0HYM2&cosd=2020-01-01',
    'https://fred.stlouisfed.org/series/BAMLH0A0HYM2/downloaddata/BAMLH0A0HYM2.csv'
  ];
  const parseCsv = (csv) => {
    const lines = csv.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 1; i--) {
      const parts = lines[i].split(',').map(s => s.replace(/"/g, '').trim());
      if (parts.length < 2) continue;
      const maybeDate = parts[0];
      const maybeValue = parts[1];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(maybeDate)) continue;
      const v = Number.parseFloat(maybeValue);
      if (Number.isFinite(v)) return { value: v, asOf: maybeDate };
    }
    return null;
  };

  for (const u of urls) {
    try {
      const csv = execFileSync('curl', ['-LfsS', '--max-time', '12', u], {
        encoding: 'utf8',
        timeout: 15000
      });
      const parsed = parseCsv(csv);
      if (parsed) {
        const result = {
          value: parsed.value,
          asOf: parsed.asOf,
          symbol: 'BAMLH0A0HYM2',
          source: 'FRED:curl-fallback',
          stale: false
        };
        lastGoodCreditSpread = result;
        return result;
      }
    } catch {}
  }

  for (const u of urls) {
    try {
      for (let attempt = 0; attempt < 1; attempt++) {
        const csv = await fetchURL(u, 4500);
        const parsed = parseCsv(csv);
        if (parsed) {
          const result = {
            value: parsed.value,
            asOf: parsed.asOf,
            symbol: 'BAMLH0A0HYM2',
            source: 'FRED:fredgraph.csv',
            stale: false
          };
          lastGoodCreditSpread = result;
          return result;
        }
      }
    } catch {}
  }

  if (lastGoodCreditSpread?.value != null) {
    return { ...lastGoodCreditSpread, stale: true, source: 'cache:lastGoodCreditSpread' };
  }
  return null;
}

function loadSnapshotFallback() {
  try {
    if (!fs.existsSync(SNAPSHOT_PATH)) return null;
    const snap = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
    return { ...snap, shiller: normalizeShillerMetadata(snap.shiller), stale: true, source: 'snapshot-fallback' };
  } catch {
    return null;
  }
}

function loadSnapshotCreditSpreadFallback() {
  const snap = loadSnapshotFallback();
  if (Number.isFinite(snap?.creditSpread?.value)) {
    return {
      value: snap.creditSpread.value,
      asOf: snap.creditSpread.asOf || null,
      symbol: snap.creditSpread.symbol || 'BAMLH0A0HYM2',
      source: snap.creditSpread.source || 'snapshot-fallback',
      stale: true
    };
  }
  return null;
}

function getCachedFallback() {
  return lastPayloadCache || loadSnapshotFallback() || { timestamp: Date.now(), stale: true, source: 'empty-fallback' };
}

async function fetchMarketBreadth() {
  const todayNY = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
  const valid = (value, asOf) => {
    if (!Number.isFinite(value) || value < 0 || value > 100 || !/^\d{4}-\d{2}-\d{2}$/.test(asOf || '')) return false;
    const age = (Date.parse(`${todayNY}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86400000;
    return Number.isFinite(age) && age >= 0 && age <= 3;
  };
  const pageDate = (raw) => {
    const text = raw.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&');
    const m = text.match(/(?:as of market close|Last updated:|on)\s*,?\s*([A-Z][a-z]+ \d{1,2}, \d{4})/i)
      || text.match(/(\d{4}-\d{2}-\d{2})/);
    if (!m) return null;
    const d = /^\d{4}-/.test(m[1]) ? new Date(`${m[1]}T00:00:00Z`) : new Date(m[1]);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  };
  const pages = [
    ['https://chartrow.com/sp500/market-breadth', /(\d+(?:\.\d+)?)%\s*of\s*eligible\s*members/i, 'ChartRow:S&P500 market breadth'],
    ['https://tradingtwohundred.com/', /(\d+(?:\.\d+)?)%\s+of\s+the\s+S&P\s*500\s+is\s+above\s+its\s+200-day\s+average/i, 'TradingTwoHundred:S&P500 breadth']
  ];
  for (const [url, pattern, source] of pages) {
    try {
      const raw = await fetchURL(url, 12000);
      const text = raw.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&');
      const m = text.match(pattern);
      const value = m ? Number(m[1]) : NaN;
      const asOf = pageDate(raw);
      if (valid(value, asOf)) return { value, source, asOf };
    } catch {}
  }
  try {
    const raw = await fetchURL('https://stockcharts.com/quotebrain/quotes?s=%24SPXA200R&f=json', 12000);
    const quote = JSON.parse(raw)?.[0];
    const value = Number(quote?.close);
    const asOf = String(quote?.time?.time || '').slice(0, 10);
    if (valid(value, asOf)) return { value, source: 'StockCharts:$SPXA200R', asOf };
  } catch {}
  return null;
}

async function fetchUsdTwd() {
  // Primary: Yahoo TWD=X
  const y = await fetchYahooChart('TWD=X');
  if (y?.currentPrice) return { ...y, source: 'Yahoo:TWD=X' };

  // Fallback: exchangerate.host
  try {
    const raw = await fetchURL('https://api.exchangerate.host/convert?from=USD&to=TWD');
    const j = JSON.parse(raw);
    const v = j?.result;
    if (Number.isFinite(v)) {
      return {
        symbol: 'USD/TWD',
        currentPrice: v,
        previousClose: null,
        timestamps: [Date.now()],
        closes: [v],
        source: 'exchangerate.host'
      };
    }
  } catch {}
  return null;
}

async function getAllData() {
  if (process.env.MARKET_DATA_FIXTURE) {
    return JSON.parse(fs.readFileSync(process.env.MARKET_DATA_FIXTURE, 'utf8'));
  }
  const [qqq, smh, boxx, spy, spx, ixic, sox, qld, vix, usdtwd, dxy, tnx, shiller, fearGreed, creditSpread, copper, breadth] = await Promise.all([
    fetchYahooChart('QQQ'), fetchYahooChart('SMH'), fetchYahooChart('BOXX'), fetchYahooChart('SPY'), fetchYahooChart('^GSPC'),
    fetchYahooChart('^IXIC'), fetchYahooChart('^SOX'), fetchYahooChart('QLD'), fetchYahooChart('^VIX'), fetchUsdTwd(),
    fetchYahooChart('DX-Y.NYB'), fetchYahooChart('^TNX'), fetchShillerPE(), fetchFearGreed(), fetchCreditSpread(),
    fetchYahooChart('HG=F'), fetchMarketBreadth()
  ]);

  // Recover each metric independently from the last validated snapshot when
  // a provider returns null quickly. Keep provenance explicit for downstream
  // QA/UI instead of publishing a structurally incomplete payload.
  const cached = loadSnapshotFallback() || {};
  const cachedMetric = (live, key, field = 'currentPrice') => {
    if (live && Number.isFinite(live[field])) return { value: live, cached: false };
    const old = cached[key];
    if (old && Number.isFinite(old[field])) {
      return { value: { ...old, stale: true, source: 'snapshot-cache' }, cached: true };
    }
    return { value: live, cached: false };
  };
  const qqqM = cachedMetric(qqq, 'qqq');
  const smhM = cachedMetric(smh, 'smh');
  const boxxM = cachedMetric(boxx, 'boxx');
  const spyM = cachedMetric(spy, 'spy');
  const spxM = cachedMetric(spx, 'spx');
  const ixicM = cachedMetric(ixic, 'ixic');
  const soxM = cachedMetric(sox, 'sox');
  const qldM = cachedMetric(qld, 'qld');
  const vixM = cachedMetric(vix, 'vix');
  const usdtwdM = cachedMetric(usdtwd, 'usdtwd');
  const dxyM = cachedMetric(dxy, 'dxy');
  const tnxM = cachedMetric(tnx, 'tnx');
  const copperM = cachedMetric(copper, 'copper');
  const breadthM = cachedMetric(breadth, 'breadth', 'value');
  const fearGreedValue = fearGreed && Number.isFinite(fearGreed.score)
    ? fearGreed
    : (cached.fearGreed && Number.isFinite(cached.fearGreed.score)
      ? { ...cached.fearGreed, stale: true, source: 'snapshot-cache' }
      : fearGreed);

  const resolvedCreditSpread = creditSpread || lastGoodCreditSpread || loadSnapshotCreditSpreadFallback();
  const liveShiller = normalizeShillerMetadata(shiller);
  const cachedShiller = normalizeShillerMetadata(cached.shiller);
  // Shiller PE is a slow-moving monthly series. If both live providers fail,
  // carry forward the last validated observation with explicit provenance.
  const normalizedShiller = liveShiller.current != null
    ? liveShiller
    : (cachedShiller.current != null
      ? { ...cachedShiller, sourceStatus: 'snapshot-cache', source: cachedShiller.source || 'Multpl monthly table via Jina Reader' }
      : liveShiller);
  const sourceStatus = {};
  for (const [key, meta] of Object.entries({ qqq: qqqM, smh: smhM, boxx: boxxM, spy: spyM, spx: spxM, ixic: ixicM, sox: soxM, qld: qldM, vix: vixM, usdtwd: usdtwdM, dxy: dxyM, tnx: tnxM, copper: copperM, breadth: breadthM })) {
    sourceStatus[key] = meta.cached ? 'snapshot-cache' : (meta.value ? 'live' : 'unavailable');
  }
  sourceStatus.fearGreed = fearGreedValue?.source === 'snapshot-cache' ? 'snapshot-cache' : (fearGreedValue ? 'live' : 'unavailable');
  const payload = { qqq: qqqM.value, smh: smhM.value, boxx: boxxM.value, spy: spyM.value, spx: spxM.value, ixic: ixicM.value, sox: soxM.value, qld: qldM.value, vix: vixM.value, usdtwd: usdtwdM.value, twd: usdtwdM.value, dxy: dxyM.value, tnx: tnxM.value, shiller: normalizedShiller, fearGreed: fearGreedValue, creditSpread: resolvedCreditSpread, copper: copperM.value, breadth: breadthM.value, sourceStatus, timestamp: Date.now() };
  if (isHealthyPayload(payload)) lastPayloadCache = payload;
  return payload;
}

function isHealthyPayload(d) {
  return !!(d && d.qqq?.currentPrice && d.smh?.currentPrice && d.vix?.currentPrice && d.shiller?.current && d.creditSpread?.value);
}

const server = http.createServer(async (req, res) => {
  try {
    const urlPath = req.url.split('?')[0];
    if (urlPath === '/api/data') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      const data = await Promise.race([
        getAllData(),
        new Promise((resolve) => setTimeout(() => resolve(getCachedFallback()), API_BUDGET_MS))
      ]);
      res.end(JSON.stringify(data));
      return;
    }
    if (urlPath === '/api/health') {
      if (process.env.MARKET_DATA_FIXTURE) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, fixture: true, timestamp: Date.now() }));
        return;
      }
      const cached = getCachedFallback();
      const ageMs = Date.now() - (cached?.timestamp || 0);
      const ok = isHealthyPayload(cached);
      res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok, timestamp: Date.now(), ageMs, stale: ageMs > API_BUDGET_MS, source: cached?.source || 'live-cache' }));
      return;
    }

    // Static assets are often fetched with a cache-busting query string.
    // Use the pathname parsed above so `forward-pe-history.json?t=...` maps
    // to the real file instead of a literal filename containing `?t=`.
    let filePath = urlPath === '/' ? '/market-dashboard.html' : urlPath;
    filePath = path.join(__dirname, filePath);
    const ext = path.extname(filePath);
    const mimeTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
    try {
      const content = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'text/plain' });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: String(err && err.message ? err.message : err) }));
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`Market Dashboard server http://localhost:${PORT}`));
