// Signed Tokens: viewing records (see viewing.js).
//
//   POST /api/viewing/checkin        the player's running totals
//   GET  /api/viewing/:channelId     one member's records, for the club
//                                    site's server, with a stats token
//   GET  /api/viewing/:channelId/matches   each match's summary, likewise
//   POST /api/viewing/:channelId/find      which member's player a
//                                    recording came from, likewise
//   GET  /api/viewing/:channelId/status    the incoming stream's checks
//                                    (streamWatch.js), likewise
//   POST /api/viewing/:channelId/find/uploads   clips from the admin's
//                                    browser, on the upload address only,
//                                    with an upload token (findUploads.js)
//   GET  /api/viewing/:channelId/find/:id  that search's result, with a
//                                    stats token

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');
const { readDb } = require('../db');
const findViewer = require('../findViewer');
const watermark = require('../public/watermark-code');
const signedTokens = require('../signedTokens');
const viewing = require('../viewing');
const streamWatch = require('../streamWatch');
const findUploads = require('../findUploads');
const { isUploadHost } = require('../uploadHost');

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

// 60 requests a minute per account. The stream status has its own 60 (the
// club site asks every 10 seconds on a matchday), so it never uses these up.
const RATE_LIMIT = 60;
const buckets = { main: new Map(), status: new Map() }; // account -> { windowStart, count }
function overLimit(account, bucket = 'main') {
  const rate = buckets[bucket];
  const now = Date.now();
  const r = rate.get(account);
  if (!r || now - r.windowStart >= 60 * 1000) {
    rate.set(account, { windowStart: now, count: 1 });
    return false;
  }
  r.count += 1;
  return r.count > RATE_LIMIT;
}

// The stats token, the channel and the rate limit, shared by every request
// from the club site's server. Returns { account, channel }, or null once it
// has replied with the error.
function authorise(req, res, { bucket = 'main' } = {}) {
  // No CORS headers: only the club site's server calls this.
  res.set('Cache-Control', 'no-store');
  const auth = req.headers.authorization || '';
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  const check = m ? signedTokens.verifyStatsToken(m[1]) : { ok: false };
  if (!check.ok) {
    res.status(401).json({ error: 'A valid stats token is needed.' });
    return null;
  }
  const channel = readDb().channels[req.params.channelId];
  if (!channel || channel.owner !== check.account) {
    res.status(404).json({ error: 'Channel not found.' });
    return null;
  }
  if (overLimit(check.account, bucket)) {
    res.set('Retry-After', '60');
    res.status(429).json({ error: 'Too many requests. Try again in a minute.' });
    return null;
  }
  return { account: check.account, channel };
}

// An optional match_id in the query: null when absent, false when invalid.
function matchIdFrom(req) {
  if (req.query.match_id === undefined) return null;
  const id = typeof req.query.match_id === 'string' ? req.query.match_id.trim() : '';
  return id && id.length <= 100 ? id : false;
}

// Every member's sessions for each match, added up (see matchSummaries).
router.get('/:channelId/matches', (req, res) => {
  const ok = authorise(req, res);
  if (!ok) return;
  const matchId = matchIdFrom(req);
  if (matchId === false) return res.status(400).json({ error: 'match_id must be 1 to 100 characters.' });
  let limit = 10;
  if (req.query.limit !== undefined) {
    limit = Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return res.status(400).json({ error: 'limit must be a whole number from 1 to 50.' });
  }
  res.json(viewing.matchSummaries({ account: ok.account, channelId: ok.channel.id, matchId, limit }));
});

// The incoming stream's state and checks, from what's already known: it
// never looks at the stream for a request.
router.get('/:channelId/status', (req, res) => {
  const ok = authorise(req, res, { bucket: 'status' });
  if (!ok) return;
  if (!signedTokens.isTokensMode(ok.channel)) return res.status(404).json({ error: 'Channel not found.' });
  res.json(streamWatch.status(ok.channel));
});

// ---- Find the viewer ----
//
// Reading files takes real work, so: 20 searches an hour per account
// (shared with uploads, findUploads.js), at most 2 at once on the server,
// up to 12 files of 200 MB each.
const FIND_AT_ONCE = 2;
const FIND_MAX_FILES = 12;
const FIND_MAX_BYTES = 200 * 1024 * 1024;
let findRunning = 0;

const FIND_DIR = path.join(os.tmpdir(), 'rwp-find');
const findUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => fs.mkdir(FIND_DIR, { recursive: true }, (err) => cb(err, FIND_DIR)),
  }),
  limits: { files: FIND_MAX_FILES, fileSize: FIND_MAX_BYTES, fields: 10, fieldSize: 1024 },
}).array('files', FIND_MAX_FILES);

router.post('/:channelId/find', (req, res) => {
  const ok = authorise(req, res);
  if (!ok) return;
  const dates = findViewer.searchDates(req.query);
  if (typeof dates === 'string') return res.status(400).json({ error: dates });
  if (findUploads.overFindLimit(ok.account)) {
    res.set('Retry-After', '3600');
    return res.status(429).json({ error: 'Up to 20 searches an hour. Try again later.' });
  }
  if (findRunning >= FIND_AT_ONCE) {
    res.set('Retry-After', '30');
    return res.status(503).json({ error: 'Busy reading other recordings. Try again in 30 seconds.' });
  }
  findRunning += 1;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    findRunning -= 1;
    findViewer.removeFiles(req.files);
  };
  res.on('close', finish);

  findUpload(req, res, async (err) => {
    try {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Each file can be up to 200 MB.' });
        if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
          return res.status(400).json({ error: `Send up to ${FIND_MAX_FILES} files, as multipart form data, each in a field named files.` });
        }
        return res.status(400).json({ error: 'The upload couldn\'t be read. Send multipart form data with the files in a field named files.' });
      }
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ error: 'Send at least one picture or clip, in a field named files.' });

      const { stills, unreadable } = await findViewer.stillsFromFiles(files);
      findViewer.removeFiles(files);
      if (!stills.length) {
        return res.status(400).json({ error: 'None of the files could be read. Send PNG, JPEG or WebP pictures, or MP4, MOV, MKV or WebM clips.', unreadable });
      }
      res.json(findViewer.searchReply({ account: ok.account, channel: ok.channel, dates, stills, unreadable }));
    } catch (e) {
      console.error('[viewing] Find the viewer failed:', e.message);
      if (!res.headersSent) res.status(500).json({ error: 'Something went wrong reading the files.' });
    } finally {
      finish();
    }
  });
});

// Clips sent straight from the admin's browser (findUploads.js): only on
// the upload address, which index.js keeps to this route alone.
router.options('/:channelId/find/uploads', (req, res, next) => (isUploadHost(req) ? findUploads.preflight(req, res) : next()));
router.post('/:channelId/find/uploads', (req, res, next) => (isUploadHost(req) ? findUploads.upload(req, res) : next()));

// A search's result, for the club site's server.
router.get('/:channelId/find/:searchId', (req, res) => {
  const ok = authorise(req, res);
  if (!ok) return;
  const r = findUploads.result(ok.account, ok.channel.id, req.params.searchId);
  if (!r) return res.status(404).json({ error: 'Search not found. Results are kept for an hour after the search finishes.' });
  res.json(r);
});

router.get('/:channelId', (req, res) => {
  const ok = authorise(req, res);
  if (!ok) return;
  const check = { account: ok.account };
  const channel = ok.channel;

  const viewer = typeof req.query.viewer === 'string' ? req.query.viewer.trim() : '';
  if (!viewer || viewer.length > 100) return res.status(400).json({ error: 'viewer is required, up to 100 characters.' });
  const matchId = matchIdFrom(req);
  if (matchId === false) return res.status(400).json({ error: 'match_id must be 1 to 100 characters.' });

  res.json(viewing.report({ account: check.account, channelId: channel.id, viewerId: viewer, matchId }));
});

module.exports = router;
