const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readDb, writeDb, DATA_DIR } = require('./db');
const geoip = require('./geoip');
const { serviceKey } = require('./serviceWindow');
const channelText = require('./channelText');

const PLAYS_FILE = path.join(DATA_DIR, 'plays.json');

// A busy service start can mean dozens of viewers' first play event landing
// within the same few seconds. Writing plays.json straight through on every
// single one would mean that many synchronous full-file rewrites blocking
// Node's single thread back to back, and the file only grows over time as
// more history accumulates, so each of those rewrites gets more expensive
// the longer this has been running. Buffering in memory and only flushing
// on a timer turns "one disk write per viewer" into "at most one disk write
// per FLUSH_INTERVAL_MS", regardless of how many people show up at once.
const FLUSH_INTERVAL_MS = 5000;

// The embed player pings every 45s while actively playing (see embed.html) -
// double that gives one full missed beat of tolerance (a brief network hiccup,
// a slow tab) before someone still genuinely watching would drop out of the
// "currently watching" count.
const ACTIVE_VIEWER_WINDOW_MS = 90 * 1000;

let plays = null; // in-memory, authoritative between flushes - null means not loaded yet
let dirty = false;

function ensurePlaysFile() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(PLAYS_FILE)) {
    fs.writeFileSync(PLAYS_FILE, JSON.stringify({ plays: [] }, null, 2));
  }
}

function readPlaysFile() {
  ensurePlaysFile();
  return JSON.parse(fs.readFileSync(PLAYS_FILE, 'utf8')).plays || [];
}

function writePlaysFile(rows) {
  ensurePlaysFile();
  const tmpFile = `${PLAYS_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify({ plays: rows }, null, 2));
  fs.renameSync(tmpFile, PLAYS_FILE);
}

// Loads plays.json into memory once. Also migrates the one-time case of an
// earlier version of this app that stored the plays array embedded directly
// in db.json instead of its own file - idempotent, since db.plays is deleted
// once migrated.
function ensureLoaded() {
  if (plays !== null) return;
  plays = readPlaysFile();

  const db = readDb();
  if (db.plays) {
    plays = plays.concat(db.plays);
    delete db.plays;
    writeDb(db);
    writePlaysFile(plays);
  }
}

// A write failure here (e.g. a full disk) must never crash the whole
// process - stats are non-critical compared to the live stream itself still
// working. Leaving `dirty` set means the next tick just retries the same
// write, so a transient failure self-heals once the underlying problem
// (e.g. disk space) is resolved, with no data lost from the in-memory copy.
function flush() {
  if (!dirty) return;
  try {
    writePlaysFile(plays);
    dirty = false;
  } catch (err) {
    console.error('Failed to flush plays.json - will retry next interval:', err.message);
  }
}

function detectDeviceType(userAgent) {
  return /Mobi|Android|iPhone|iPod|iPad/i.test(userAgent || '') ? 'Mobile' : 'Desktop';
}

// Only ever touches the in-memory array - see FLUSH_INTERVAL_MS above for
// why this deliberately doesn't write to disk itself.
// Latest heartbeat per viewer per page ("website" embed, "public-link" or
// the "audio" player),
// kept in memory only, for the dashboard's "watching now" pills. A play row
// is one per IP per service, so it can't say which page someone is on.
const liveHeartbeats = new Map();

// viewer: Signed Tokens only - { viewerId, matchKey, matchTitle } from the
// viewer's token, giving one row per viewer per match.
// The audio player's plays get their own rows (platform 'audio'), so Stats
// can show listeners apart from viewers.
function recordPlay({ channelId, ip, userAgent, source = 'website', viewer = null }) {
  const platform = source === 'audio' ? 'audio' : 'website';
  ensureLoaded();

  const db = readDb();
  const channel = db.channels[channelId];
  if (!channel) return;

  // The embed page's own play button is hidden/disabled whenever the
  // channel isn't live, and genuine playback is only ever possible while it
  // is (the HLS segments a viewer would be decoding only exist for as long
  // as the encoder is actually connected) - so a /track ping that arrives
  // while the channel is offline can't be real playback. Rejecting it here,
  // not just in the player's own UI, closes the gap regardless of what's
  // actually sending the ping (a stale/background tab, a browser extension
  // poking the <video> element, or a bot hitting this endpoint directly).
  if (!channel.isLive) return;

  const now = Date.now();
  liveHeartbeats.set(`${channelId}|${source}|${ip}`, now);
  const nowDate = new Date(now);
  const nowIso = nowDate.toISOString();

  // One row per IP per service (same London calendar date + side of the
  // 1pm AM/PM cutoff - see serviceWindow.js), not per 30-minute gap - a
  // viewer who drops off and reconnects later in the same service still
  // counts as a single view, matching how Export in Template counts rows
  // per service. Keyed off the existing row's own firstPlayAt (when its
  // service started) rather than its latestPlayAt, so it stays matched to
  // the same service for as long as that service runs.
  // Signed Tokens: one row per viewer per match instead, wherever they watch from.
  const samePlatform = (p) => (p.platform || 'website') === platform;
  const existing = plays.find((p) => samePlatform(p) && (viewer
    ? p.channelId === channelId && p.viewerId === viewer.viewerId && p.matchKey === viewer.matchKey
    : p.channelId === channelId && p.ip === ip && !p.viewerId && serviceKey(new Date(p.firstPlayAt)) === serviceKey(nowDate)));

  if (existing) {
    existing.latestPlayAt = nowIso;
    dirty = true;
    return;
  }

  const geo = geoip.lookupIp(ip);
  plays.push({
    ...(viewer ? { viewerId: viewer.viewerId, matchKey: viewer.matchKey, matchId: viewer.matchId || null, matchTitle: viewer.matchTitle } : {}),
    id: crypto.randomUUID(),
    owner: channel.owner,
    channelId,
    channelName: channel.name,
    title: channelText.title(channel) || channel.name,
    description: channelText.description(channel),
    platform,
    type: detectDeviceType(userAgent),
    // Signed Tokens viewers are known by their viewer ID, so no IP address
    // is kept for them (only the country, region and city it points to).
    ...(viewer ? {} : { ip }),
    country: geo.country,
    region: geo.region,
    city: geo.city,
    firstPlayAt: nowIso,
    latestPlayAt: nowIso,
  });
  dirty = true;
}

// Rows for the direct YouTube/Facebook outputs (see platformStats.js), which
// carry their own deterministic ids: replaces every existing row whose id
// starts with `prefix` (one broadcast's total and country rows) with `rows`,
// so a country that drops out of a refresh doesn't linger.
function replaceDirectRows(prefix, rows) {
  ensureLoaded();
  plays = plays.filter((p) => !p.id.startsWith(prefix)).concat(rows);
  dirty = true;
  flush();
}

// Reads straight from the in-memory array - always fully up to date
// regardless of the flush timer, since that's only about disk durability.
function listPlays({ owner, channelId, from, to } = {}) {
  ensureLoaded();
  let rows = plays.slice();

  if (owner) {
    rows = rows.filter((p) => p.owner === owner);
  }
  if (channelId) {
    rows = rows.filter((p) => p.channelId === channelId);
  }
  if (from) {
    const fromMs = new Date(from).getTime();
    rows = rows.filter((p) => new Date(p.latestPlayAt).getTime() >= fromMs);
  }
  if (to) {
    const toMs = new Date(to).getTime();
    rows = rows.filter((p) => new Date(p.latestPlayAt).getTime() <= toMs);
  }

  // Rows recorded before the platform field existed have none stored at
  // all - they're all website visits (the only kind that existed then), so
  // that's the correct default rather than something to migrate on disk.
  rows = rows.map((p) => (p.platform ? p : Object.assign({}, p, { platform: 'website' })));

  return rows.sort((a, b) => new Date(b.latestPlayAt) - new Date(a.latestPlayAt));
}

// Dashboard-only (see routes/channels.js) - never exposed on any public
// route. Counts distinct viewers (by IP) whose most recent heartbeat for
// this channel arrived within the last ACTIVE_VIEWER_WINDOW_MS, i.e. people
// who are plausibly still actually watching right now, not just everyone
// who's ever tuned in.
function countActiveViewers(channelId) {
  const now = Date.now();
  const counts = { website: 0, 'public-link': 0, audio: 0 };
  liveHeartbeats.forEach((at, key) => {
    if (now - at >= ACTIVE_VIEWER_WINDOW_MS) {
      liveHeartbeats.delete(key);
      return;
    }
    const [id, source] = key.split('|');
    if (id === channelId && counts[source] != null) counts[source] += 1;
  });
  return counts;
}

// Admin-only bulk delete from the Stats page. Flushed immediately (rather
// than waiting for the usual timer) since this is a deliberate, infrequent
// action where the admin expects it to actually be gone, not just removed
// from the in-memory view until the next periodic flush happens to run.
function deletePlays(ids, owner) {
  ensureLoaded();
  const idSet = new Set(ids);
  const before = plays.length;
  plays = plays.filter((p) => !(idSet.has(p.id) && p.owner === owner));
  const deletedCount = before - plays.length;
  if (deletedCount > 0) {
    dirty = true;
    flush();
  }
  return deletedCount;
}

// ---- Keeping IP addresses only as long as needed ----
//
// A website or audio row's IP address is only really needed while the service is on
// (one row per viewer per service, and the "watching now" count). So, going
// by when the viewer was last seen watching:
//   - after IP_SHORTEN_DAYS it's shortened to its network: 81.2.69.142
//     becomes 81.2.69.0, and an IPv6 address keeps its first three groups;
//   - after IP_DELETE_MONTHS it's removed altogether.
// Country, region and city were worked out when the row was recorded, and
// are kept, as is everything else in the row. Both steps are safe to repeat.
const IP_SHORTEN_DAYS = 30;
const IP_DELETE_MONTHS = 13;
const TIDY_INTERVAL_MS = 6 * 60 * 60 * 1000;

function expandIPv6(ip) {
  const [head, tail] = ip.split('::');
  const a = head ? head.split(':') : [];
  const b = tail !== undefined && tail ? tail.split(':') : [];
  const fill = tail !== undefined ? Array(Math.max(0, 8 - a.length - b.length)).fill('0') : [];
  return a.concat(fill, b);
}

function shortenIp(ip) {
  if (typeof ip !== 'string' || !ip) return ip;
  // IPv4, including the IPv4-in-IPv6 form (::ffff:81.2.69.142).
  const v4 = ip.match(/^(.*?)(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/);
  if (v4) return `${v4[1]}${v4[2]}.0`;
  if (ip.includes(':')) {
    const groups = expandIPv6(ip.split('%')[0]);
    return `${groups.slice(0, 3).join(':')}::`;
  }
  return ip;
}

function tidyIpAddresses(now = new Date()) {
  ensureLoaded();
  const shortenBefore = now.getTime() - IP_SHORTEN_DAYS * 24 * 60 * 60 * 1000;
  const deleteCutoff = new Date(now);
  deleteCutoff.setMonth(deleteCutoff.getMonth() - IP_DELETE_MONTHS);
  const deleteBefore = deleteCutoff.getTime();
  let shortened = 0;
  let removed = 0;
  plays.forEach((p) => {
    if (!p.ip) return;
    // Signed Tokens rows from before they stopped keeping one.
    if (p.viewerId) {
      delete p.ip;
      removed++;
      return;
    }
    const seen = new Date(p.latestPlayAt || p.firstPlayAt).getTime();
    if (!Number.isFinite(seen)) return;
    if (seen < deleteBefore) {
      delete p.ip;
      removed++;
    } else if (seen < shortenBefore) {
      const short = shortenIp(p.ip);
      if (short !== p.ip) {
        p.ip = short;
        shortened++;
      }
    }
  });
  if (shortened || removed) {
    dirty = true;
    flush();
    console.log(`[plays] IP addresses tidied: ${shortened} shortened, ${removed} removed`);
  }
  return { shortened, removed };
}

if (process.env.NODE_ENV !== 'test') {
  setTimeout(() => tidyIpAddresses(), 30 * 1000).unref();
  setInterval(() => tidyIpAddresses(), TIDY_INTERVAL_MS).unref();
}

// Admin panel (orgAdmin.js): a channel moved to another organisation takes
// its stats rows with it; a deleted organisation's rows go with it.
function reassignChannels(channelIds, owner) {
  ensureLoaded();
  const ids = new Set(channelIds);
  let n = 0;
  plays.forEach((p) => { if (ids.has(p.channelId) && p.owner !== owner) { p.owner = owner; n++; } });
  if (n) { dirty = true; flush(); }
  return n;
}

function deleteByOwner(owner) {
  ensureLoaded();
  const before = plays.length;
  plays = plays.filter((p) => p.owner !== owner);
  if (plays.length !== before) { dirty = true; flush(); }
  return before - plays.length;
}

setInterval(flush, FLUSH_INTERVAL_MS).unref();

// Best-effort durability for whatever's still only in memory when the
// process stops (e.g. `docker compose restart`, which sends SIGTERM before
// killing it) - without this, up to FLUSH_INTERVAL_MS worth of play history
// could be lost on every single restart.
['SIGTERM', 'SIGINT'].forEach((signal) => {
  process.on(signal, () => {
    flush();
    process.exit(0);
  });
});

// Signed Tokens: every Stats row for one viewer ID (the dashboard's
// "Delete this viewer's records").
function deleteViewer(account, viewerId) {
  ensureLoaded();
  const before = plays.length;
  plays = plays.filter((p) => !(p.owner === account && p.viewerId === viewerId));
  const n = before - plays.length;
  if (n) { dirty = true; flush(); }
  return n;
}

module.exports = { flushNow: flush, deleteViewer, recordPlay, listPlays, countActiveViewers, deletePlays, replaceDirectRows, shortenIp, tidyIpAddresses, reassignChannels, deleteByOwner };
