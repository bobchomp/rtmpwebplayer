// Player tokens and stats tokens: what's accepted and what's refused.
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

h.useTempData();
const st = require('../src/signedTokens');
const { readDb } = require('../src/db');
const channel = () => readDb().channels.c1;
const verify = (tok, opts) => st.verifyToken(tok, channel(), opts);

test('player token: a valid one plays, with its match_id', () => {
  const r = verify(h.playerToken('fan1', { match_id: ' m-1 ' }));
  assert.equal(r.ok, true);
  assert.equal(r.claims.sub, 'fan1');
  assert.equal(r.claims.matchId, 'm-1');
  assert.equal(r.claims.media, 'video');
});

test('player token: refusals and their reasons', () => {
  const n = h.nowS();
  const cases = [
    ['no token', '', 'missing'],
    ['wrong secret', h.playerToken('fan1', {}, h.OTHER_SECRET), 'invalid'],
    ['alg none', h.sign({ sub: 'fan1', ch: 'c1', exp: n + 60 }, h.SECRET, { alg: 'none' }), 'invalid'],
    ['other channel', h.playerToken('fan1', { ch: 'c2' }), 'wrong-channel'],
    ['expired', h.playerToken('fan1', { iat: n - 7200, exp: n - 120 }), 'expired'],
    ['over 12 hours', h.playerToken('fan1', { exp: n + 13 * 3600 }), 'too-long'],
    ['no sub', h.sign({ ch: 'c1', iat: n, exp: n + 60 }), 'invalid'],
    ['empty match_id', h.playerToken('fan1', { match_id: '  ' }), 'invalid'],
    ['101-character match_id', h.playerToken('fan1', { match_id: 'x'.repeat(101) }), 'invalid'],
    ['a stats token', h.statsToken(), 'invalid'],
    ['a player token with a scope', h.playerToken('fan1', { scope: 'stats:read' }), 'invalid'],
  ];
  for (const [what, tok, reason] of cases) {
    const r = verify(tok);
    assert.equal(r.ok, false, what);
    assert.equal(r.reason, reason, what);
  }
});

test('player token: audio and video tokens only open their own player', () => {
  assert.equal(verify(h.playerToken('fan1', { media: 'audio' }), { audio: true }).ok, true);
  assert.equal(verify(h.playerToken('fan1', { media: 'audio' })).reason, 'wrong-media');
  assert.equal(verify(h.playerToken('fan1'), { audio: true }).reason, 'wrong-media');
});

test('player token: the previous secret works during its overlap, then stops', () => {
  const old = h.playerToken('fan1');
  st.regenerateSecret('org1');
  assert.equal(verify(old).ok, true, 'still inside the overlap');
  st.stopPreviousSecret('org1');
  assert.equal(verify(old).ok, false, 'previous secret stopped');
});

test('stats token: accepted, and for the account that signed it', () => {
  const secret = readDb().tokenSettings.org1.secret;
  assert.deepEqual(st.verifyStatsToken(h.statsToken({}, secret)), { ok: true, account: 'org1' });
  assert.deepEqual(st.verifyStatsToken(h.statsToken({}, h.OTHER_SECRET)), { ok: true, account: 'org2' });
});

test('stats token: refusals', () => {
  const secret = readDb().tokenSettings.org1.secret;
  const n = h.nowS();
  const cases = [
    ['a player token', h.playerToken('fan1', {}, secret)],
    ['wrong scope', h.statsToken({ scope: 'stats:write' }, secret)],
    ['no iat', h.sign({ scope: 'stats:read', exp: n + 60 }, secret)],
    ['6 minutes long', h.statsToken({ exp: n + 360 }, secret)],
    ['expired 2 minutes ago', h.statsToken({ iat: n - 180, exp: n - 120 }, secret)],
    ['issued 2 minutes in the future', h.statsToken({ iat: n + 120, exp: n + 180 }, secret)],
    ['alg none', h.sign({ scope: 'stats:read', iat: n, exp: n + 60 }, secret, { alg: 'none' })],
    ['unknown secret', h.statsToken({}, 'U'.repeat(43))],
  ];
  for (const [what, tok] of cases) assert.equal(st.verifyStatsToken(tok).ok, false, what);
  assert.equal(st.verifyStatsToken(h.statsToken({ iat: n - 90, exp: n - 30 }, secret)).ok, true, 'inside the 1-minute allowance');
});

test('viewerFromToken groups by match_id, then match name, then broadcast', () => {
  const c = channel();
  assert.equal(st.viewerFromToken({ sub: 'a', matchId: 'm1', match: 'X' }, c).matchKey, 'id:m1');
  assert.equal(st.viewerFromToken({ sub: 'a', match: 'X' }, c).matchKey, 'match:X');
  assert.match(st.viewerFromToken({ sub: 'a' }, c).matchKey, /^stream:/);
});
