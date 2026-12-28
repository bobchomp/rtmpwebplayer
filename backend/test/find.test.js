// Find the viewer for the club site: pictures and clips marked with one
// member's invisible code, read on the server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const h = require('./helpers');

h.useTempData();
const st = require('../src/signedTokens');
const watermark = require('../src/public/watermark-code');
const findViewer = require('../src/findViewer');

const KEY = 'test-watermark-key';
const W = 1280;
const H = 720;
const FAN = 'member-0007';
const fans = Array.from({ length: 40 }, (_, i) => `member-${String(i).padStart(4, '0')}`);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rwp-find-test-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));

let seed = 99;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

// A picture with soft shapes and grain, as greyscale, with `code`'s pattern
// blended in the way the player's overlay does (stretched with smoothing).
function frame(code, shift = 0) {
  const p = watermark.pattern(code);
  const a = watermark.STRENGTH;
  const blobs = Array.from({ length: 12 }, () => [rand() * W, rand() * H, 60 + rand() * 200, rand() * 120 - 60]);
  const out = Buffer.alloc(W * H);
  for (let y = 0; y < H; y++) {
    const gy = Math.min(watermark.GH - 1.001, Math.max(0, (y + 0.5) / H * watermark.GH - 0.5));
    const y0 = Math.floor(gy), fy = gy - y0;
    for (let x = 0; x < W; x++) {
      let v = 90 + 60 * Math.sin((x + shift) / 170) + 30 * Math.cos(y / 110);
      for (const [bx, by, r, d] of blobs) {
        const dx = x - bx - shift, dy = y - by;
        if (dx * dx + dy * dy < r * r) v += d;
      }
      v += (rand() - 0.5) * 6;
      const gx = Math.min(watermark.GW - 1.001, Math.max(0, (x + 0.5) / W * watermark.GW - 0.5));
      const x0 = Math.floor(gx), fx = gx - x0;
      const at = (cx, cy) => (p[cy * watermark.GW + cx] > 0 ? 255 : 0);
      const mark = at(x0, y0) * (1 - fx) * (1 - fy) + at(x0 + 1, y0) * fx * (1 - fy) + at(x0, y0 + 1) * (1 - fx) * fy + at(x0 + 1, y0 + 1) * fx * fy;
      out[y * W + x] = Math.max(0, Math.min(255, Math.round(v * (1 - a) + mark * a)));
    }
  }
  return out;
}

function encode(raw, name, args) {
  const file = path.join(work, name);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${W}x${H}`, ...args.input || [], '-i', 'pipe:0', ...args.output, file], { input: raw });
  return file;
}

let app;
const now = new Date().toISOString();
test.before(async () => {
  const db = h.baseDb();
  db.tokenSettings.org1.watermarkKey = KEY;
  db.channels.c1.watermarkCode = true;
  const plays = fans.map((v, i) => ({ id: `p${i}`, owner: 'org1', channelId: 'c1', platform: 'website', viewerId: v, firstPlayAt: now, latestPlayAt: now }));
  app = await h.startServer(db, { 'plays.json': { plays } });
});
test.after(() => app.stop());

async function find(files, { token = h.statsToken(), query = '' } = {}) {
  const form = new FormData();
  files.forEach((f) => form.append('files', new Blob([fs.readFileSync(f)]), path.basename(f)));
  const r = await fetch(`${app.url}/api/viewing/c1/find${query}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  return { status: r.status, body: await r.json(), headers: r.headers };
}

const code = () => st.watermarkCode('org1', 'c1', FAN, KEY);

test('only pictures and clips it knows are opened', () => {
  const png = encode(frame(1), 'probe.png', { output: [] });
  assert.deepEqual(findViewer.detect(png), { kind: 'image', format: 'png_pipe' });
  const playlist = path.join(work, 'evil.m3u8');
  fs.writeFileSync(playlist, '#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n');
  assert.equal(findViewer.detect(playlist), null);
});

test('screenshots: names the member', async () => {
  const files = [0, 1, 2].map((i) => encode(frame(code(), i * 40), `shot${i}.png`, { output: [] }));
  const { status, body, headers } = await find(files);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(headers.get('cache-control'), 'no-store');
  assert.equal(body.result, 'found', JSON.stringify(body));
  assert.equal(body.viewer, FAN);
  assert.equal(body.checked, fans.length);
  assert.equal(body.stills, 3);
  assert.equal(body.invisible_code_on, true);
  assert.ok(body.score >= 7);
  assert.equal(body.closest[0].viewer, FAN);
  assert.equal(fs.readdirSync(path.join(os.tmpdir(), 'rwp-find')).length, 0, 'uploads deleted');
});

test('a clip: names the member', async () => {
  // 4 seconds, as an MP4 that has been through H.264 like a real recording.
  const frames = Buffer.concat([0, 1, 2, 3, 4, 5, 6, 7].map((i) => frame(code(), i * 25)));
  const clip = encode(frames, 'clip.mp4', { input: ['-r', '2'], output: ['-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p'] });
  const { status, body } = await find([clip]);
  assert.equal(status, 200, JSON.stringify(body));
  // The last moments can fall after this short clip's last frame.
  assert.ok(body.stills >= 8 && body.stills <= findViewer.CLIP_FRAMES, String(body.stills));
  assert.equal(body.viewer, FAN, JSON.stringify(body));
  assert.notEqual(body.result, 'not_found');
});

test('a recording of nobody on the list: not found', async () => {
  const stranger = encode(frame(123456789), 'stranger.png', { output: [] });
  const { body } = await find([stranger]);
  assert.equal(body.result, 'not_found');
  assert.equal(body.viewer, null);
  assert.ok(body.score < 5.5);
});

test('errors', async () => {
  const png = path.join(work, 'shot0.png');
  assert.equal((await find([png], { token: h.playerToken('x') })).status, 401);
  const notPicture = path.join(work, 'notes.txt');
  fs.writeFileSync(notPicture, 'hello there, this is not a picture');
  const bad = await find([notPicture]);
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.unreadable, ['notes.txt']);
  assert.equal((await find([])).status, 400, 'no files');
  assert.equal((await find([png], { query: '?from=2027-02-01&to=2027-01-01' })).status, 400);
  assert.equal((await find([png], { query: '?from=yesterday' })).status, 400);
  const old = await find([png], { query: '?from=2020-01-01&to=2020-01-31' });
  assert.equal(old.body.result, 'no_viewers');
  assert.equal(old.body.from, '2020-01-01T00:00:00.000Z');
  assert.equal(old.body.to, '2020-01-31T23:59:59.999Z');
});
