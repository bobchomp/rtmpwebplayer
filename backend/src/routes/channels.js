const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

const { readDb, writeDb } = require('../db');
const { requireAuth } = require('../authMiddleware');
const plays = require('../plays');
const streamSessions = require('../streamSessions');
const liveOutputs = require('../liveOutputs');
const clubApi = require('../clubApi');
const clubPass = require('../clubPass');
const streamHealth = require('../streamHealth');
const recordings = require('../recordings');
const recordingSessions = require('../recordingSessions');
const { currentAccount, ownsChannel } = require('../accounts');
const { embedHiddenFor } = require('../embedSecurity');
const youtube = require('../youtube');
const facebook = require('../facebook');

const router = express.Router();

// Sermon titles are always shown wrapped in quotes, by convention - this
// re-wraps whatever the admin typed in single quotes (stripping one layer
// of existing wrapping quotes first, straight or curly, so re-saving is
// idempotent and doesn't pile up nested quote marks). An internal
// apostrophe just sits inside the wrapping quotes as-is (e.g. "Jesus'
// Unique Commitment" -> 'Jesus' Unique Commitment') - the same convention
// already shown in the title field's own placeholder text.
const OPEN_QUOTES = new Set(['"', "'", '“', '‘']);
const CLOSE_QUOTES = new Set(['"', "'", '”', '’']);
function normalizeTitleQuotes(title) {
  let t = title.trim();
  if (!t) return t;
  if (t.length >= 2 && OPEN_QUOTES.has(t[0]) && CLOSE_QUOTES.has(t[t.length - 1])) {
    t = t.slice(1, -1).trim();
  }
  return t ? `'${t}'` : t;
}

const UPLOADS_DIR = path.join(__dirname, '..', '..', 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const ALLOWED_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${req.params.id}-${Date.now()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) return cb(new Error('Unsupported file type'));
    cb(null, true);
  },
});

function generateStreamKey() {
  return crypto.randomBytes(20).toString('hex');
}

// The logged-in account's channel for :id, or null - another account's
// channel is treated exactly like one that doesn't exist.
function ownChannel(db, req) {
  const channel = db.channels[req.params.id];
  return ownsChannel(channel, currentAccount(req)) ? channel : null;
}

// Admin: list channels (includes stream keys, admin-only)
router.get('/', requireAuth, (req, res) => {
  const db = readDb();
  const account = currentAccount(req);
  const channels = Object.values(db.channels).filter((c) => c.owner === account).sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt)
  );
  res.json(channels);
});

// Admin: create a channel
router.post('/', requireAuth, (req, res) => {
  const name = ((req.body && req.body.name) || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (name.length > 100) return res.status(400).json({ error: 'Name too long' });

  const db = readDb();
  const id = crypto.randomUUID();
  const channel = {
    id,
    owner: currentAccount(req),
    name,
    streamKey: generateStreamKey(),
    isLive: false,
    lastLiveAt: null,
    // Embed page metadata - see the /:id/metadata route below.
    title: '',
    description: '',
    coverImages: [],
    activeCoverImage: null,
    coverImageNames: {},
    liveThumbnails: [],
    activeLiveThumbnail: null,
    liveThumbnailNames: {},
    // Every output (custom RTMP relays and the public watch link) lives in
    // this one array, distinguished by `type` - see the /:id/outputs routes.
    outputs: [],
    createdAt: new Date().toISOString(),
  };
  db.channels[id] = channel;
  writeDb(db);
  res.status(201).json(channel);
});

// Admin: fetch a single channel (includes stream key, admin-only)
router.get('/:id', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });
  // API mode: the match on air, for the "Now streaming" line.
  const match = clubApi.currentMatch(db, channel);
  res.json(Object.assign({}, channel, { currentMatch: match ? clubApi.publicMatch(match) : null }));
});

// Admin: API mode's Change button - which match this stream is for.
router.patch('/:id/current-match', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });
  const match = Object.values(db.matches || {}).find((m) => m.channelId === channel.id && m.externalId === (req.body && req.body.matchId));
  if (!match) return res.status(400).json({ error: 'That match isn\'t on this channel' });
  channel.currentMatchId = match.id;
  writeDb(db);
  res.json({ currentMatch: clubApi.publicMatch(match) });
});

// Admin: rename a channel
router.patch('/:id', requireAuth, (req, res) => {
  const name = ((req.body && req.body.name) || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (name.length > 100) return res.status(400).json({ error: 'Name too long' });

  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  channel.name = name;
  writeDb(db);
  res.json(channel);
});

// Admin: toggle whether this channel records, and whether the "Your Website"
// embed player shows it (embedEnabled; missing counts as on). The embed
// switch was removed once and brought back under a new field name, so a
// websiteEnabled:false left on disk by the old version can't switch anyone
// off by surprise.
router.patch('/:id/website-settings', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  // Opt-in per channel - record-start.sh (in the rtmp container) checks this
  // via GET /api/rtmp/recording-enabled the moment a publish starts, which
  // is also where the deployment-wide kill switch (recordingsAvailable() -
  // RECORDINGS_ENABLED=false or missing R2 config) is enforced. Rejected
  // here too so turning the toggle on while disabled fails outright instead
  // of silently storing a setting that'll never actually record.
  if (req.body.recordingEnabled === true && !recordings.recordingsAvailable()) {
    return res.status(400).json({ error: 'Recording is disabled in the app config' });
  }

  if (typeof req.body.recordingEnabled === 'boolean') {
    channel.recordingEnabled = req.body.recordingEnabled;
  }
  if (typeof req.body.embedEnabled === 'boolean') {
    channel.embedEnabled = req.body.embedEnabled;
  }
  // HTML (the embed code) or API (club TV passes).
  if (req.body.websiteMode === 'html' || req.body.websiteMode === 'api') {
    channel.websiteMode = req.body.websiteMode;
    if (channel.websiteMode === 'api' && channel.isLive && !clubApi.currentMatch(db, channel)) {
      const match = clubApi.pickMatch(db, channel);
      channel.currentMatchId = match ? match.id : null;
    }
  }
  writeDb(db);
  res.json(channel);
});

// Admin: the order outputs are listed in on the channel page. 'website' is
// the Your website row; everything else is an output id. Display only.
router.patch('/:id/output-order', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });
  const order = req.body && req.body.order;
  if (!Array.isArray(order)) return res.status(400).json({ error: 'order must be a list' });
  const known = new Set(['website'].concat((channel.outputs || []).map((o) => o.id)));
  channel.outputOrder = order.filter((id, i) => typeof id === 'string' && known.has(id) && order.indexOf(id) === i);
  writeDb(db);
  res.json({ outputOrder: channel.outputOrder });
});

// Admin: update the title/description used for the embed page's metadata
// (title tag, meta/OG description, on-screen overlay) - and on a direct
// YouTube output's broadcast, if it's live.
router.patch('/:id/metadata', requireAuth, async (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  if (typeof req.body.title === 'string') {
    if (req.body.title.length > 100) {
      return res.status(400).json({ error: 'Title too long' });
    }
    channel.title = normalizeTitleQuotes(req.body.title);
  }
  if (typeof req.body.description === 'string') {
    if (req.body.description.length > 300) {
      return res.status(400).json({ error: 'Description too long' });
    }
    channel.description = req.body.description.trim();
  }
  writeDb(db);
  // Direct YouTube/Facebook outputs: update what's live right now, if anything.
  await youtube.updateBroadcastDetails(channel.id);
  await facebook.updateBroadcastDetails(channel.id);
  res.json(readDb().channels[channel.id]);
});

const MAX_OUTPUTS = 10;

// The relay-targets endpoint emits tab/newline-delimited lines for the shell
// script to parse - reject those characters here so a pasted value can never
// break that format.
const HAS_CONTROL_CHARS = /[\t\r\n]/;

function validateOutputInput(body, { partial } = {}) {
  const errors = [];
  const update = {};

  if (!partial || body.name !== undefined) {
    const name = String(body.name || '').trim();
    if (!name) errors.push('Name is required');
    if (name.length > 60) errors.push('Name too long');
    if (HAS_CONTROL_CHARS.test(name)) errors.push('Name contains invalid characters');
    update.name = name;
  }
  if (!partial || body.rtmpUrl !== undefined) {
    const rtmpUrl = String(body.rtmpUrl || '').trim().replace(/\/+$/, '');
    if (!/^rtmps?:\/\/.+/i.test(rtmpUrl)) errors.push('RTMP URL must start with rtmp:// or rtmps://');
    if (HAS_CONTROL_CHARS.test(rtmpUrl)) errors.push('RTMP URL contains invalid characters');
    update.rtmpUrl = rtmpUrl;
  }
  if (!partial || body.streamKey !== undefined) {
    const streamKey = String(body.streamKey || '').trim();
    if (!streamKey) errors.push('Stream key is required');
    if (HAS_CONTROL_CHARS.test(streamKey)) errors.push('Stream key contains invalid characters');
    update.streamKey = streamKey;
  }
  if (typeof body.enabled === 'boolean') update.enabled = body.enabled;

  return { errors, update };
}

// Admin: add an output. Most fields depend on type:
// - 'rtmp': a custom RTMP destination (e.g. Twitch, another server) -
//   relayed to automatically while live, name/URL/key required.
// - 'public-link': a direct, non-embeddable watch link for this channel (see
//   routes/watch.js) - no fields needed beyond the type itself, and a
//   channel can only have one (there's nothing to differentiate a second
//   one - it'd point at the exact same URL).
router.post('/:id/outputs', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  channel.outputs = channel.outputs || [];
  if (channel.outputs.length >= MAX_OUTPUTS) {
    return res.status(400).json({ error: `Maximum of ${MAX_OUTPUTS} outputs per channel` });
  }

  if (req.body && req.body.type === 'public-link') {
    if (clubApi.isApiMode(channel)) {
      return res.status(400).json({ error: 'A Public Link isn\'t available while Your website is in API mode' });
    }
    if (channel.outputs.some((o) => o.type === 'public-link')) {
      return res.status(400).json({ error: 'This channel already has a public link' });
    }
    // The channel id alone isn't a secret - it's the same id already visible
    // in the embed code - so the actual URL needs a random token nobody
    // could guess just by taking the embed link and swapping the path.
    const output = {
      id: crypto.randomUUID(),
      type: 'public-link',
      token: crypto.randomBytes(16).toString('hex'),
      enabled: true,
    };
    channel.outputs.push(output);
    writeDb(db);
    return res.status(201).json(channel);
  }

  const { errors, update } = validateOutputInput(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors.join(', ') });

  const output = {
    id: crypto.randomUUID(),
    type: 'rtmp',
    name: update.name,
    rtmpUrl: update.rtmpUrl,
    streamKey: update.streamKey,
    enabled: update.enabled !== undefined ? update.enabled : true,
  };
  channel.outputs.push(output);
  writeDb(db);
  res.status(201).json(channel);
});

// Admin: update an output. RTMP outputs can have their name/URL/key edited;
// a public-link output can only be switched on/off here (there's nothing
// else about it a form could meaningfully edit).
router.patch('/:id/outputs/:outputId', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  const output = (channel.outputs || []).find((o) => o.id === req.params.outputId);
  if (!output) return res.status(404).json({ error: 'Output not found' });

  if (output.type === 'public-link') {
    if (typeof req.body.enabled === 'boolean') output.enabled = req.body.enabled;
    writeDb(db);
    return res.json(channel);
  }

  // Facebook outputs come from Facebook sign-in (routes/facebookAuth.js);
  // only the switch can be changed here.
  if (output.type === 'facebook') {
    if (typeof req.body.enabled === 'boolean') output.enabled = req.body.enabled;
    const run = liveOutputs.applySwitch(channel, output);
    writeDb(db);
    if (run) run();
    return res.json(channel);
  }

  // YouTube outputs come from Google sign-in (routes/youtubeAuth.js); only
  // the switch and the privacy of future broadcasts can be changed here.
  if (output.type === 'youtube') {
    if (typeof req.body.enabled === 'boolean') output.enabled = req.body.enabled;
    if (req.body.privacyStatus !== undefined) {
      if (!youtube.PRIVACY_STATUSES.includes(req.body.privacyStatus)) {
        return res.status(400).json({ error: 'Privacy must be public, unlisted or private' });
      }
      output.privacyStatus = req.body.privacyStatus;
    }
    // Switched on or off mid-stream: start or end the broadcast now.
    const run = liveOutputs.applySwitch(channel, output);
    writeDb(db);
    if (run) run();
    return res.json(channel);
  }

  const { errors, update } = validateOutputInput(req.body || {}, { partial: true });
  if (errors.length) return res.status(400).json({ error: errors.join(', ') });

  Object.assign(output, update);
  writeDb(db);
  res.json(channel);
});

// Admin: the "All sources" switch - Your website and every output on or
// off together.
router.patch('/:id/all-outputs', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });
  if (typeof (req.body && req.body.enabled) !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
  channel.embedEnabled = req.body.enabled;
  (channel.outputs || []).forEach((o) => { o.enabled = req.body.enabled; });
  const runs = (channel.outputs || []).map((o) => liveOutputs.applySwitch(channel, o)).filter(Boolean);
  writeDb(db);
  runs.forEach((run) => run());
  res.json(channel);
});

// Admin: remove an output
router.delete('/:id/outputs/:outputId', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  const before = (channel.outputs || []).length;
  channel.outputs = (channel.outputs || []).filter((o) => o.id !== req.params.outputId);
  if (channel.outputs.length === before) return res.status(404).json({ error: 'Output not found' });

  // A YouTube/Facebook output's token goes with it.
  if (db.youtubeTokens) delete db.youtubeTokens[req.params.outputId];
  if (db.facebookTokens) delete db.facebookTokens[req.params.outputId];
  writeDb(db);
  res.json(channel);
});

// Admin: delete a channel
router.delete('/:id', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  (channel.coverImages || []).concat(channel.liveThumbnails || []).forEach((filename) => {
    const p = path.join(UPLOADS_DIR, filename);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  });
  (channel.outputs || []).forEach((o) => {
    if (db.youtubeTokens) delete db.youtubeTokens[o.id];
    if (db.facebookTokens) delete db.facebookTokens[o.id];
  });
  delete db.channels[req.params.id];
  writeDb(db);
  res.json({ ok: true });
});

// Admin: rotate the stream key (invalidates the old one immediately)
router.post('/:id/regenerate-key', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  channel.streamKey = generateStreamKey();
  channel.isLive = false;
  writeDb(db);
  res.json(channel);
});

// Registers upload/list/delete/activate/rename routes for a channel image
// gallery (offline covers, live-pending thumbnails) - each is a list of
// uploaded images, a pointer to the one currently in use, and an optional
// filename -> display-name map for images the admin has bothered to name.
function registerGalleryRoutes(routeSegment, listField, activeField, namesField) {
  // Upload a new image into the gallery. The first image ever uploaded
  // becomes active automatically; later ones are just added to the list
  // until explicitly activated.
  router.post(`/:id/${routeSegment}`, requireAuth, (req, res) => {
    const db = readDb();
    const channel = ownChannel(db, req);
    if (!channel) return res.status(404).json({ error: 'Not found' });

    upload.single('image')(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message });
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

      const fresh = readDb();
      const ch = ownChannel(fresh, req);
      if (!ch) {
        fs.unlinkSync(path.join(UPLOADS_DIR, req.file.filename));
        return res.status(404).json({ error: 'Not found' });
      }

      ch[listField] = ch[listField] || [];
      ch[listField].push(req.file.filename);
      const becameActive = !ch[activeField];
      if (becameActive) ch[activeField] = req.file.filename;
      writeDb(fresh);
      if (!(becameActive && activeField === 'activeLiveThumbnail')) return res.json(ch);
      // The channel's first Live thumbnail: also onto a live YouTube broadcast.
      youtube.updateBroadcastThumbnail(ch.id).then(() => res.json(readDb().channels[ch.id]));
    });
  });

  // Remove one image from the gallery. If it was active, falls back to no
  // active image (the player's own default-placeholder chain takes over).
  router.delete(`/:id/${routeSegment}/:filename`, requireAuth, (req, res) => {
    const db = readDb();
    const channel = ownChannel(db, req);
    if (!channel) return res.status(404).json({ error: 'Not found' });

    const filename = req.params.filename;
    const list = channel[listField] || [];
    if (!list.includes(filename)) return res.status(404).json({ error: 'Image not found' });

    channel[listField] = list.filter((f) => f !== filename);
    if (channel[activeField] === filename) channel[activeField] = null;
    if (channel[namesField]) delete channel[namesField][filename];

    const p = path.join(UPLOADS_DIR, filename);
    if (fs.existsSync(p)) fs.unlinkSync(p);

    writeDb(db);
    res.json(channel);
  });

  // Set which image in the gallery is currently in use. A Live thumbnail
  // picked while a direct YouTube output is live goes onto that broadcast too.
  router.post(`/:id/${routeSegment}/:filename/activate`, requireAuth, async (req, res) => {
    const db = readDb();
    const channel = ownChannel(db, req);
    if (!channel) return res.status(404).json({ error: 'Not found' });

    const filename = req.params.filename;
    if (!(channel[listField] || []).includes(filename)) {
      return res.status(404).json({ error: 'Image not found' });
    }

    channel[activeField] = filename;
    writeDb(db);
    if (activeField !== 'activeLiveThumbnail') return res.json(channel);
    await youtube.updateBroadcastThumbnail(channel.id);
    res.json(readDb().channels[channel.id]);
  });

  // Set (or clear, with an empty name) the display name shown for one image -
  // purely cosmetic, just so an admin picking between several near-identical
  // thumbnails in the popup can tell them apart by name instead of guessing.
  router.post(`/:id/${routeSegment}/:filename/name`, requireAuth, (req, res) => {
    const db = readDb();
    const channel = ownChannel(db, req);
    if (!channel) return res.status(404).json({ error: 'Not found' });

    const filename = req.params.filename;
    if (!(channel[listField] || []).includes(filename)) {
      return res.status(404).json({ error: 'Image not found' });
    }

    const name = ((req.body && req.body.name) || '').trim().slice(0, 60);
    channel[namesField] = channel[namesField] || {};
    if (name) {
      channel[namesField][filename] = name;
    } else {
      delete channel[namesField][filename];
    }

    writeDb(db);
    res.json(channel);
  });

  // Reorder the gallery (dragged on the channel page). Must list exactly
  // the images already there.
  router.patch(`/:id/${routeSegment}/order`, requireAuth, (req, res) => {
    const db = readDb();
    const channel = ownChannel(db, req);
    if (!channel) return res.status(404).json({ error: 'Not found' });
    const order = req.body && req.body.order;
    const current = channel[listField] || [];
    if (!Array.isArray(order) || order.length !== current.length
      || new Set(order).size !== order.length || !order.every((f) => current.includes(f))) {
      return res.status(400).json({ error: 'The images have changed. Reload the page and try again.' });
    }
    channel[listField] = order;
    writeDb(db);
    res.json(channel);
  });
}

// Admin: offline cover gallery (shown whenever the channel isn't live)
registerGalleryRoutes('covers', 'coverImages', 'activeCoverImage', 'coverImageNames');
// Admin: live-pending thumbnail gallery (shown once live, before play is pressed)
registerGalleryRoutes('live-thumbnails', 'liveThumbnails', 'activeLiveThumbnail', 'liveThumbnailNames');

// Public: live status + cover, polled by the embed player. Never exposes the stream key.
router.get('/:id/status', (req, res) => {
  const db = readDb();
  const channel = db.channels[req.params.id];
  if (!channel) return res.status(404).json({ error: 'Not found' });

  // The client's fetch() cache:'no-store' option only governs the browser's
  // own cache - it does nothing to stop an intermediary (CDN) from caching
  // this response if some other rule ever ends up matching /api/ paths, so
  // this needs to be explicit here too.
  res.set('Cache-Control', 'no-store');
  // "Your Website" switched off: the embed player is told the channel is
  // offline, so it shows the cover image rather than looking broken.
  const hidden = embedHiddenFor(req, channel, ownsChannel);
  res.json({
    id: channel.id,
    name: channel.name,
    isLive: hidden ? false : channel.isLive,
    // Already public on the embed/watch pages; lets the Public Link page
    // show a title edited mid-stream without a reload.
    title: channel.title || '',
    description: channel.description || '',
    lastLiveAt: channel.lastLiveAt,
    coverUrl: channel.activeCoverImage ? `/uploads/${channel.activeCoverImage}` : null,
    liveThumbnailUrl: channel.activeLiveThumbnail ? `/uploads/${channel.activeLiveThumbnail}` : null,
    // API mode: false when the player's ticket stopped working (stopped
    // from another device, say), so it checks why straight away.
    ...(clubApi.isApiMode(channel) && req.query.ticket
      ? { ticketOk: !!clubPass.checkTicket(req.query.ticket, channel.id) }
      : {}),
  });
});

// Admin-only - deliberately a separate route from the public /status above,
// never folded into it, so a live viewer count can never end up reachable
// from anything public.
router.get('/:id/viewers', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  res.set('Cache-Control', 'no-store');
  // Per source - see streamSessions.currentCounts.
  res.json(streamSessions.currentCounts(channel));
});

// Admin-only: the viewer graph and "Last stream" summary on the channel page.
router.get('/:id/stream-session', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });
  res.set('Cache-Control', 'no-store');
  res.json({ session: streamSessions.summary(channel) });
});

// Admin-only: the Viewers box's Update button.
router.post('/:id/stream-session/sample', requireAuth, async (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });
  try {
    await streamSessions.sampleNow(channel.id);
  } catch (err) {
    console.error(`[stream-sessions] Updating viewers for ${channel.id}: ${err.message}`);
  }
  res.json({ session: streamSessions.summary(channel) });
});

// Admin-only: what the server is receiving from the encoder (Stream health).
router.get('/:id/health', requireAuth, async (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });
  res.set('Cache-Control', 'no-store');
  try {
    res.json(await streamHealth.health(channel.streamKey));
  } catch (err) {
    res.status(502).json({ error: 'Couldn\'t read the stream details from the RTMP server.' });
  }
});

// Admin-only - past recordings across every channel, newest first, each
// tagged with its channel name for display. Backs the "All channels" option
// in the dashboard's recordings view.
router.get('/recordings/all', requireAuth, (req, res) => {
  const db = readDb();
  const account = currentAccount(req);
  const rows = recordings.listRecordings().filter((r) => r.owner === account).map((r) => ({
    ...r,
    channelName: (db.channels[r.channelId] && db.channels[r.channelId].name) || 'Deleted channel',
  }));
  res.json(rows);
});

// Admin-only - recordings currently being remuxed/uploaded right now,
// across every channel. Polled by the Recordings page to show live
// progress rather than the finished list just silently gaining a new row
// 5-30 minutes after a stream ends with no visibility in between.
router.get('/recordings/processing', requireAuth, (req, res) => {
  const account = currentAccount(req);
  res.json(recordings.listProcessingJobs().filter((job) => job.owner === account));
});

// Admin-only - polled by the channel detail page while a recording is
// active, to show the "still recording after N hours - keep going?" banner.
// Returns null when there's no in-progress recording to report on (nothing
// currently recording, or it already finished) - see recordingSessions.js.
router.get('/:id/recording-session', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  res.json(recordingSessions.getStatus(channel.streamKey));
});

// Admin-only - the answer to that banner's "Keep recording" / "Stop
// recording" buttons. Body: { continue: boolean }.
router.post('/:id/recording-session/decision', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  const shouldContinue = !!(req.body && req.body.continue);
  recordingSessions.recordDecision(channel.streamKey, shouldContinue ? 'continue' : 'stop');
  res.json({ ok: true });
});

// Admin-only - past recordings for this channel. Never public: recordings
// live in a private R2 bucket, so this is the only way to get at them.
router.get('/:id/recordings', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  res.json(recordings.listRecordings(channel.id));
});

// Admin-only - a short-lived signed R2 URL for playing/downloading one
// recording. The browser fetches the video straight from R2 with this, so
// it's R2's bandwidth serving it, not the droplet's.
router.get('/:id/recordings/:recordingId/url', requireAuth, async (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  if (!recordings.listRecordings(channel.id).some((r) => r.id === req.params.recordingId)) {
    return res.status(404).json({ error: 'Recording not found' });
  }

  try {
    const url = await recordings.getPlaybackUrl(req.params.recordingId, { download: req.query.download === '1' });
    if (!url) return res.status(404).json({ error: 'Recording not found' });
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id/recordings/:recordingId', requireAuth, async (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  if (!recordings.listRecordings(channel.id).some((r) => r.id === req.params.recordingId)) {
    return res.status(404).json({ error: 'Recording not found' });
  }

  try {
    const deleted = await recordings.deleteRecording(req.params.recordingId);
    if (!deleted) return res.status(404).json({ error: 'Recording not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.MAX_OUTPUTS = MAX_OUTPUTS;
