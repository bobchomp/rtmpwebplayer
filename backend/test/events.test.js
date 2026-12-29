// Live events to the club site (clubEvents.js, streamWatch.js) and the
// stream status (GET /api/viewing/:channelId/status).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const h = require('./helpers');

h.useTempData();
const clubEvents = require('../src/clubEvents');

// A stand-in RTMP server's stats page: key1 is publishing while `sending`,
// and its byte count grows while `flowing`.
const rtmp = { sending: false, flowing: false, bytes: 0 };
const rtmpServer = http.createServer((req, res) => {
  if (req.url !== '/stat') { res.writeHead(404); return res.end(); }
  if (rtmp.flowing) rtmp.bytes += 500000;
  const stream = rtmp.sending ? `<stream><name>key1</name><time>1000</time><bw_in>6000000</bw_in><bytes_in>${rtmp.bytes}</bytes_in><bw_video>5800000</bw_video><bw_audio>160000</bw_audio>`
    + '<client><id>1</id><time>1000</time><publishing/><active/></client>'
    + '<meta><video><width>1920</width><height>1080</height><frame_rate>50</frame_rate><codec>H264</codec></video><audio><codec>AAC</codec><sample_rate>48000</sample_rate><channels>2</channels></audio></meta><publishing/><active/></stream>' : '';
  res.writeHead(200);
  res.end(`<rtmp><server><application><name>live</name><live>${stream}</live></application></server></rtmp>`);
});

// A stand-in club site: keeps each event with whether its signature checks.
const got = [];
let failNext = 0;
const club = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    got.push({ body, json: JSON.parse(body), sig: req.headers['rwp-signature'], url: req.url, at: Date.now() });
    if (failNext > 0) { failNext -= 1; res.writeHead(500); return res.end(); }
    res.writeHead(200);
    res.end('ok');
  });
});

let app;
test.before(async () => {
  await new Promise((r) => rtmpServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => club.listen(0, '127.0.0.1', r));
  app = await h.startServer(h.baseDb(), {}, {
    HLS_INTERNAL_URL: `http://127.0.0.1:${rtmpServer.address().port}`,
    RWP_EVENTS_ALLOW_LOCAL: '1',
    LIVE_DELAY_MS: '300',
  });
});
test.after(() => { app.stop(); rtmpServer.close(); club.close(); });

const clubUrl = () => `http://127.0.0.1:${club.address().port}/hooks/rwp?key=s3cret`;
const hook = (name) => fetch(`${app.url}/api/rtmp/${name}?secret=testsecret`, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=key1',
});
const status = async () => (await fetch(`${app.url}/api/viewing/c1/status`, { headers: { Authorization: `Bearer ${h.statsToken()}` } })).json();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForEvent(type, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const e = got.find((g) => g.json.type === type);
    if (e) return e;
    await wait(200);
  }
  throw new Error(`no ${type} event; got ${got.map((g) => g.json.type).join(', ')}`);
}

// What the club site does: every v1 for this time and body, with its secret.
function signatureOk(e, secret = h.SECRET, body = e.body) {
  const t = Number(/t=(\d+)/.exec(e.sig)[1]);
  if (Math.abs(Date.now() / 1000 - t) > 300) return false;
  const want = crypto.createHmac('sha256', secret).update(`rwp-event.${t}.${body}`).digest('hex');
  return [...e.sig.matchAll(/v1=([0-9a-f]{64})/g)].some((m) => m[1] === want);
}

test('addresses: https, public, never shown with their query string', async () => {
  assert.equal(clubEvents.addressProblem('http://club.example/x'), 'The events address must start with https://');
  assert.equal(clubEvents.addressProblem('https://user:pw@club.example/x'), 'The events address can\'t have a username or password in it.');
  assert.equal(clubEvents.addressProblem('https://club.example/x?key=1'), null);
  assert.equal(clubEvents.shown('https://club.example/x?key=1'), 'https://club.example/x?…');
  ['127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd12::1', 'fe80::1', '::ffff:10.0.0.1']
    .forEach((ip) => assert.equal(clubEvents.isPublic(ip), false, ip));
  ['8.8.8.8', '144.126.230.185', '2606:4700::1111', '::ffff:8.8.8.8'].forEach((ip) => assert.equal(clubEvents.isPublic(ip), true, ip));
  assert.deepEqual(await clubEvents.resolvePublic('https://localhost/x'), { error: 'it leads to a private or local network' });

  const r = await app.api('/api/account/signed-tokens/events/address', { method: 'PUT', body: JSON.stringify({ address: clubUrl() }) });
  assert.equal(r.status, 200);
  const shown = (await r.json()).address;
  assert.match(shown, /\/hooks\/rwp\?…$/);
  assert.doesNotMatch(JSON.stringify(await (await app.api('/api/account/signed-tokens')).json()), /s3cret/, 'the key is never sent back');
});

test('a test event: signed over the exact body, query string kept', async () => {
  const r = await (await app.api('/api/account/signed-tokens/events/test', { method: 'POST' })).json();
  assert.deepEqual(r, { ok: true, status: 200 });
  const e = got.find((g) => g.json.type === 'test');
  assert.equal(e.url, '/hooks/rwp?key=s3cret');
  assert.match(e.json.id, /^evt_[A-Za-z0-9]{16}$/);
  assert.equal(e.json.channel, 'c1');
  assert.equal(e.json.problem, null);
  assert.equal(e.json.status.state, 'offline');
  assert.ok(signatureOk(e), 'signature');
  assert.equal(signatureOk(e, h.SECRET, e.body.replace('"test"', '"stream.ended"')), false, 'a changed body fails');
  assert.equal(signatureOk(e, 'not-the-secret'), false, 'a wrong secret fails');
  const old = { ...e, sig: e.sig.replace(/t=\d+/, `t=${Math.floor(Date.now() / 1000) - 600}`) };
  assert.equal(signatureOk(old), false, 'an old t fails');
  const list = (await (await app.api('/api/account/signed-tokens/events')).json()).events;
  assert.equal(list[0].type, 'test');
  assert.equal(list[0].state, 'delivered');
  assert.equal(list[0].tries, 1);
});

test('during the 24 hours after a new secret: one v1 for each', async () => {
  const fs = require('fs');
  const path = require('path');
  const file = path.join(app.dir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.tokenSettings.org1.previousSecret = 'the-old-secret';
  db.tokenSettings.org1.previousSecretUntil = new Date(Date.now() + 3600 * 1000).toISOString();
  fs.writeFileSync(file, JSON.stringify(db));
  got.length = 0;
  await app.api('/api/account/signed-tokens/events/test', { method: 'POST' });
  const e = got[0];
  assert.equal([...e.sig.matchAll(/v1=/g)].length, 2);
  assert.ok(signatureOk(e, h.SECRET) && signatureOk(e, 'the-old-secret'));
  delete db.tokenSettings.org1.previousSecret;
  delete db.tokenSettings.org1.previousSecretUntil;
  fs.writeFileSync(file, JSON.stringify(db));
});

test('start, drop, recover: each once, in order, with the right times', { timeout: 90000 }, async () => {
  got.length = 0;
  const before = await status();
  assert.equal(before.state, 'offline');
  assert.equal(before.video, null);

  // A connection that goes within 10 seconds sends nothing.
  rtmp.sending = true; rtmp.flowing = true;
  await hook('on_publish');
  await wait(4000);
  rtmp.sending = false; rtmp.flowing = false;
  await hook('on_publish_done');
  await wait(12000);
  assert.deepEqual(got.map((g) => g.json.type), [], 'a short connection');

  rtmp.sending = true; rtmp.flowing = true;
  await hook('on_publish');
  const started = await waitForEvent('stream.started');
  assert.equal(started.json.status.state, 'live');
  const s = await status();
  assert.equal(s.state, 'live');
  assert.ok(s.broadcast && s.broadcast.started_at && s.broadcast.ended_at === null, 'the broadcast, before any member has opened it');
  assert.deepEqual(s.video, { width: 1920, height: 1080, fps: 50, bitrate_kbps: 5800 });
  assert.equal(s.audio.present, true);
  assert.equal(s.audio.bitrate_kbps, 160);
  assert.equal(s.audio_player_on, true);
  assert.ok(Array.isArray(s.problems) && Array.isArray(s.not_checked));

  // The encoder stops sending without closing: the drop counts from the
  // last data, and is sent the moment the 10 seconds are up.
  rtmp.flowing = false;
  const stoppedAt = Date.now();
  failNext = 1; // the club site's first answer fails: tried again
  const dropped = await waitForEvent('stream.dropped');
  const at = Date.parse(dropped.json.at);
  assert.ok(Math.abs(at - stoppedAt) < 2500, `at is when the data stopped (${dropped.json.at})`);
  assert.ok(dropped.at - stoppedAt >= 9000 && dropped.at - stoppedAt < 14000, 'sent 10 seconds after');
  assert.equal(dropped.json.status.state, 'dropped');
  assert.equal(dropped.json.status.video, null);
  await wait(7000);
  const tries = got.filter((g) => g.json.type === 'stream.dropped');
  assert.equal(tries.length, 2, 'tried again after a failure');
  assert.equal(tries[0].json.id, tries[1].json.id, 'with the same id');
  assert.equal(tries[0].body, tries[1].body, 'and the same body');

  rtmp.flowing = true;
  const backAt = Date.now();
  const recovered = await waitForEvent('stream.recovered');
  assert.ok(recovered.at - backAt >= 4500, 'back for 5 seconds first');
  assert.ok(Math.abs(Date.parse(recovered.json.at) - backAt) < 2500, 'at is when it came back');
  assert.deepEqual([...new Set(got.map((g) => g.json.type))], ['stream.started', 'stream.dropped', 'stream.recovered'], 'in order, each once');
  const list = (await (await app.api('/api/account/signed-tokens/events')).json()).events;
  assert.equal(list.find((e) => e.type === 'stream.dropped').tries, 2);
});

test('the status needs a stats token; Signed Tokens channels only', async () => {
  assert.equal((await fetch(`${app.url}/api/viewing/c1/status`)).status, 401);
  assert.equal((await fetch(`${app.url}/api/viewing/c1/status`, { headers: { Authorization: `Bearer ${h.playerToken('fan1')}` } })).status, 401);
  assert.equal((await fetch(`${app.url}/api/viewing/c2/status`, { headers: { Authorization: `Bearer ${h.statsToken()}` } })).status, 404, 'another account');
  // Its own allowance: 60 status requests don't use up the other 60.
  for (let i = 0; i < 60; i++) await fetch(`${app.url}/api/viewing/c1/status`, { headers: { Authorization: `Bearer ${h.statsToken()}` } });
  assert.equal((await fetch(`${app.url}/api/viewing/c1/matches`, { headers: { Authorization: `Bearer ${h.statsToken()}` } })).status, 200);
});
