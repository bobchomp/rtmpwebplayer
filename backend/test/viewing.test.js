// Viewing records: the counting rules from the brief, with a fake clock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

const dir = h.useTempData();
// A clock the tests move by hand.
const RealDate = Date;
let now = RealDate.parse('2026-12-01T15:00:00Z');
global.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [now])); }
  static now() { return now; }
};
const tick = (s) => { now += s * 1000; };

const st = require('../src/signedTokens');
const viewing = require('../src/viewing');
const { readDb, writeDb } = require('../src/db');
const channel = () => readDb().channels.c1;
const claims = (sub, extra = {}) => ({ sub, ch: 'c1', iat: 0, exp: 0, match: 'Home v Away', matchId: 'm1', media: 'video', ...extra });
const sessionsOf = (sub, matchId = null) => {
  const r = viewing.report({ account: 'org1', channelId: 'c1', viewerId: sub, matchId });
  return r.matches.flatMap((m) => m.sessions);
};
const setLive = (isLive) => { const db = readDb(); db.channels.c1.isLive = isLive; if (isLive) db.channels.c1.lastLiveAt = new Date().toISOString(); writeDb(db); };

test('a session that never played is kept, with nulls rather than zeros', () => {
  st.startSession(channel(), claims('never'), {});
  const [s] = sessionsOf('never');
  assert.equal(s.first_played_at, null);
  assert.equal(s.played_seconds, null);
  assert.equal(s.end_reason, null);
  assert.equal(s.media, 'video');
});

test('totals never go down and never grow faster than real time', () => {
  const sid = st.startSession(channel(), claims('clamp'), {});
  tick(10);
  viewing.checkIn(sid, { sid, played: 9 });
  assert.equal(sessionsOf('clamp')[0].played_seconds, 9);
  tick(2);
  viewing.checkIn(sid, { sid, played: 3600 }); // faked: an hour after 2 seconds
  assert.ok(sessionsOf('clamp')[0].played_seconds <= 13, 'capped near real time');
  tick(5);
  viewing.checkIn(sid, { sid, played: 1 }); // lower than before
  assert.ok(sessionsOf('clamp')[0].played_seconds >= 9, 'never goes down');
});

test('a second device ends the first as other_device, with no time counted twice', () => {
  const a = st.startSession(channel(), claims('two'), {});
  tick(60);
  viewing.checkIn(a, { sid: a, played: 58 });
  st.startSession(channel(), claims('two'), {}); // opened elsewhere
  tick(120);
  viewing.checkIn(a, { sid: a, played: 178 }); // the old device claims it kept playing
  const [first, second] = sessionsOf('two');
  assert.equal(first.end_reason, 'other_device');
  assert.ok(first.played_seconds <= 62, `first stops when the second opened (${first.played_seconds})`);
  assert.equal(second.end_reason, null);
});

test('no check-in for 2 minutes is lost_contact, and a later check-in reopens it', () => {
  const sid = st.startSession(channel(), claims('locked'), {});
  tick(15);
  viewing.checkIn(sid, { sid, played: 14 });
  tick(150);
  viewing.sweep();
  assert.equal(sessionsOf('locked')[0].end_reason, 'lost_contact');
  tick(5);
  viewing.checkIn(sid, { sid, played: 170 });
  const [s] = sessionsOf('locked');
  assert.equal(s.end_reason, null);
  assert.ok(s.played_seconds > 100, 'caught up the locked time');
});

test('closing the page ends it as closed', () => {
  const sid = st.startSession(channel(), claims('closer'), {});
  tick(30);
  viewing.checkIn(sid, { sid, played: 29, end: 'closed' });
  assert.equal(sessionsOf('closer')[0].end_reason, 'closed');
});

test('broadcasts: a drop shows as a gap, and a long one ends open sessions as stream_ended', () => {
  setLive(true);
  viewing.broadcastStarted(channel());
  const sid = st.startSession(channel(), claims('drop', { matchId: 'm-drop' }), {});
  tick(60);
  viewing.checkIn(sid, { sid, played: 59 });
  setLive(false);
  viewing.broadcastEnded('c1');
  tick(40);
  setLive(true);
  viewing.broadcastStarted(channel());
  tick(30);
  viewing.checkIn(sid, { sid, played: 85 });
  let m = viewing.report({ account: 'org1', channelId: 'c1', viewerId: 'drop' }).matches[0];
  assert.equal(m.broadcast.gaps.length, 1);
  assert.equal((Date.parse(m.broadcast.gaps[0].to) - Date.parse(m.broadcast.gaps[0].from)) / 1000, 40);
  setLive(false);
  viewing.broadcastEnded('c1');
  tick(60);
  viewing.checkIn(sid, { sid, played: 85 });
  tick(60);
  viewing.checkIn(sid, { sid, played: 85 });
  tick(60);
  viewing.checkIn(sid, { sid, played: 85 });
  tick(60);
  viewing.checkIn(sid, { sid, played: 85 });
  tick(60);
  viewing.checkIn(sid, { sid, played: 85 });
  tick(30);
  viewing.checkIn(sid, { sid, played: 85 });
  viewing.sweep();
  m = viewing.report({ account: 'org1', channelId: 'c1', viewerId: 'drop' }).matches[0];
  assert.equal(m.sessions[0].end_reason, 'stream_ended');
});

test('a stream already live when the app starts is picked up', () => {
  const db = readDb();
  db.channels.c2.isLive = true;
  db.channels.c2.lastLiveAt = new Date(now - 600000).toISOString();
  writeDb(db);
  viewing.sweep();
  viewing.flush();
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'viewing', 'meta.json'), 'utf8'));
  const open = meta.broadcasts.filter((b) => b.channelId === 'c2' && !b.endedAt);
  assert.equal(open.length, 1);
  assert.equal(open[0].startedAt, db.channels.c2.lastLiveAt);
});

test('matches with the same name but different match_id stay separate, newest first', () => {
  st.startSession(channel(), claims('season', { matchId: 'first' }), {});
  tick(3600);
  st.startSession(channel(), claims('season', { matchId: 'second' }), {});
  const r = viewing.report({ account: 'org1', channelId: 'c1', viewerId: 'season' });
  assert.deepEqual(r.matches.map((m) => m.match_id), ['second', 'first']);
  assert.equal(r.matches[0].match, 'Home v Away');
  assert.equal(sessionsOf('season', 'first').length, 1);
});

test('records are saved to disk, and deleted by viewer', () => {
  viewing.flush();
  assert.ok(fs.readdirSync(path.join(dir, 'viewing')).some((f) => /^sessions-\d{4}-\d{2}\.json$/.test(f)));
  const n = viewing.deleteViewer('org1', 'season');
  assert.equal(n, 2);
  assert.equal(sessionsOf('season').length, 0);
});

test('old records are deleted after the account\'s setting', () => {
  st.startSession(channel(), claims('old'), {});
  const db = readDb();
  db.tokenSettings.org1.viewingKeepMonths = 6;
  writeDb(db);
  tick(200 * 86400);
  viewing.prune();
  assert.equal(sessionsOf('old').length, 0);
});
