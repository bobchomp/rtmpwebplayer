const express = require('express');
const { Readable } = require('stream');
const { readDb } = require('../db');
const { isRefererAllowed, isDirectNavigation, embedHiddenFor, audioOn, asViewer } = require('../embedSecurity');
const { ownsChannel } = require('../accounts');
const signedTokens = require('../signedTokens');
const countryBlock = require('../countryBlock');

const viewing = require('../viewing');
const lowVersion = require('../lowVersion');
const versionClock = require('../versionClock');
const streamHealth = require('../streamHealth');
const router = express.Router();
const HLS_INTERNAL_URL = process.env.HLS_INTERNAL_URL || 'http://rtmp:8080';

// Public HLS playback, addressed by the channel's public id — never the secret
// stream key. This proxies to the rtmp container's internal-only HTTP port,
// which is keyed by stream key but is never reachable from outside the
// docker network, so the key never reaches a viewer's browser.
//
// /:channelId/audio/:file is the audio player's sound-only stream (made by
// the RTMP server's relay-start.sh while the audio player is switched on),
// with the same checks.
//
// /:channelId/low/:file is the smaller version (see lowVersion.js). While
// it's arriving, index.m3u8 is a playlist offering both versions: main.m3u8
// (the main stream's own playlist) and low/index.m3u8.
router.get('/:channelId/:file', (req, res) => serveHls(req, res, { audio: false, low: false }));
router.get('/:channelId/audio/:file', (req, res) => serveHls(req, res, { audio: true, low: false }));
router.get('/:channelId/low/:file', (req, res) => serveHls(req, res, { audio: false, low: true }));

// Used for a version's BANDWIDTH when the RTMP server's stats can't be read.
const FALLBACK_KBPS = { main: 6000, low: 2500 };

// The playlist offering both versions, or null to serve the main stream's
// playlist as usual (the smaller version isn't arriving or ready yet). Each
// version's address carries the request's own query (the Signed Tokens
// token and session), since a player doesn't carry it over by itself.
async function bothVersions(req, channel) {
  if (channel.lowVersion !== true || !lowVersion.isArriving(channel.id)) return null;
  // Only once both versions' pieces can be marked with their clock times
  // (versionClock.js), about 25 seconds after the smaller version starts.
  if (!versionClock.ready(channel)) return null;
  const base = `${HLS_INTERNAL_URL}/hls/${channel.streamKey}`;
  try {
    const [main, low] = await Promise.all([fetch(`${base}/index.m3u8`), fetch(`${base}${lowVersion.SUFFIX}/index.m3u8`)]);
    if (!main.ok || !low.ok) return null;
  } catch (err) {
    return null;
  }
  const [mainHealth, lowHealth] = await Promise.all([
    streamHealth.health(channel.streamKey).catch(() => ({})),
    streamHealth.health(channel.streamKey + lowVersion.SUFFIX).catch(() => ({})),
  ]);
  const at = req.originalUrl.indexOf('?');
  const query = at === -1 ? '' : req.originalUrl.slice(at);
  const entry = (h, fallbackKbps, uri) => {
    // A little over what arrives, for the playlist and piece overhead.
    const bandwidth = Math.round((h.bitrateKbps || fallbackKbps) * 1000 * 1.1);
    const resolution = h.width && h.height ? `,RESOLUTION=${h.width}x${h.height}` : '';
    return `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth}${resolution}\n${uri}${query}`;
  };
  return ['#EXTM3U', '#EXT-X-VERSION:3',
    entry(mainHealth, FALLBACK_KBPS.main, 'main.m3u8'),
    entry(lowHealth, FALLBACK_KBPS.low, 'low/index.m3u8'), ''].join('\n');
}

async function serveHls(req, res, { audio, low }) {
  const { channelId, file } = req.params;

  // Never store anything from here by default - in particular the errors
  // ("not found" while a stream is starting up or offline), which a CDN
  // cache rule could otherwise keep and hand out for hours. Only finished
  // video segments are marked cacheable, further down.
  res.set('Cache-Control', 'no-store');

  // nginx-rtmp (and the audio ffmpeg) only ever write index.m3u8 and
  // numbered .ts segments here.
  if (!/^[A-Za-z0-9_-]+\.(m3u8|ts)$/.test(file)) return res.status(400).send('Bad request');

  // Stops someone bypassing the iframe entirely by hotlinking these URLs
  // into their own player on another site - see ALLOWED_EMBED_DOMAINS.
  if (!isRefererAllowed(req)) return res.status(403).send('Forbidden');

  // Blocks pasting a raw manifest/segment URL straight into a browser's
  // address bar - real playback (hls.js's fetch()/XHR calls, or a native
  // <video src> load) never has Sec-Fetch-Dest: document, so this doesn't
  // touch actual viewers either from the embed or the /watch page.
  if (isDirectNavigation(req)) return res.status(403).send('Forbidden');

  const db = readDb();
  const channel = db.channels[channelId];
  if (!channel) return res.status(404).send('Not found');

  const tokensMode = signedTokens.isTokensMode(channel);
  const isOwner = ownsChannel(channel, req.session && req.session.account) && !asViewer(req);
  // Blocked countries: no playlist. (Video pieces stay cacheable; without a
  // playlist there's nothing to fetch them with.)
  if (file.endsWith('.m3u8') && !isOwner && countryBlock.isBlocked(req, channel)) return res.status(403).send('Forbidden');
  // The audio player switched off: nothing, playlist or pieces.
  if (audio && !audioOn(channel) && !isOwner) return res.status(404).send('Not found');
  // The smaller version switched off, or this name not one it uses.
  if (low && channel.lowVersion !== true) return res.status(404).send('Not found');
  // The smaller version has stopped: its last playlist would otherwise
  // just stop updating, and a player on it would freeze. Refused, the
  // player moves to the main stream by itself.
  if (low && file.endsWith('.m3u8') && (!lowVersion.isArriving(channel.id) || !versionClock.ready(channel))) return res.status(404).send('Not found');
  if (!audio && !low && file === 'main.m3u8' && channel.lowVersion !== true) return res.status(404).send('Not found');
  if (tokensMode && file.endsWith('.ts') && !ownsChannel(channel, req.session && req.session.account)) {
    // Signed Tokens: a video piece needs this broadcast's code, from the
    // playlist, rather than a token (so Cloudflare can cache it).
    if (!signedTokens.segmentCodeMatches(channel, req.query.c, { audio })) return res.status(403).send('Forbidden');
  } else if (tokensMode && embedHiddenFor(req, channel, ownsChannel, { audio })) {
    // Signed Tokens playlist without a valid token and current session.
    return res.status(403).send('Forbidden');
  } else if (embedHiddenFor(req, channel, ownsChannel, { audio })) {
    // "Your Website" (or the audio player) switched off: nothing to play.
    return res.status(404).send('Not found');
  }

  // Signed Tokens: viewing records' cross-check - the server saw this
  // session fetch the stream.
  if (tokensMode && !isOwner && file.endsWith('.m3u8')) {
    try {
      viewing.serverSeen(req.query.sid);
    } catch (err) { /* recording never gets in the way */ }
  }

  if (!audio && !low && file === 'index.m3u8') {
    const master = await bothVersions(req, channel);
    if (master) {
      res.set('Access-Control-Allow-Origin', '*');
      res.set('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(master);
    }
  }

  const folder = audio ? 'hls-audio' : 'hls';
  const key = channel.streamKey + (low ? lowVersion.SUFFIX : '');
  const upstreamFile = !audio && !low && file === 'main.m3u8' ? 'index.m3u8' : file;
  const target = `${HLS_INTERNAL_URL}/${folder}/${key}/${upstreamFile}`;

  let upstream;
  try {
    upstream = await fetch(target);
  } catch (err) {
    return res.status(502).send('Upstream error');
  }

  if (!upstream.ok) return res.status(upstream.status).send();

  res.set('Access-Control-Allow-Origin', '*');

  if (file.endsWith('.m3u8')) {
    // "no-cache" alone permits a cache to store this and revalidate later -
    // but there's no ETag/Last-Modified here to revalidate against, so an
    // intermediate cache (CDN or browser) could end up just treating a
    // stored copy as good indefinitely. "no-store" leaves no ambiguity: the
    // live playlist must never be served from any cache - it's tiny and
    // needs to reflect the real live edge on every single request.
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-store');

    // The actual video segments (below) ARE safe to cache at the CDN, which
    // is what actually matters for handling a lot of concurrent viewers -
    // but nginx numbers segment files per-stream-key (0.ts, 1.ts, ...), and
    // those filenames get reused every time a new broadcast starts on the
    // same channel. Tagging each segment reference in the manifest with this
    // broadcast's start time makes every session's segment URLs unique, so a
    // CDN can cache them for a long time with zero risk of ever serving a
    // stale one from a previous, unrelated stream.
    const token = encodeURIComponent(channel.lastLiveAt || '');
    const text = await upstream.text();
    // The two versions offered together: each piece marked with the clock
    // time it starts at, so the player lines them up (versionClock.js).
    const timed = !audio && (low || file === 'main.m3u8');
    let anyTimed = false;
    const rewritten = text
      .split('\n')
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return line;
        const tagged = token ? trimmed + '?s=' + token : trimmed;
        const uri = tokensMode ? tagged + (token ? '&' : '?') + 'c=' + signedTokens.segmentCode(channel, { audio }) : tagged;
        const at = timed ? versionClock.pieceTime(channel, key, trimmed) : null;
        if (at) anyTimed = true;
        return at ? `#EXT-X-PROGRAM-DATE-TIME:${at}\n${uri}` : uri;
      })
      .join('\n');
    // The smaller version's own timestamps don't match the main stream's,
    // so it gets its own discontinuity numbers: hls.js then places its
    // pieces by the times above rather than by their timestamps.
    if (low && anyTimed) return res.send(versionClock.ownDiscontinuities(rewritten));
    return res.send(rewritten);
  }

  if (file.endsWith('.ts')) {
    res.set('Content-Type', 'video/mp2t');
    // Safe to cache for a long time now that each broadcast's segment URLs
    // are unique (see the manifest rewrite above) - a segment's bytes never
    // change once nginx finishes writing it, and an old URL simply never
    // gets requested again once its broadcast ends.
    res.set('Cache-Control', 'public, max-age=86400, immutable');
  }

  // Stream the response through rather than buffering the whole segment (up
  // to a couple of MB each) into memory first - matters once many viewers
  // are being served at once, especially on a small droplet.
  const upstreamStream = Readable.fromWeb(upstream.body);
  upstreamStream.on('error', () => {
    if (!res.headersSent) res.status(502);
    res.end();
  });
  upstreamStream.pipe(res);
}

module.exports = router;
