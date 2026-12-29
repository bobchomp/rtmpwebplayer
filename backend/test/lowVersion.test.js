// The smaller version: a second stream from the encoder, offered to players
// beside the main one.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const h = require('./helpers');

const KEY = 'mainkey123';
let rtmp, app;
const seen = [];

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
        if (m[2].endsWith('.ts')) return send('video/mp2t', `piece of ${m[1]}`);
        return send('application/vnd.apple.mpegurl', '#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3.0,\n5.ts\n');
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
  assert.match(p.text, /^5\.ts\?s=/m, 'the main stream\'s own playlist');
  assert.doesNotMatch(p.text, /STREAM-INF/);
  assert.equal((await playlist('low/index.m3u8')).status, 404);
  assert.equal((await playlist('main.m3u8')).status, 404);
});

test('on and arriving: a playlist offering both versions', async () => {
  assert.equal((await setLow(true)).status, 200);
  assert.equal((await hook('on_publish', `${KEY}-low`)).status, 200);
  const db = app.readDb();
  assert.equal(db.channels.c1.lowVersion, true);
  assert.equal(db.channels.c1.publishing, undefined, 'the smaller version doesn\'t count as the channel going live');

  const p = await playlist('index.m3u8');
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
  assert.match(main.text, /^5\.ts\?s=.*&c=/m);
  const low = await playlist('low/index.m3u8');
  assert.equal(low.status, 200);
  const piece = low.text.split('\n').find((l) => l.startsWith('5.ts'));
  const r = await fetch(`${app.url}/live/c1/low/${piece}`, { headers: { Referer: 'http://localhost/' } });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), `piece of ${KEY}-low`);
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
