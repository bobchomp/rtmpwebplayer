// Signed Tokens: the player's "Watch here instead" button. Makes this device
// the member's current session again, stopping the other one.

const express = require('express');
const { readDb } = require('../db');
const signedTokens = require('../signedTokens');

const router = express.Router();

router.post('/session', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { channelId, token, audio } = req.body || {};
  const channel = readDb().channels[channelId];
  if (!channel || !signedTokens.isTokensMode(channel)) return res.status(404).json({ error: 'Not found' });
  const check = signedTokens.verifyToken(token, channel, { audio: audio === true });
  if (!check.ok) return res.status(403).json({ error: check.reason });
  res.json({ sid: signedTokens.startSession(channel, check.claims, { media: audio === true ? 'audio' : 'video', userAgent: req.headers['user-agent'] }) });
});

module.exports = router;
