// The dashboard's Signed Tokens page (admin session): the account's signing
// secret and its club site settings. See signedTokens.js.

const express = require('express');
const signedTokens = require('../signedTokens');
const { readDb } = require('../db');
const { requireAuth } = require('../authMiddleware');
const { currentAccount } = require('../accounts');
const plays = require('../plays');
const viewing = require('../viewing');
const findViewer = require('../findViewer');
const { audioOn } = require('../embedSecurity');
const clubEvents = require('../clubEvents');
const { UPLOAD_HOST } = require('../uploadHost');
const streamWatch = require('../streamWatch');
const { readDb: readDbFresh, writeDb } = require('../db');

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
    // Where the admin's browser sends clips for Find the viewer (uploadHost.js).
    uploadBase: UPLOAD_HOST ? `https://${UPLOAD_HOST}` : null,
  });
});

router.patch('/settings', (req, res) => {
  const { errors, settings } = signedTokens.saveSettings(currentAccount(req), req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join('. ') });
  res.json({ settings });
});

// ---- Live events (clubEvents.js) ----

// The events address and the last 20 events.
router.get('/events', (req, res) => {
  const account = currentAccount(req);
  res.json({ address: signedTokens.getSettings(account).eventsUrl, events: clubEvents.recent(account) });
});

// Sets the events address ("" removes it). Kept exactly as typed, query
// string included; only ever shown back without the query string.
router.put('/events/address', async (req, res) => {
  const account = currentAccount(req);
  const url = typeof (req.body || {}).address === 'string' ? req.body.address.trim() : '';
  if (url) {
    const problem = clubEvents.addressProblem(url);
    if (problem) return res.status(400).json({ error: problem });
    const target = await clubEvents.resolvePublic(url);
    if (target.error) return res.status(400).json({ error: `That address can't be used: ${target.error}.` });
  }
  const db = readDbFresh();
  db.tokenSettings = db.tokenSettings || {};
  const s = db.tokenSettings[account] = db.tokenSettings[account] || {};
  if (url) s.eventsUrl = url;
  else delete s.eventsUrl;
  writeDb(db);
  clubEvents.addressChanged(account);
  res.json({ address: signedTokens.getSettings(account).eventsUrl });
});

// "Send a test event": one, now, and how it went.
router.post('/events/test', async (req, res) => {
  const account = currentAccount(req);
  if (!signedTokens.getSettings(account).eventsUrl) return res.status(400).json({ error: 'Save an events address first.' });
  const r = await clubEvents.sendTest(account, (channel) => streamWatch.status(channel));
  res.json(r);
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

// Try a test token: a token for member "dashboard-test" (see signedTokens.js)
// to try a Signed Tokens channel's player from the dashboard.
router.post('/test-token', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const channel = readDb().channels[req.body && req.body.channelId];
  if (!channel || channel.owner !== currentAccount(req) || !signedTokens.isTokensMode(channel)) {
    return res.status(404).json({ error: 'Channel not found' });
  }
  const media = req.body.media === 'audio' ? 'audio' : 'video';
  const token = signedTokens.makeTestToken(channel, media);
  if (!token) return res.status(409).json({ error: 'Create a signing secret first.' });
  res.json({ token, media, isLive: !!channel.isLive, audioOn: audioOn(channel) });
});

// Find the viewer: everyone who watched a channel in a date range, with
// their invisible code number. The page scores each one against the stills
// itself, so the stills never leave the browser.
router.get('/viewers', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const account = currentAccount(req);
  const channel = readDb().channels[req.query.channelId];
  if (!channel || channel.owner !== account) return res.status(404).json({ error: 'Channel not found' });
  res.json({ viewers: findViewer.candidates({ account, channelId: channel.id, from: req.query.from, to: req.query.to }) });
});

// Viewing records: one viewer's sessions on a channel, as the club site's
// server sees them (GET /api/viewing/:channelId).
router.get('/viewing', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const account = currentAccount(req);
  const channel = readDb().channels[req.query.channelId];
  if (!channel || channel.owner !== account) return res.status(404).json({ error: 'Channel not found' });
  const viewer = typeof req.query.viewer === 'string' ? req.query.viewer.trim() : '';
  if (!viewer || viewer.length > 100) return res.status(400).json({ error: 'Enter a viewer ID.' });
  res.json(viewing.report({ account, channelId: channel.id, viewerId: viewer }));
});

router.get('/viewing/matches', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const account = currentAccount(req);
  const channel = readDb().channels[req.query.channelId];
  if (!channel || channel.owner !== account) return res.status(404).json({ error: 'Channel not found' });
  res.json(viewing.matchSummaries({ account, channelId: channel.id, limit: 10 }));
});

// Everything held for one viewer ID, on every channel: viewing records and
// Stats rows.
router.delete('/viewing', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const account = currentAccount(req);
  const viewer = typeof (req.body && req.body.viewer) === 'string' ? req.body.viewer.trim() : '';
  if (!viewer || viewer.length > 100) return res.status(400).json({ error: 'Enter a viewer ID.' });
  const sessions = viewing.deleteViewer(account, viewer);
  const statsRows = plays.deleteViewer(account, viewer);
  res.json({ sessions, statsRows });
});

module.exports = router;
