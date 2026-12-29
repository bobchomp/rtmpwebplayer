// Find the viewer with clips sent straight from the admin's browser, on the
// upload address (findUploads.js, uploadHost.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const h = require('./helpers');

h.useTempData();
const st = require('../src/signedTokens');
const watermark = require('../src/public/watermark-code');

const UPLOAD_HOST = 'upload.test';
const SITE = 'https://localhost';
const KEY = 'test-watermark-key';
const W = 1280;
const H = 720;
const FAN = 'member-0003';
const fans = Array.from({ length: 12 }, (_, i) => `member-${String(i).padStart(4, '0')}`);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rwp-uploads-test-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

let seed = 7;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
function frame(code, shift = 0) {
  const p = watermark.pattern(code);
  const a = watermark.STRENGTH;
  const out = Buffer.alloc(W * H);
  for (let y = 0; y < H; y++) {
    const gy = Math.min(watermark.GH - 1.001, Math.max(0, (y + 0.5) / H * watermark.GH - 0.5));
    const y0 = Math.floor(gy), fy = gy - y0;
    for (let x = 0; x < W; x++) {
      const v = 90 + 60 * Math.sin((x + shift) / 170) + 30 * Math.cos(y / 110) + (rand() - 0.5) * 6;
      const gx = Math.min(watermark.GW - 1.001, Math.max(0, (x + 0.5) / W * watermark.GW - 0.5));
      const x0 = Math.floor(gx), fx = gx - x0;
      const at = (cx, cy) => (p[cy * watermark.GW + cx] > 0 ? 255 : 0);
      const mark = at(x0, y0) * (1 - fx) * (1 - fy) + at(x0 + 1, y0) * fx * (1 - fy) + at(x0, y0 + 1) * (1 - fx) * fy + at(x0 + 1, y0 + 1) * fx * fy;
      out[y * W + x] = Math.max(0, Math.min(255, Math.round(v * (1 - a) + mark * a)));
    }
  }
  return out;
}
function png(raw, name) {
  const file = path.join(work, name);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${W}x${H}`, '-i', 'pipe:0', file], { input: raw });
  return file;
}

const nowS = () => Math.floor(Date.now() / 1000);
function uploadToken(extra = {}, secret) {
  return h.sign({ scope: 'find:upload', ch: 'c1', jti: crypto.randomUUID(), iat: nowS(), exp: nowS() + 600, ...extra }, secret);
}

let app;
let shots;
test.before(async () => {
  const db = h.baseDb();
  db.tokenSettings.org1.watermarkKey = KEY;
  db.channels.c1.watermarkCode = true;
  const now = new Date().toISOString();
  const plays = fans.map((v, i) => ({ id: `p${i}`, owner: 'org1', channelId: 'c1', platform: 'website', viewerId: v, firstPlayAt: now, latestPlayAt: now }));
  const old = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  const searches = {
    find_wasreading: { id: 'find_wasreading', account: 'org1', channelId: 'c1', status: 'reading', createdAt: now, files: [] },
    find_tooold: { id: 'find_tooold', account: 'org1', channelId: 'c1', status: 'queued', createdAt: old, files: [] },
    find_longdone: { id: 'find_longdone', account: 'org1', channelId: 'c1', status: 'done', createdAt: old, finishedAt: old, result: {} },
  };
  app = await h.startServer(db, { 'plays.json': { plays }, 'find-searches.json': { searches, usedJti: {} } }, { UPLOAD_HOST, RWP_UPLOAD_STALL_MS: '1500' });
  const code = st.watermarkCode('org1', 'c1', FAN, KEY);
  shots = [0, 1].map((i) => png(frame(code, i * 40), `shot${i}.png`));
});
test.after(() => app.stop());

// A request to the upload address (Host: upload.test).
function raw(method, p, { headers = {}, body = null, host = UPLOAD_HOST } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(app.url + p);
    const req = http.request({ method, host: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Host: host, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function upload(files, { token = uploadToken(), origin = SITE, host } = {}) {
  const form = new FormData();
  files.forEach((f) => form.append('files', new Blob([fs.readFileSync(f)]), path.basename(f)));
  const r = new Response(form);
  const body = Buffer.from(await r.arrayBuffer());
  const headers = { 'Content-Type': r.headers.get('content-type'), 'Content-Length': body.length };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (origin) headers.Origin = origin;
  return raw('POST', '/api/viewing/c1/find/uploads', { headers, body, host });
}

const result = (id, token = h.statsToken()) => fetch(`${app.url}/api/viewing/c1/find/${id}`, { headers: { Authorization: `Bearer ${token}` } })
  .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

async function waitFor(id, done = (j) => j.status === 'done' || j.status === 'failed') {
  for (let i = 0; i < 100; i++) {
    const r = await result(id);
    if (r.status === 200 && done(r.json)) return r.json;
    await new Promise((res) => setTimeout(res, 300));
  }
  throw new Error('search never finished');
}

test('the upload address answers only the upload route', async () => {
  assert.equal((await raw('GET', '/')).status, 404);
  assert.equal((await raw('GET', '/dashboard')).status, 404);
  assert.equal((await raw('GET', '/api/viewing/c1/find/x', { headers: { Authorization: `Bearer ${h.statsToken()}` } })).status, 404, 'results only on the main address');
  assert.equal((await raw('GET', '/api/viewing/c1/find/uploads')).status, 404);
  // And the main address doesn't take uploads.
  assert.equal((await upload(shots, { host: '127.0.0.1' })).status, 404);
});

test('cross-origin: the club site\'s domains only', async () => {
  const ok = await raw('OPTIONS', '/api/viewing/c1/find/uploads', { headers: { Origin: SITE, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers['access-control-allow-origin'], SITE);
  assert.match(ok.headers['access-control-allow-headers'], /Authorization/);
  assert.equal(ok.headers['access-control-allow-methods'], 'POST');
  const other = await raw('OPTIONS', '/api/viewing/c1/find/uploads', { headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(other.status, 403);
  assert.equal(other.headers['access-control-allow-origin'], undefined);
  const post = await upload(shots, { origin: 'https://evil.example' });
  assert.equal(post.status, 403);
  // Errors from the allowed domain carry CORS too, with Retry-After readable.
  const noToken = await upload(shots, { token: null });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.headers['access-control-allow-origin'], SITE);
  assert.equal(noToken.headers['access-control-expose-headers'], 'Retry-After');
});

test('only an upload token for this channel, within 15 minutes', async () => {
  const bad = async (token, why) => assert.equal((await upload(shots, { token })).status, 401, why);
  await bad(h.statsToken(), 'a stats token');
  await bad(h.playerToken('fan1'), 'a player token');
  await bad(uploadToken({ ch: 'c2' }), 'another channel');
  await bad(uploadToken({ iat: nowS() - 1000, exp: nowS() - 10 }), 'expired');
  await bad(uploadToken({ exp: nowS() + 16 * 60 }), 'over 15 minutes');
  await bad(uploadToken({}, h.OTHER_SECRET), 'another account\'s secret');
  await bad(uploadToken({ jti: '' }), 'no jti');
  assert.equal((await upload(shots, { token: uploadToken({ from: '2027-02-01', to: '2027-01-01' }) })).status, 400, 'from after to');
});

test('an upload is searched, with the same result as POST /find', async () => {
  const token = uploadToken();
  const r = await upload(shots, { token });
  assert.equal(r.status, 202, r.text);
  assert.match(r.json.search_id, /^find_[A-Za-z0-9]{12}$/);
  assert.equal(r.headers['access-control-allow-origin'], SITE);
  const done = await waitFor(r.json.search_id);
  assert.equal(done.status, 'done', JSON.stringify(done));
  assert.equal(done.error, null);
  assert.equal(done.result.result, 'found');
  assert.equal(done.result.viewer, FAN);

  // The same files through POST /find.
  const form = new FormData();
  shots.forEach((f) => form.append('files', new Blob([fs.readFileSync(f)]), path.basename(f)));
  const direct = await (await fetch(`${app.url}/api/viewing/c1/find`, { method: 'POST', headers: { Authorization: `Bearer ${h.statsToken()}` }, body: form })).json();
  ['result', 'viewer', 'score', 'next_score', 'checked', 'stills', 'invisible_code_on'].forEach((k) => assert.deepEqual(done.result[k], direct[k], k));
  assert.deepEqual(done.result.closest, direct.closest);

  // Used once only, and never to read a result.
  assert.equal((await upload(shots, { token })).status, 401, 'used again');
  assert.equal((await result(r.json.search_id, token)).status, 401, 'an upload token reading the result');
  assert.equal((await result(r.json.search_id, h.statsToken({}, h.OTHER_SECRET))).status, 404, 'another account');
  assert.equal(fs.readdirSync(path.join(app.dir, 'find-uploads')).length, 0, 'files deleted once read');
});

test('waits while anything is live, then runs', async () => {
  const dbFile = path.join(app.dir, 'db.json');
  const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  db.channels.c2.isLive = true; // any channel, any account
  fs.writeFileSync(dbFile, JSON.stringify(db));
  const r = await upload(shots);
  assert.equal(r.status, 202);
  await new Promise((res) => setTimeout(res, 1500));
  assert.deepEqual(await waitFor(r.json.search_id, () => true), { status: 'queued', result: null, error: null });
  db.channels.c2.isLive = false;
  fs.writeFileSync(dbFile, JSON.stringify(db));
  const done = await waitFor(r.json.search_id);
  assert.equal(done.status, 'done');
});

test('a failed upload can be tried again with the same token', async () => {
  const token = uploadToken();
  const none = await upload([], { token });
  assert.equal(none.status, 400, 'no files');
  const again = await upload(shots, { token });
  assert.equal(again.status, 202);
});

test('limits: size, stalls, unreadable files', async () => {
  // Refused from Content-Length alone, before any of the body.
  const big = await new Promise((resolve) => {
    const u = new URL(app.url);
    const req = http.request({ method: 'POST', host: u.hostname, port: u.port, path: '/api/viewing/c1/find/uploads', headers: { Host: UPLOAD_HOST, Origin: SITE, Authorization: `Bearer ${uploadToken()}`, 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': String(600 * 1024 * 1024) } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('error'));
    req.write('--x\r\n');
  });
  assert.equal(big, 413);

  // Stops sending partway: ended after the stall time.
  const stalled = await new Promise((resolve) => {
    const u = new URL(app.url);
    const req = http.request({ method: 'POST', host: u.hostname, port: u.port, path: '/api/viewing/c1/find/uploads', headers: { Host: UPLOAD_HOST, Origin: SITE, Authorization: `Bearer ${uploadToken()}`, 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': '100000' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('ended'));
    req.write('--x\r\nContent-Disposition: form-data; name="files"; filename="a.mp4"\r\n\r\nsome bytes');
  });
  assert.equal(stalled, 'ended');

  const txt = path.join(work, 'notes.txt');
  fs.writeFileSync(txt, 'not a picture at all');
  const r = await upload([txt]);
  assert.equal(r.status, 202);
  assert.deepEqual(await waitFor(r.json.search_id), { status: 'failed', result: null, error: 'unreadable' });
  assert.deepEqual(fs.readdirSync(path.join(app.dir, 'find-uploads')), [], 'nothing left behind');
});

test('after a restart, and old searches', async () => {
  assert.deepEqual((await result('find_wasreading')).json, { status: 'failed', result: null, error: 'other' });
  assert.deepEqual((await result('find_tooold')).json, { status: 'failed', result: null, error: 'expired' });
  assert.equal((await result('find_longdone')).status, 404, 'kept an hour after finishing');
  assert.equal((await result('find_nosuchthing')).status, 404);
});

test('low on disk space: 503, before reading anything', async () => {
  const full = await h.startServer(h.baseDb(), {}, { UPLOAD_HOST, RWP_UPLOAD_SPARE_BYTES: String(1e18) });
  try {
    const u = new URL(full.url);
    const r = await new Promise((resolve) => {
      const req = http.request({ method: 'POST', host: u.hostname, port: u.port, path: '/api/viewing/c1/find/uploads', headers: { Host: UPLOAD_HOST, Origin: SITE, Authorization: `Bearer ${uploadToken()}`, 'Content-Type': 'multipart/form-data; boundary=x', 'Content-Length': '1000' } }, (res) => { res.resume(); resolve({ status: res.statusCode, retry: res.headers['retry-after'] }); });
      req.write('--x');
    });
    assert.equal(r.status, 503);
    assert.ok(r.retry);
  } finally {
    await full.stop();
  }
});
