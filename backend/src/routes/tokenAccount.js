// The dashboard's Signed Tokens page (admin session): the account's signing
// secret and its club site settings. See signedTokens.js.

const express = require('express');
const signedTokens = require('../signedTokens');
const { readDb } = require('../db');
const { requireAuth } = require('../authMiddleware');
const { currentAccount } = require('../accounts');

const router = express.Router();
router.use(requireAuth);

function tokensChannels(db, account) {
  return Object.values(db.channels || {}).filter((c) => c.owner === account && signedTokens.isTokensMode(c));
}

// Whether to show the Signed Tokens button in the header.
router.get('/status', (req, res) => {
  res.json({ enabled: tokensChannels(readDb(), currentAccount(req)).length > 0 });
});

router.get('/', (req, res) => {
  const account = currentAccount(req);
  const db = readDb();
  const live = signedTokens.liveTokensChannel(db, account);
  res.json({
    channels: tokensChannels(db, account).map((c) => ({ id: c.id, name: c.name })),
    settings: signedTokens.getSettings(account),
    // Deleting the secret is off while a Signed Tokens channel is live or starting.
    liveChannel: live ? { name: live.name, isLive: !!live.isLive } : null,
  });
});

router.patch('/settings', (req, res) => {
  const { errors, settings } = signedTokens.saveSettings(currentAccount(req), req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join('. ') });
  res.json({ settings });
});

// Makes the first secret, or a new one. The only time it's ever sent out.
router.post('/secret', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const result = signedTokens.regenerateSecret(currentAccount(req));
  res.status(201).json({ secret: result.secret });
});

// Ends the previous secret's 24 hours early.
router.delete('/secret/previous', (req, res) => {
  signedTokens.stopPreviousSecret(currentAccount(req));
  res.status(204).end();
});

// Deletes the secret: every token stops working until a new one is made.
router.delete('/secret', (req, res) => {
  const result = signedTokens.deleteSecret(currentAccount(req));
  if (result.error) return res.status(409).json({ error: result.error });
  res.status(204).end();
});

module.exports = router;
