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
const streamHealth = require('../streamHealth');
const { currentAccount, ownsChannel } = require('../accounts');
const { embedHiddenFor, asViewer } = require('../embedSecurity');
const signedTokens = require('../signedTokens');
const countryBlock = require('../countryBlock');
const youtube = require('../youtube');
const facebook = require('../facebook');
const users = require('../users');

const lowVersion = require('../lowVersion');
const channelText = require('../channelText');
const router = express.Router();

// Sermon titles are always shown wrapped in quotes, by convention - this
// re-wraps whatever the admin typed in single quotes (stripping one layer
// of existing wrapping quotes first, straight or curly, so re-saving is
// idempotent and doesn't pile up nested quote marks). An internal
// apostrophe just sits inside the wrapping quotes as-is (e.g. "Jesus'
// Unique Commitment" -> 'Jesus' Unique Commitment') - the same convention
// already shown in the title field's own placeholder text.
//
// Two exceptions get no quotes: "Church Night" in any form (any capitals,
// spacing or a hyphen, e.g. "church night" or "Church-Night"), since it's
// the name of the meeting rather than a sermon title; and anything typed
// between two asterisks at each end ("**Carol Service**"), which saves as
// just the words inside.
const OPEN_QUOTES = new Set(['"', "'", '“', '‘']);
const CLOSE_QUOTES = new Set(['"', "'", '”', '’']);
const NO_QUOTES_TITLES = [/^church[\s-]*night[.!]?$/i];
function normalizeTitleQuotes(title) {
  let t = title.trim();
  if (!t) return t;
  if (t.length > 4 && t.startsWith('**') && t.endsWith('**')) {
    return t.slice(2, -2).trim();
  }
  if (t.length >= 2 && OPEN_QUOTES.has(t[0]) && CLOSE_QUOTES.has(t[t.length - 1])) {
    t = t.slice(1, -1).trim();
  }
  if (!t) return t;
  if (NO_QUOTES_TITLES.some((re) => re.test(t))) return t;
  return `'${t}'`;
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
  res.json(channel);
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

// Admin: the channel's Settings window - the prompts on opening the channel,
// blocked countries and, for Signed Tokens channels, the watermarks.
router.patch('/:id/settings', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });
  const body = req.body || {};

  if (body.blockedCountries !== undefined) channel.blockedCountries = countryBlock.cleanList(body.blockedCountries);
  if (body.countryMessage !== undefined) {
    const text = String(body.countryMessage).trim().slice(0, 300);
    if (text && text !== countryBlock.DEFAULT_MESSAGE) channel.countryMessage = text;
    else delete channel.countryMessage;
  }
  if (typeof body.watermarkCorner === 'boolean') channel.watermarkCorner = body.watermarkCorner;
  if (body.watermarkStrength === 'subtle' || body.watermarkStrength === 'standard') channel.watermarkStrength = body.watermarkStrength;
  if (typeof body.watermarkCode === 'boolean') channel.watermarkCode = body.watermarkCode;
  // The smaller version (see lowVersion.js): off unless switched on.
  if (body.lowVersion === true) channel.lowVersion = true;
  else if (body.lowVersion === false) delete channel.lowVersion;
  // The title and live thumbnail prompts: on unless switched off, so only
  // false is stored.
  // Quotes round the title likewise, and showing a title at all (channelText.js),
  // and the LIVE badge in the player's top-left corner.
  ['promptTitles', 'promptThumbnail', 'quoteTitles', 'showTitles', 'showLiveBadge'].forEach((key) => {
    if (body[key] === true) delete channel[key];
    else if (body[key] === false) channel[key] = false;
  });
  writeDb(db);
  res.json(channel);
});

// Admin: toggle whether the "Your Website" embed player shows this channel
// (embedEnabled; missing counts as on). The embed switch was removed once
// and brought back under a new field name, so a websiteEnabled:false left on
// disk by the old version can't switch anyone off by surprise.
router.patch('/:id/website-settings', requireAuth, (req, res) => {
  const db = readDb();
  const channel = ownChannel(db, req);
  if (!channel) return res.status(404).json({ error: 'Not found' });

  if (typeof req.body.embedEnabled === 'boolean') {
    channel.embedEnabled = req.body.embedEnabled;
  }
  // HTML (the embed code, open to anyone) or Signed Tokens (only viewers
  // with a token from the club site - see signedTokens.js).
  if (req.body.websiteMode === 'html' || req.body.websiteMode === 'tokens') {
    // Switching to Signed Tokens needs the feature (admin panel); switching
    // back to HTML is always allowed.
    if (req.body.websiteMode === 'tokens' && channel.websiteMode !== 'tokens'
      && !users.orgFeatures(db, channel.owner).signedTokens) {
      return res.status(403).json({ error: "This account doesn't include Signed Tokens." });
    }
    channel.websiteMode = req.body.websiteMode;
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
    // Settings can turn the quotes off, for titles that aren't sermon titles.
    channel.title = channel.quoteTitles === false ? req.body.title.trim() : normalizeTitleQuotes(req.body.title);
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

  // The audio player: the stream's sound only, on your website. It follows
  // Your website's HTML or Signed Tokens choice, so it's allowed with both.
  if (req.body && req.body.type === 'audio') {
    if (channel.outputs.some((o) => o.type === 'audio')) {
      return res.status(400).json({ error: 'This channel already has an audio player' });
    }
    channel.outputs.push({ id: crypto.randomUUID(), type: 'audio', enabled: true });
    writeDb(db);
    return res.status(201).json(channel);
  }

  if (req.body && req.body.type === 'public-link') {
    if (!users.orgFeatures(db, channel.owner).publicLink) {
      return res.status(403).json({ error: "This account doesn't include the Public Link." });
    }
    if (channel.websiteMode === 'tokens') {
      return res.status(400).json({ error: 'A Public Link isn\'t available while Your website uses Signed Tokens' });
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

  if (output.type === 'public-link' || output.type === 'audio') {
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
  // offline, so it shows the cover image rather than looking broken. The
  // audio player (?audio=1) goes by its own switch instead.
  const hidden = embedHiddenFor(req, channel, ownsChannel, { audio: req.query.audio === '1' });
  const isOwner = ownsChannel(channel, currentAccount(req)) && !asViewer(req);
  // Signed Tokens: whether this viewer may watch, and if not, why - so the
  // player can say "watching on another device" or "access has ended".
  const tokenAccess = channel.websiteMode === 'tokens' && !isOwner ? signedTokens.viewerAccess(req, channel, { audio: req.query.audio === '1' }) : null;
  // Blocked countries: the player shows the channel's message instead.
  const countryBlocked = !isOwner && countryBlock.isBlocked(req, channel);
  res.json({
    id: channel.id,
    name: channel.name,
    isLive: hidden || countryBlocked ? false : channel.isLive,
    // Owner only (the dashboard): the encoder is connected but the channel
    // isn't live yet - the LIVE_DELAY_MS wait in rtmpHooks.js.
    starting: isOwner ? !!channel.publishing && !channel.isLive : undefined,
    access: countryBlocked ? 'country' : tokenAccess ? (tokenAccess.ok ? 'ok' : tokenAccess.reason) : undefined,
    countryMessage: countryBlocked ? countryBlock.message(channel) : undefined,
    siteUrl: tokenAccess ? signedTokens.getSettings(channel.owner).siteUrl : undefined,
    // Already public on the embed/watch pages; lets both show a title
    // edited mid-stream without a reload.
    title: channelText.title(channel),
    description: channelText.description(channel),
    lastLiveAt: channel.lastLiveAt,
    coverUrl: channel.activeCoverImage ? `/uploads/${channel.activeCoverImage}` : null,
    liveThumbnailUrl: channel.activeLiveThumbnail ? `/uploads/${channel.activeLiveThumbnail}` : null,
    // The LIVE badge in the player's corner (Settings), so turning it off
    // reaches players already open.
    liveBadge: channel.showLiveBadge !== false,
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
    const main = await streamHealth.health(channel.streamKey);
    // The smaller version too, when the channel uses one.
    if (channel.lowVersion === true) {
      main.low = await streamHealth.health(channel.streamKey + lowVersion.SUFFIX).catch(() => ({ connected: false }));
    }
    res.json(main);
  } catch (err) {
    res.status(502).json({ error: 'Couldn\'t read the stream details from the RTMP server.' });
  }
});

module.exports = router;
module.exports.MAX_OUTPUTS = MAX_OUTPUTS;
module.exports.normalizeTitleQuotes = normalizeTitleQuotes;
