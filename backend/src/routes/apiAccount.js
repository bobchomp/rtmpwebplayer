// The dashboard's API page (admin session, not an API key): the account's
// keys, its API settings and the matches its website has created.

const express = require('express');
const clubApi = require('../clubApi');
const { readDb } = require('../db');
const { requireAuth } = require('../authMiddleware');
const { currentAccount } = require('../accounts');

const router = express.Router();
router.use(requireAuth);

function apiEnabled(db, account) {
  return Object.values(db.channels || {}).some((c) => c.owner === account && clubApi.isApiMode(c));
}

// Whether to show the API button in the header.
router.get('/status', (req, res) => {
  res.json({ enabled: apiEnabled(readDb(), currentAccount(req)) });
});

router.get('/', (req, res) => {
  const account = currentAccount(req);
  const db = readDb();
  const channels = Object.values(db.channels || {}).filter((c) => c.owner === account);
  const names = Object.fromEntries(channels.map((c) => [c.id, c.name]));
  res.json({
    enabled: apiEnabled(db, account),
    channels: channels.filter(clubApi.isApiMode).map((c) => ({ id: c.id, name: c.name })),
    keys: clubApi.listKeys(account),
    settings: clubApi.getSettings(account),
    matches: clubApi.listMatches(account).map((m) => Object.assign(clubApi.publicMatch(m), { channelName: names[m.channelId] || '' })),
  });
});

router.post('/keys', (req, res) => {
  const { key, secret } = clubApi.createKey(currentAccount(req), req.body && req.body.name);
  res.status(201).json({ key, secret });
});

router.delete('/keys/:id', (req, res) => {
  if (!clubApi.revokeKey(currentAccount(req), req.params.id)) return res.status(404).json({ error: 'Key not found' });
  res.status(204).end();
});

router.patch('/settings', (req, res) => {
  const { errors, settings } = clubApi.saveSettings(currentAccount(req), req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join('. ') });
  res.json({ settings });
});

router.delete('/matches/:id', (req, res) => {
  if (!clubApi.deleteMatch(currentAccount(req), req.params.id)) return res.status(404).json({ error: 'Match not found' });
  res.status(204).end();
});

module.exports = router;
