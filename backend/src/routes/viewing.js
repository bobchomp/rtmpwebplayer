// Signed Tokens: viewing records (see viewing.js).
//
//   POST /api/viewing/checkin        the player's running totals
//   GET  /api/viewing/:channelId     one member's records, for the club
//                                    site's server, with a stats token

const express = require('express');
const { readDb } = require('../db');
const signedTokens = require('../signedTokens');
const viewing = require('../viewing');

const router = express.Router();

// The player sends these with fetch, or navigator.sendBeacon as the page
// closes, which sends text/plain. The session ID (a secret only that page
// has) says which session it is, so a token that has since run out can
// still send its final totals.
router.post('/checkin', express.text({ type: 'text/plain', limit: '16kb' }), (req, res) => {
  res.set('Cache-Control', 'no-store');
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (err) {
      body = null;
    }
  }
  try {
    if (body && typeof body === 'object') viewing.checkIn(body.sid, body);
  } catch (err) {
    console.error('[viewing] Check-in failed:', err.message);
  }
  res.status(204).end();
});

// 60 requests a minute per account.
const RATE_LIMIT = 60;
const rate = new Map(); // account -> { windowStart, count }
function overLimit(account) {
  const now = Date.now();
  const r = rate.get(account);
  if (!r || now - r.windowStart >= 60 * 1000) {
    rate.set(account, { windowStart: now, count: 1 });
    return false;
  }
  r.count += 1;
  return r.count > RATE_LIMIT;
}

router.get('/:channelId', (req, res) => {
  // No CORS headers: only the club site's server calls this.
  res.set('Cache-Control', 'no-store');
  const auth = req.headers.authorization || '';
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  const check = m ? signedTokens.verifyStatsToken(m[1]) : { ok: false };
  if (!check.ok) return res.status(401).json({ error: 'A valid stats token is needed.' });

  const channel = readDb().channels[req.params.channelId];
  if (!channel || channel.owner !== check.account) return res.status(404).json({ error: 'Channel not found.' });
  if (overLimit(check.account)) {
    res.set('Retry-After', '60');
    return res.status(429).json({ error: 'Too many requests. Try again in a minute.' });
  }

  const viewer = typeof req.query.viewer === 'string' ? req.query.viewer.trim() : '';
  if (!viewer || viewer.length > 100) return res.status(400).json({ error: 'viewer is required, up to 100 characters.' });
  let matchId = null;
  if (req.query.match_id !== undefined) {
    matchId = typeof req.query.match_id === 'string' ? req.query.match_id.trim() : '';
    if (!matchId || matchId.length > 100) return res.status(400).json({ error: 'match_id must be 1 to 100 characters.' });
  }

  res.json(viewing.report({ account: check.account, channelId: channel.id, viewerId: viewer, matchId }));
});

module.exports = router;
