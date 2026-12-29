// Match summaries: every member's sessions for a match, added up.
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

h.useTempData();
const RealDate = Date;
let now = RealDate.parse('2026-12-05T15:00:00Z');
global.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [now])); }
  static now() { return now; }
};
const tick = (s) => { now += s * 1000; };

const st = require('../src/signedTokens');
const viewing = require('../src/viewing');
const { readDb } = require('../src/db');
const open = (sub, matchId = 'cup') => st.startSession(readDb().channels.c1, { sub, ch: 'c1', iat: 0, exp: 0, match: 'Cup tie', matchId, media: 'video' }, {});

test('a match summary adds up every member', () => {
  const smooth = open('smooth');
  const frozen = open('frozen');
  open('never');
  const other = open('elsewhere', 'league');
  tick(600);
  viewing.checkIn(smooth, { sid: smooth, played: 598, end: 'closed' });
  viewing.checkIn(frozen, { sid: frozen, played: 500, stall_count: 3, stall_seconds: 60, errors: [{ ago_ms: 1000, code: 'network' }], end: 'closed' });
  viewing.checkIn(other, { sid: other, played: 590 });

  const { matches } = viewing.matchSummaries({ account: 'org1', channelId: 'c1', matchId: 'cup' });
  assert.equal(matches.length, 1);
  const m = matches[0];
  assert.equal(m.match, 'Cup tie');
  assert.equal(m.viewers, 3);
  assert.equal(m.sessions, 3);
  assert.equal(m.never_played, 1);
  assert.equal(m.viewers_with_freezes, 1);
  assert.equal(m.stall_count, 3);
  assert.equal(m.stall_seconds, 60);
  assert.deepEqual(m.errors, { network: 1 });
  assert.deepEqual(m.end_reasons, { closed: 2, open: 1 });
  assert.ok(m.played_seconds_median >= 500 && m.played_seconds_median <= 598);
  assert.deepEqual(m.worst_affected.map((v) => v.viewer), ['frozen', 'never']);
});

test('all matches, newest first, up to the limit', () => {
  tick(3600);
  open('late', 'final');
  const all = viewing.matchSummaries({ account: 'org1', channelId: 'c1' }).matches;
  assert.equal(all.length, 3);
  assert.equal(all[0].match_id, 'final', 'newest first');
  assert.equal(viewing.matchSummaries({ account: 'org1', channelId: 'c1', limit: 1 }).matches.length, 1);
  assert.equal(viewing.matchSummaries({ account: 'org2', channelId: 'c1' }).matches.length, 0, 'another account sees none');
});
