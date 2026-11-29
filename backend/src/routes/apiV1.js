// The API a club's own website calls, from its server, with one of the
// account's API keys: `Authorization: Bearer rwp_...`. Everything is scoped
// to the key's account. See clubApi.js, and the API page in the dashboard
// for the documentation the club site's developer works from.
//
// Channels, matches, and passes for viewers.

const express = require('express');
const clubApi = require('../clubApi');
const { readDb } = require('../db');
const clubPass = require('../clubPass');

const router = express.Router();

// Server-to-server only: no cookies, no browser access across sites.
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const match = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  const account = match && clubApi.accountForKey(match[1].trim());
  if (!account) return res.status(401).json({ error: 'A valid API key is required: Authorization: Bearer <key>' });
  req.apiAccount = account;
  next();
});

// The account's channels in API mode, so the club site knows which
// channel ID to create matches on.
router.get('/channels', (req, res) => {
  const channels = Object.values(readDb().channels || {})
    .filter((c) => c.owner === req.apiAccount && clubApi.isApiMode(c))
    .map((c) => ({ id: c.id, name: c.name, isLive: !!c.isLive }));
  res.json({ channels });
});

router.get('/matches', (req, res) => {
  const channelId = typeof req.query.channelId === 'string' ? req.query.channelId : undefined;
  res.json({ matches: clubApi.listMatches(req.apiAccount, channelId).map(clubApi.publicMatch) });
});

router.post('/matches', (req, res) => {
  const result = clubApi.createMatch(req.apiAccount, req.body || {});
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.status(201).json({ match: clubApi.publicMatch(result.match) });
});

router.get('/matches/:id', (req, res) => {
  const match = clubApi.findMatch(readDb(), req.apiAccount, req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  res.json({ match: clubApi.publicMatch(match) });
});

router.patch('/matches/:id', (req, res) => {
  const result = clubApi.updateMatch(req.apiAccount, req.params.id, req.body || {});
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json({ match: clubApi.publicMatch(result.match) });
});

router.delete('/matches/:id', (req, res) => {
  if (!clubApi.deleteMatch(req.apiAccount, req.params.id)) return res.status(404).json({ error: 'Match not found' });
  res.status(204).end();
});

// A pass for one viewer and one match. viewerId is the club site's own ID
// for the account (a member number, say), never a name or email.
const VIEWER_ID = /^[A-Za-z0-9_.:@-]{1,100}$/;
router.post('/passes', (req, res) => {
  const { matchId, viewerId } = req.body || {};
  if (typeof viewerId !== 'string' || !VIEWER_ID.test(viewerId)) {
    return res.status(400).json({ error: 'viewerId is required: your ID for the viewer, up to 100 letters, numbers, - _ . : or @' });
  }
  const db = readDb();
  const match = clubApi.findMatch(db, req.apiAccount, matchId);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const channel = db.channels[match.channelId];
  if (!clubApi.isApiMode(channel)) return res.status(400).json({ error: 'That match\'s channel isn\'t in API mode' });

  const token = clubPass.createPass(match, viewerId);
  const host = process.env.PUBLIC_HOST ? `https://${process.env.PUBLIC_HOST}` : `${req.protocol}://${req.get('host')}`;
  const window = clubPass.passWindow(db, match);
  res.status(201).json({
    pass: {
      matchId: match.externalId,
      viewerId,
      playerUrl: `${host}/embed/${encodeURIComponent(channel.id)}?pass=${encodeURIComponent(token)}`,
      validFrom: new Date(window.from).toISOString(),
    },
  });
});

// "Stop watching on other devices": the viewer's other devices stop
// straight away, so they can start watching on this one. Optionally one
// match only.
router.post('/viewers/:viewerId/stop', (req, res) => {
  const db = readDb();
  const channelIds = new Set(Object.values(db.channels || {}).filter((c) => c.owner === req.apiAccount).map((c) => c.id));
  let matchId = null;
  if (req.body && req.body.matchId !== undefined) {
    const match = clubApi.findMatch(db, req.apiAccount, req.body.matchId);
    if (!match) return res.status(404).json({ error: 'Match not found' });
    matchId = match.id;
  }
  res.json({ stopped: clubPass.stopViewer(channelIds, req.params.viewerId, matchId) });
});

router.use((req, res) => res.status(404).json({ error: 'Not found' }));

module.exports = router;
