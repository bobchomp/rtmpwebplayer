// Shared helpers for the automated tests (run with `npm test` in backend/).
// Each test file runs in its own process with its own throwaway data folder,
// so nothing here touches backend/data.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SECRET = 'S'.repeat(43);
const OTHER_SECRET = 'T'.repeat(43);
const SESSION_SECRET = 'test-session-secret';

// Every throwaway folder is deleted when the test process ends.
const tempDirs = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
process.on('exit', () => tempDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

// A fresh data folder for this process, set before any app module loads.
function useTempData(db = baseDb()) {
  const dir = tempDir('rwp-test-');
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(db));
  process.env.RWP_DATA_DIR = dir;
  process.env.NODE_ENV = 'test';
  return dir;
}

// Two accounts: org1 (tokens channel c1 with an audio output, a signing
// secret, owner u1) and org2 (channel c2, its own secret).
function baseDb() {
  const now = new Date().toISOString();
  return {
    users: { u1: { id: 'u1', email: 'owner@example.test', name: 'Owner', org: 'org1', role: 'owner', disabled: false } },
    orgs: { org1: { id: 'org1', name: 'Club', features: { signedTokens: true } }, org2: { id: 'org2', name: 'Other' } },
    tokenSettings: {
      org1: { secret: SECRET, secretCreatedAt: now, domains: ['localhost'] },
      org2: { secret: OTHER_SECRET, secretCreatedAt: now, domains: [] },
    },
    channels: {
      c1: { id: 'c1', name: 'Club TV', owner: 'org1', streamKey: 'key1', websiteMode: 'tokens', outputs: [{ id: 'a1', type: 'audio', enabled: true }], isLive: false, promptTitles: false, promptThumbnail: false },
      c2: { id: 'c2', name: 'Other TV', owner: 'org2', streamKey: 'key2', websiteMode: 'tokens', outputs: [], isLive: false },
    },
  };
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function sign(claims, secret = SECRET, header = { alg: 'HS256', typ: 'JWT' }) {
  const h = b64(header), c = b64(claims);
  return `${h}.${c}.${crypto.createHmac('sha256', secret).update(`${h}.${c}`).digest('base64url')}`;
}
const nowS = () => Math.floor(Date.now() / 1000);
function playerToken(sub = 'fan1', extra = {}, secret) {
  return sign({ sub, ch: 'c1', iat: nowS(), exp: nowS() + 3600, match: 'Home v Away', ...extra }, secret);
}
function statsToken(extra = {}, secret) {
  return sign({ scope: 'stats:read', iat: nowS(), exp: nowS() + 60, ...extra }, secret);
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// The whole app in a child process, on its own port and data folder, with
// a signed-in dashboard session for u1 (cookie below).
// `files`: more data files to start with, e.g. { 'plays.json': {...} }.
// `env`: more settings, e.g. { HLS_INTERNAL_URL } for a stand-in RTMP server.
async function startServer(db = baseDb(), files = {}, env = {}) {
  const dir = tempDir('rwp-server-');
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(db));
  Object.entries(files).forEach(([name, data]) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data)));
  const sid = 'test-session';
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({
    [sid]: { cookie: { originalMaxAge: 1e9, expires: new Date(Date.now() + 1e9).toISOString(), httpOnly: true, path: '/' }, isAdmin: true, account: 'org1', userId: 'u1', email: 'owner@example.test' },
  }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
    env: {
      PATH: process.env.PATH, RWP_DATA_DIR: dir, PORT: String(port), NODE_ENV: 'test',
      SESSION_SECRET, WEBHOOK_SECRET: 'testsecret', PUBLIC_HOST: '127.0.0.1', ALLOWED_EMBED_DOMAINS: 'localhost',
      HLS_INTERNAL_URL: 'http://127.0.0.1:9', LIVE_DELAY_MS: '0', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start:\n' + log)), 15000);
    const onData = (d) => { log += d; if (/listening on/.test(log)) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited (${code}):\n${log}`)); });
  });
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(sid).digest('base64').replace(/=+$/, '');
  const cookie = `rwp.sid=${encodeURIComponent(`s:${sid}.${mac}`)}`;
  const url = `http://127.0.0.1:${port}`;
  return {
    url, dir, cookie,
    readDb: () => JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8')),
    // Signed-in dashboard request.
    api: (p, opts = {}) => fetch(url + p, { ...opts, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(opts.headers || {}) } }),
    stop: () => new Promise((resolve) => { child.removeAllListeners('exit'); child.once('exit', resolve); child.kill('SIGTERM'); }),
  };
}

module.exports = { SECRET, OTHER_SECRET, useTempData, baseDb, sign, nowS, playerToken, statsToken, startServer };
