// The smaller version: a second stream from the encoder, offered to players
// beside the main one.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const h = require('./helpers');

const KEY = 'mainkey123';
let rtmp, app;
const seen = [];

// Pieces as the RTMP server makes them: a new one every PIECE_S, each a
// real MPEG-TS start with its own timestamp. The smaller version's
// timestamps are 23 seconds behind the main one's for the same moment, as
// when its output was started 23 seconds later.
const PIECE_S = 0.4;
const T0 = Date.now();
const TIMESTAMP_START = { [KEY]: 100, [`${KEY}-low`]: 77 };
function tsPiece(seconds) {
  const pts = Math.round(seconds * 90000);
  const packet = (bytes) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(188 - bytes.length, 0xff)]);
  return Buffer.concat([
    packet([0x47, 0x40, 0x00, 0x10, 0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe1, 0x00, 0, 0, 0, 0]),
    packet([0x47, 0x41, 0x00, 0x10, 0x00, 0x02, 0xb0, 0x12, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x01, 0xf0, 0x00, 0x1b, 0xe1, 0x01, 0xf0, 0x00, 0, 0, 0, 0]),
    packet([0x47, 0x41, 0x01, 0x10, 0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x05,
      0x21 | (Math.floor(pts / 2 ** 29) & 0x0e), Math.floor(pts / 2 ** 22) & 0xff, (Math.floor(pts / 2 ** 14) & 0xfe) | 1,
      Math.floor(pts / 2 ** 7) & 0xff, ((pts % 128) << 1) | 1]),
  ]);
}
function mediaPlaylist(name) {
  const n = Math.floor((Date.now() - T0) / (PIECE_S * 1000));
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:1', `#EXT-X-MEDIA-SEQUENCE:${Math.max(0, n - 4)}`];
  for (let i = Math.max(0, n - 4); i <= n; i++) lines.push(`#EXTINF:${PIECE_S.toFixed(3)},`, `${i}.ts`);
  return lines.join('\n') + '\n';
}

// Stands in for the RTMP server's internal web port: both versions'
// playlists and pieces, and its stats page.
function startRtmp() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      seen.push(req.url);
      const send = (type, body) => { res.writeHead(200, { 'Content-Type': type }); res.end(body); };
      if (req.url === '/stat') {
        const stream = (name, w, hgt, bw) => `<stream><name>${name}</name><time>60000</time><bw_in>${bw}</bw_in><bw_video>${bw - 128000}</bw_video><bw_audio>128000</bw_audio><meta><video><width>${w}</width><height>${hgt}</height><frame_rate>25</frame_rate><codec>H264</codec></video><audio><codec>AAC</codec></audio></meta><publishing/></stream>`;
        return send('text/xml', `<rtmp><server><application><live>${stream(KEY, 1920, 1080, 6000000)}${stream(`${KEY}-low`, 1280, 720, 2500000)}</live></application></server></rtmp>`);
      }
      const m = /^\/hls\/([^/]+)\/(index\.m3u8|\d+\.ts)$/.exec(req.url);
      if (m && (m[1] === KEY || m[1] === `${KEY}-low`)) {
        if (m[2].endsWith('.ts')) return send('video/mp2t', tsPiece(TIMESTAMP_START[m[1]] + parseInt(m[2], 10) * PIECE_S));
        return send('application/vnd.apple.mpegurl', mediaPlaylist(m[1]));
      }
      res.writeHead(404); res.end();
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test.before(async () => {
  rtmp = await startRtmp();
  const db = h.baseDb();
  db.channels.c1.streamKey = KEY;
  db.channels.c1.isLive = true;
  db.channels.c1.lastLiveAt = new Date().toISOString();
  app = await h.startServer(db, {}, { HLS_INTERNAL_URL: `http://127.0.0.1:${rtmp.address().port}` });
});
test.after(() => { app.stop(); rtmp.close(); });

const hook = (path, name) => fetch(`${app.url}/api/rtmp/${path}?secret=testsecret`, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `name=${encodeURIComponent(name)}`,
});
const setLow = (on) => app.api('/api/channels/c1/settings', { method: 'PATCH', body: JSON.stringify({ lowVersion: on }) });
async function playlist(path) {
  const { token, sid } = await session();
  const r = await fetch(`${app.url}/live/c1/${path}?token=${encodeURIComponent(token)}&sid=${encodeURIComponent(sid)}`, { headers: { Referer: 'http://localhost/' } });
  return { status: r.status, text: await r.text(), token, sid };
}
async function session() {
  const token = h.playerToken('fan1');
  const r = await fetch(`${app.url}/api/play/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channelId: 'c1', token }) });
  return { token, sid: (await r.json()).sid };
}

test('off: the smaller version is refused, and players get the main stream', async () => {
  assert.equal((await hook('on_publish', `${KEY}-low`)).status, 403);
  const p = await playlist('index.m3u8');
  assert.equal(p.status, 200);
  assert.match(p.text, /^\d+\.ts\?s=/m, 'the main stream\'s own playlist');
  assert.doesNotMatch(p.text, /STREAM-INF/);
  assert.doesNotMatch(p.text, /PROGRAM-DATE-TIME|DISCONTINUITY-SEQUENCE/, 'no times without the smaller version');
  assert.equal((await playlist('low/index.m3u8')).status, 404);
  assert.equal((await playlist('main.m3u8')).status, 404);
});

test('on and arriving: a playlist offering both versions', async () => {
  assert.equal((await setLow(true)).status, 200);
  assert.equal((await hook('on_publish', `${KEY}-low`)).status, 200);
  const db = app.readDb();
  assert.equal(db.channels.c1.lowVersion, true);
  assert.equal(db.channels.c1.publishing, undefined, 'the smaller version doesn\'t count as the channel going live');

  // Not offered together until both versions' clock times are known.
  const early = await playlist('index.m3u8');
  assert.doesNotMatch(early.text, /low\/index\.m3u8/);
  assert.equal((await playlist('low/index.m3u8')).status, 404);
  let p;
  for (let i = 0; i < 40; i++) {
    p = await playlist('index.m3u8');
    if (/low\/index\.m3u8/.test(p.text)) break;
    await new Promise((res) => setTimeout(res, 250));
  }
  assert.equal(p.status, 200);
  const lines = p.text.trim().split('\n');
  const q = `?token=${encodeURIComponent(p.token)}&sid=${encodeURIComponent(p.sid)}`;
  assert.deepEqual(lines, [
    '#EXTM3U', '#EXT-X-VERSION:3',
    '#EXT-X-STREAM-INF:BANDWIDTH=6600000,RESOLUTION=1920x1080', `main.m3u8${q}`,
    '#EXT-X-STREAM-INF:BANDWIDTH=2750000,RESOLUTION=1280x720', `low/index.m3u8${q}`,
  ]);

  // Each version's own playlist, with locked pieces, and the pieces.
  const main = await playlist('main.m3u8');
  assert.match(main.text, /^\d+\.ts\?s=.*&c=/m);
  const low = await playlist('low/index.m3u8');
  assert.equal(low.status, 200);

  // Each piece marked with the clock time it starts at: the same moment
  // gets the same time in both, although their timestamps are 23 s apart.
  const times = (text) => {
    const out = {};
    let at = null;
    text.split('\n').forEach((l) => {
      if (l.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) at = Date.parse(l.slice(25));
      else if (/^\d+\.ts/.test(l)) { if (at != null) out[parseInt(l, 10)] = at; at = null; }
    });
    return out;
  };
  const mainTimes = times(main.text);
  const lowTimes = times(low.text);
  const both = Object.keys(mainTimes).filter((n) => n in lowTimes);
  assert.ok(both.length >= 3, `pieces with times in both: ${both.length}`);
  both.forEach((n) => assert.ok(Math.abs(mainTimes[n] - lowTimes[n]) < 300, `piece ${n}: ${mainTimes[n] - lowTimes[n]} ms apart`));
  // Near the real time the piece was made, too (less the RTMP server's own delay).
  both.forEach((n) => assert.ok(Math.abs(mainTimes[n] - (T0 + Number(n) * PIECE_S * 1000)) < 600, `piece ${n} near its real time`));
  // The smaller version gets its own discontinuity numbers; the main one keeps its own.
  assert.match(low.text, /^#EXT-X-DISCONTINUITY-SEQUENCE:1000000$/m);
  assert.doesNotMatch(main.text, /DISCONTINUITY-SEQUENCE/);

  const piece = low.text.split('\n').find((l) => /^\d+\.ts/.test(l));
  const r = await fetch(`${app.url}/live/c1/low/${piece}`, { headers: { Referer: 'http://localhost/' } });
  assert.equal(r.status, 200);
  assert.equal(Buffer.from(await r.arrayBuffer())[0], 0x47);
  assert.equal((await fetch(`${app.url}/live/c1/low/5.ts?c=wrong`, { headers: { Referer: 'http://localhost/' } })).status, 403, 'a piece still needs the broadcast\'s code');
  assert.equal((await fetch(`${app.url}/live/c1/low/index.m3u8`, { headers: { Referer: 'http://localhost/' } })).status, 403, 'a playlist still needs a token');
});

test('the smaller version has no relays or audio player', async () => {
  const r = await fetch(`${app.url}/api/rtmp/relay-targets?streamKey=${KEY}-low&secret=testsecret`);
  assert.equal(r.status, 410);
});

test('Stream health shows it', async () => {
  const health = await (await app.api('/api/channels/c1/health')).json();
  assert.equal(health.width, 1920);
  assert.equal(health.low.connected, true);
  assert.equal(health.low.width, 1280);
});

test('when it stops, players get the main stream alone again', async () => {
  assert.equal((await hook('on_publish_done', `${KEY}-low`)).status, 200);
  const p = await playlist('index.m3u8');
  assert.doesNotMatch(p.text, /STREAM-INF/);
  assert.equal((await playlist('low/index.m3u8')).status, 404, 'a player still on it moves to the main stream');
  assert.equal(app.readDb().channels.c1.isLive, true, 'the channel is still live');
});

test('a -low name for a key that doesn\'t exist is refused', async () => {
  assert.equal((await hook('on_publish', 'nosuchkey-low')).status, 403);
});

test('the timestamp at the start of a piece', () => {
  const { firstVideoPts } = require('../src/versionClock');
  [0, 77.4, 3600.04, 95443.7].forEach((s) => assert.ok(Math.abs(firstVideoPts(tsPiece(s)) - s) < 0.0001, String(s)));
  assert.equal(firstVideoPts(Buffer.from('not a piece')), null);
  assert.equal(firstVideoPts(Buffer.alloc(188 * 3, 0x47)), null);
});
