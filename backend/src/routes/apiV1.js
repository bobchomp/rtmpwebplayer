// The API a club's own website calls, from its server, with one of the
// account's API keys: `Authorization: Bearer rwp_...`. Everything is scoped
// to the key's account. See clubApi.js, and the API page in the dashboard
// for the documentation the club site's developer works from.
//
// Stage 1: channels and matches. Passes come next.

const express = require('express');
const clubApi = require('../clubApi');
const { readDb } = require('../db');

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

router.use((req, res) => res.status(404).json({ error: 'Not found' }));

module.exports = router;
