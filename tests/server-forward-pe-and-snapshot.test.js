'use strict';

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function request(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => body += chunk);
      response.on('end', () => resolve({ statusCode: response.statusCode, headers: response.headers, body }));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error(`timeout: ${url}`)));
  });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), 10000);
    child.stdout?.on('data', chunk => stdout += chunk);
    child.stderr?.on('data', chunk => stderr += chunk);
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function waitForServer(port, child) {
  let lastError;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`market server exited early with ${child.exitCode}`);
    try {
      await request(`http://127.0.0.1:${port}/api/health`);
      return;
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  throw lastError || new Error('market server did not start');
}

function validSnapshot() {
  const chart = value => ({ currentPrice: value, previousClose: value, timestamps: [Date.now()], closes: [value] });
  return {
    spy: chart(1), qqq: chart(2), smh: chart(3), vix: chart(4), dxy: chart(5), tnx: chart(6),
    fearGreed: { score: 50 }, creditSpread: { value: 3.12 },
    shiller: {
      current: 30, history: [{ date: '2026-11-23', value: 30 }],
      dailyHistory: [],
      status: 'available', source: 'test', asOf: '2026-11-23',
      freshness: { asOf: '2026-11-23', ageDays: 8, maxAgeDays: 45, isFresh: true },
      sourceStatus: 'ok'
    },
    breadth: { value: 60 }, usdtwd: chart(30), copper: chart(4), timestamp: Date.now(),
    padding: 'x'.repeat(6000)
  };
}

async function main() {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'market-api-fixture-'));
  const fixturePath = path.join(fixtureDir, 'market-data.json');
  fs.writeFileSync(fixturePath, JSON.stringify(validSnapshot()));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const marketServer = spawn(process.execPath, ['market-server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), MARKET_DATA_FIXTURE: fixturePath },
    stdio: 'ignore'
  });
  try {
    await waitForServer(port, marketServer);
    const response = await request(`http://127.0.0.1:${port}/forward-pe-history.json?t=cache-bust`);
    assert.equal(response.statusCode, 200);
    assert.match(response.headers['content-type'] || '', /application\/json/);
    const history = JSON.parse(response.body);
    assert.ok(Array.isArray(history.snapshots) && history.snapshots.length > 0);
    assert.deepEqual(Object.keys(history.snapshots.at(-1).etfs).sort(), ['IGV', 'QQQ', 'SMH', 'SPY']);
  } finally {
    marketServer.kill();
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forward-pe-snapshot-'));
  const output = path.join(tempDir, 'market-data-snapshot.json');
  const previous = {
    creditSpread: { value: 3.5, asOf: '2026-08-22', symbol: 'BAMLH0A0HYM2', source: 'prior-snapshot', stale: false }
  };
  fs.writeFileSync(output, JSON.stringify(previous));
  const fixture = JSON.stringify(validSnapshot());
  const api = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(fixture);
  });
  try {
    const apiPort = await listen(api);
    const result = await run('bash', ['scripts/update-snapshot-safe.sh'], {
      cwd: ROOT,
      env: { ...process.env, CURL_URL: `http://127.0.0.1:${apiPort}/api/data`, OUT: output },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const saved = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.deepEqual(saved.creditSpread, {
      value: 3.12, asOf: '2026-08-22', symbol: 'BAMLH0A0HYM2', source: 'prior-snapshot', stale: false
    });
  } finally {
    await close(api);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  console.log('server static forward P/E and snapshot fallback tests passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
