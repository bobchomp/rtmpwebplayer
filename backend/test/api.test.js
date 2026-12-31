// The running app: the club site's viewing records endpoint, the player,
// check-ins, Stats rows and channel settings.
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app;
const db = h.baseDb();
db.channels.c1.isLive = true;
db.channels.c1.lastLiveAt = new Date().toISOString();
test.before(async () => { app = await h.startServer(db); });
test.after(() => app.stop());

const viewingUrl = (q = '?viewer=fan1', ch = 'c1') => `${app.url}/api/viewing/${ch}${q}`;
const getViewing = (tok, q, ch) => fetch(viewingUrl(q, ch), { headers: tok === undefined ? {} : { Authorization: `Bearer ${tok}` } });
async function openSession(sub, extra = {}) {
  const token = h.playerToken(sub, extra);
  const r = await fetch(`${app.url}/api/play/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: 'c1', token, audio: extra.media === 'audio' }),
  });
  assert.equal(r.status, 200);
  return { token, sid: (await r.json()).sid };
}

test('viewing records endpoint: a real reply', async () => {
  const { sid } = await openSession('fan1', { match_id: 'm-api' });
  const c = await fetch(`${app.url}/api/viewing/checkin`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ sid, played: 0 }) });
  assert.equal(c.status, 204);
  const r = await getViewing(h.statsToken());
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  const body = await r.json();
  assert.equal(body.viewer, 'fan1');
  assert.ok(body.recorded_from);
  assert.equal(body.matches[0].match_id, 'm-api');
  assert.equal(body.matches[0].match, 'Home v Away');
  assert.equal(body.matches[0].sessions.length, 1);
});

test('viewing records endpoint: errors', async () => {
  const n = h.nowS();
  assert.equal((await getViewing(undefined)).status, 401, 'no token');
  assert.equal((await getViewing(h.playerToken('fan1'))).status, 401, 'a player token');
  assert.equal((await getViewing(h.statsToken({ exp: n + 400 }))).status, 401, 'too long');
  assert.equal((await getViewing(h.statsToken({}, h.OTHER_SECRET))).status, 404, 'another account\'s token');
  assert.equal((await getViewing(h.statsToken(), '?viewer=fan1', 'c2')).status, 404, 'another account\'s channel');
  assert.equal((await getViewing(h.statsToken(), '?viewer=fan1', 'nope')).status, 404, 'no such channel');
  assert.equal((await getViewing(h.statsToken(), '')).status, 400, 'no viewer');
  assert.equal((await getViewing(h.statsToken(), `?viewer=${'x'.repeat(101)}`)).status, 400, 'viewer too long');
  const none = await (await getViewing(h.statsToken(), '?viewer=nobody')).json();
  assert.deepEqual(none.matches, []);
});

test('the player refuses a stats token', async () => {
  const r = await fetch(`${app.url}/api/play/session`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: 'c1', token: h.statsToken() }),
  });
  assert.equal(r.status, 403);
});

test('Stats keeps no IP address for a Signed Tokens viewer', async () => {
  const { token, sid } = await openSession('stats-fan');
  const r = await fetch(`${app.url}/api/stats/track?token=${encodeURIComponent(token)}&sid=${encodeURIComponent(sid)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channelId: 'c1' }),
  });
  assert.equal(r.status, 204);
  const rows = (await (await app.api('/api/stats')).json()).plays.filter((p) => p.viewerId === 'stats-fan');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ip, 'Not kept');
});

test('titles are quoted unless the channel\'s setting is off', async () => {
  const save = async (title) => (await (await app.api('/api/channels/c1/metadata', { method: 'PATCH', body: JSON.stringify({ title }) })).json()).title;
  assert.equal(await save('Easter Sunday'), "'Easter Sunday'");
  assert.equal(await save('Church Night'), 'Church Night');
  await app.api('/api/channels/c1/settings', { method: 'PATCH', body: JSON.stringify({ quoteTitles: false }) });
  assert.equal(await save('Ross County v East Kilbride'), 'Ross County v East Kilbride');
});

test('the LIVE badge shows unless the channel\'s setting is off', async () => {
  const status = async () => (await (await fetch(`${app.url}/api/channels/c1/status`)).json()).liveBadge;
  assert.equal(await status(), true);
  await app.api('/api/channels/c1/settings', { method: 'PATCH', body: JSON.stringify({ showLiveBadge: false }) });
  assert.equal(app.readDb().channels.c1.showLiveBadge, false);
  assert.equal(await status(), false);
  await app.api('/api/channels/c1/settings', { method: 'PATCH', body: JSON.stringify({ showLiveBadge: true }) });
  assert.equal(app.readDb().channels.c1.showLiveBadge, undefined, 'on is the default, so not stored');
  assert.equal(await status(), true);
});

test('the dashboard needs a sign-in, and pages ask for versioned files', async () => {
  const anon = await fetch(`${app.url}/api/stats`);
  assert.equal(anon.status, 401);
  const html = await (await fetch(`${app.url}/dashboard`)).text();
  assert.match(html, /href="\/style\.css\?v=[0-9a-f]{8}"/);
  assert.match(html, /src="\/app\.js\?v=[0-9a-f]{8}"/);
});

test('match summaries endpoint', async () => {
  const r = await fetch(`${app.url}/api/viewing/c1/matches?match_id=m-api`, { headers: { Authorization: `Bearer ${h.statsToken()}` } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const body = await r.json();
  assert.equal(body.matches.length, 1);
  assert.equal(body.matches[0].viewers, 1);
  const bad = async (q) => (await fetch(`${app.url}/api/viewing/c1/matches${q}`, { headers: { Authorization: `Bearer ${h.statsToken()}` } })).status;
  assert.equal(await bad('?limit=0'), 400);
  assert.equal(await bad('?limit=51'), 400);
  assert.equal(await bad('?match_id='), 400);
  assert.equal((await fetch(`${app.url}/api/viewing/c1/matches`)).status, 401);
  assert.equal((await fetch(`${app.url}/api/viewing/c2/matches`, { headers: { Authorization: `Bearer ${h.statsToken()}` } })).status, 404);
  const dash = await app.api('/api/account/signed-tokens/viewing/matches?channelId=c1');
  assert.equal(dash.status, 200);
});

// Last, as it uses up this minute's allowance.
test('viewing records endpoint: 60 a minute per account, then 429', async () => {
  let last;
  for (let i = 0; i < 61; i++) last = await getViewing(h.statsToken());
  assert.equal(last.status, 429);
  assert.equal(last.headers.get('retry-after'), '60');
});
