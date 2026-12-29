// Signed Tokens: viewing records, for the club site's refund decisions.
//
// One record per player session: from the moment a player opens with a
// valid token (or its "Watch here instead" button is pressed) until that
// page closes or stops for good. The player sends running totals (time
// playing, freezes, errors) every 15 seconds and once more as the page
// closes; this module keeps the totals honest (never down, never faster than
// real time) and works out the end reasons it can see for itself: another
// device, lost contact, the broadcast finishing.
//
// Also kept: when each broadcast went live and finished, so a member's
// records can show the gaps when the incoming stream dropped.
//
// Members are identified by the token's sub only: no names, email
// addresses, IP addresses or locations. Records are deleted after the
// account's "Keep viewing records for" setting (24 months unless changed).
//
// Stored in data/viewing/, one file per month of sessions, so a busy match
// only rewrites the current month. Written every few seconds and when the
// app stops, so a restart keeps what was already recorded.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readDb, DATA_DIR } = require('./db');

const DIR = path.join(DATA_DIR, 'viewing');
const META_FILE = path.join(DIR, 'meta.json');
const FLUSH_INTERVAL_MS = 5000;
const SWEEP_INTERVAL_MS = 30 * 1000;
// The player checks in every 15 seconds while its page is open.
const LOST_CONTACT_MS = 2 * 60 * 1000;
// Offline this long after a broadcast it was open for: the broadcast has
// finished, rather than dropped for a moment.
const STREAM_ENDED_MS = 5 * 60 * 1000;
// Check-ins are accepted for this long after a session opens (a token lasts
// at most 12 hours).
const CHECK_IN_WINDOW_MS = 36 * 60 * 60 * 1000;
const MAX_ERRORS = 50;
const DEFAULT_KEEP_MONTHS = 24;
const KEEP_MONTHS_CHOICES = [6, 12, 24, 36];

const PLAYER_END_REASONS = new Set(['closed', 'other_device', 'expired', 'error']);
// These end a session for good. The others can be undone if playback
// carries on (a page restored from the back button, a broadcast that comes
// back, a phone that reconnects).
const FINAL_END_REASONS = new Set(['other_device', 'expired']);

let loaded = false;
const shards = new Map(); // 'YYYY-MM' -> Map(id -> session)
const dirtyShards = new Set();
const bySid = new Map(); // sid hash -> session
const latest = new Map(); // owner|channel|viewer -> that member's newest session
let meta = null; // { recordedFrom, broadcasts: [{ channelId, owner, startedAt, endedAt }] }
let metaDirty = false;

function hashSid(sid) {
  return crypto.createHash('sha256').update(String(sid)).digest('base64url');
}

function shardKey(iso) {
  return iso.slice(0, 7);
}

function shardFile(key) {
  return path.join(DIR, `sessions-${key}.json`);
}

function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
  try {
    meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
  } catch (err) {
    meta = null;
  }
  if (!meta || typeof meta !== 'object') {
    meta = { recordedFrom: new Date().toISOString(), broadcasts: [] };
    metaDirty = true;
  }
  meta.broadcasts = meta.broadcasts || [];
  fs.readdirSync(DIR).forEach((name) => {
    const m = /^sessions-(\d{4}-\d{2})\.json$/.exec(name);
    if (!m) return;
    try {
      const rows = JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8')).sessions || [];
      const map = new Map();
      rows.forEach((s) => {
        map.set(s.id, s);
        if (s.sidHash) bySid.set(s.sidHash, s);
        noteLatest(s);
      });
      shards.set(m[1], map);
    } catch (err) {
      console.error(`[viewing] Couldn't read ${name}:`, err.message);
    }
  });
  if (metaDirty) flush();
}

function viewerKey(s) {
  return `${s.owner}|${s.channelId}|${s.viewerId}`;
}

function noteLatest(s) {
  const cur = latest.get(viewerKey(s));
  if (!cur || s.openedAt > cur.openedAt) latest.set(viewerKey(s), s);
}

// A newer session for the same member and channel means this one was
// taken over when that one opened: it can't count time after that.
function endIfTakenOver(s) {
  const newer = latest.get(viewerKey(s));
  if (!newer || newer === s || newer.openedAt <= s.openedAt || FINAL_END_REASONS.has(s.endReason)) return;
  s.endReason = 'other_device';
  s.endedAt = newer.openedAt;
  markDirty(s);
}

function markDirty(session) {
  dirtyShards.add(shardKey(session.openedAt));
}

// A failed write (a full disk, say) never stops playback: the records stay
// in memory and the next tick tries again.
function flush() {
  if (!loaded) return;
  try {
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
    if (metaDirty) {
      writeJson(META_FILE, meta);
      metaDirty = false;
    }
    Array.from(dirtyShards).forEach((key) => {
      const map = shards.get(key);
      if (!map || !map.size) {
        if (fs.existsSync(shardFile(key))) fs.unlinkSync(shardFile(key));
      } else {
        writeJson(shardFile(key), { sessions: Array.from(map.values()) });
      }
      dirtyShards.delete(key);
    });
  } catch (err) {
    console.error('[viewing] Saving viewing records failed - will retry:', err.message);
  }
}

function allSessions() {
  ensureLoaded();
  const out = [];
  shards.forEach((map) => map.forEach((s) => out.push(s)));
  return out;
}

// "iPhone, Safari": the kind of device and browser, nothing more.
function deviceLabel(ua) {
  ua = String(ua || '');
  let device = 'Unknown device';
  if (/iPad/.test(ua)) device = 'iPad';
  else if (/iPhone|iPod/.test(ua)) device = 'iPhone';
  else if (/Android/.test(ua)) device = /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  else if (/SmartTV|SMART-TV|Tizen|Web0S|webOS|HbbTV/i.test(ua)) device = 'Smart TV';
  else if (/CrOS/.test(ua)) device = 'Chromebook';
  else if (/Windows/.test(ua)) device = 'Windows';
  else if (/Macintosh|Mac OS X/.test(ua)) device = 'Mac';
  else if (/Linux/.test(ua)) device = 'Linux';
  let browser = 'other browser';
  if (/Edg(e|A|iOS)?\//.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser/.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox|FxiOS/.test(ua)) browser = 'Firefox';
  else if (/CriOS|Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';
  return `${device}, ${browser}`;
}

// ---- Sessions ----

// A player opened with a valid token: a new session. The member's other open
// sessions on this channel (video or audio) have just been stopped by the
// newest-device rule, so they end with "other_device".
function open({ channel, viewer, sid, media, userAgent }) {
  ensureLoaded();
  const nowIso = new Date().toISOString();
  allSessions().forEach((s) => {
    // Still open only: one that lost contact earlier keeps that, and if it
    // wakes up it's refused and marked other_device then.
    if (s.owner === channel.owner && s.channelId === channel.id && s.viewerId === viewer.viewerId && !s.endReason) {
      s.endReason = 'other_device';
      s.endedAt = nowIso;
      markDirty(s);
    }
  });
  const sidHash = hashSid(sid);
  const session = {
    id: `s_${sidHash.slice(0, 16)}`,
    sidHash,
    owner: channel.owner,
    channelId: channel.id,
    viewerId: viewer.viewerId,
    matchKey: viewer.matchKey,
    matchId: viewer.matchId || null,
    matchTitle: viewer.matchTitle,
    media: media === 'audio' ? 'audio' : 'video',
    device: deviceLabel(userAgent),
    openedAt: nowIso,
    firstPlayedAt: null,
    lastPlayedAt: null,
    playedSeconds: 0,
    startupSeconds: null,
    stallCount: 0,
    stallSeconds: 0,
    errors: [],
    endReason: null,
    endedAt: null,
    checkIns: 0,
    lastCheckInAt: null,
    serverSeenSeconds: 0,
    serverFirstSeenAt: null,
    serverLastSeenAt: null,
  };
  const key = shardKey(nowIso);
  if (!shards.has(key)) shards.set(key, new Map());
  shards.get(key).set(session.id, session);
  bySid.set(sidHash, session);
  noteLatest(session);
  markDirty(session);
  return session;
}

// The newest-device rule refused this session (for example after a restart,
// when the other device checked in first).
function supersede(sid) {
  ensureLoaded();
  const s = bySid.get(hashSid(sid));
  if (!s || FINAL_END_REASONS.has(s.endReason)) return;
  endIfTakenOver(s);
  if (s.endReason === 'other_device') return;
  s.endReason = 'other_device';
  s.endedAt = new Date().toISOString();
  markDirty(s);
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

// A running total from the player: never lower than before, and never more
// than the real time since the last check-in allows.
function nextTotal(before, reported, allowedGrowth) {
  const v = num(reported);
  if (v == null) return before;
  return Math.max(before, Math.min(v, before + allowedGrowth));
}

// "ago" values are milliseconds before the check-in was sent, so a phone
// with its clock wrong still gives the right times.
function atFromAgo(ago, nowMs, minMs, maxMs) {
  const a = num(ago);
  if (a == null) return null;
  return new Date(Math.min(maxMs, Math.max(minMs, nowMs - a))).toISOString();
}

// A check-in from the player. The body holds totals so far, so a lost or
// repeated one does no harm. Returns false for an unknown session.
function checkIn(sid, body) {
  ensureLoaded();
  if (typeof sid !== 'string' || !sid || sid.length > 200) return false;
  const s = bySid.get(hashSid(sid));
  if (!s) return false;
  const nowMs = Date.now();
  const openedMs = Date.parse(s.openedAt);
  if (nowMs - openedMs > CHECK_IN_WINDOW_MS) return false;
  body = body && typeof body === 'object' ? body : {};
  endIfTakenOver(s);

  // After another device took over, time can't grow past that moment.
  const capMs = FINAL_END_REASONS.has(s.endReason) ? Date.parse(s.endedAt) : nowMs;
  const fromMs = s.lastCheckInAt ? Date.parse(s.lastCheckInAt) : openedMs;
  const growth = Math.max(0, (Math.min(nowMs, capMs) - fromMs) / 1000) + 2;
  const lifetime = Math.max(0, (Math.min(nowMs, capMs) - openedMs) / 1000) + 2;

  const playedBefore = s.playedSeconds;
  s.playedSeconds = Math.min(nextTotal(s.playedSeconds, body.played, growth), Math.max(s.playedSeconds, lifetime));
  s.stallSeconds = Math.min(nextTotal(s.stallSeconds, body.stall_seconds, growth), Math.max(s.stallSeconds, lifetime));
  const stalls = num(body.stall_count);
  if (stalls != null) s.stallCount = Math.max(s.stallCount, Math.min(Math.floor(stalls), s.stallCount + Math.ceil(growth) + 1));
  const startup = num(body.startup_seconds);
  if (s.startupSeconds == null && startup != null && startup <= 600) s.startupSeconds = Math.round(startup * 10) / 10;

  const grew = s.playedSeconds > playedBefore;
  const latestMs = Math.min(nowMs, capMs);
  if (s.playedSeconds > 0 && !s.firstPlayedAt) {
    s.firstPlayedAt = atFromAgo(body.first_played_ago_ms, nowMs, openedMs, latestMs) || new Date(latestMs).toISOString();
  }
  if (grew) {
    const last = atFromAgo(body.last_played_ago_ms, nowMs, Date.parse(s.firstPlayedAt), latestMs) || new Date(latestMs).toISOString();
    if (!s.lastPlayedAt || last > s.lastPlayedAt) s.lastPlayedAt = last;
  }

  if (Array.isArray(body.errors)) {
    for (let i = s.errors.length; i < Math.min(body.errors.length, MAX_ERRORS); i++) {
      const e = body.errors[i] || {};
      const code = typeof e.code === 'string' && /^[a-z_]{1,30}$/.test(e.code) ? e.code : 'other';
      s.errors.push({ at: atFromAgo(e.ago_ms, nowMs, openedMs, nowMs) || new Date(nowMs).toISOString(), code });
    }
  }

  // Contact again after a quiet spell: still open. Playback carrying on
  // after it seemed to end: still open.
  if (s.endReason === 'lost_contact' || (grew && s.endReason && !FINAL_END_REASONS.has(s.endReason))) {
    s.endReason = null;
    s.endedAt = null;
  }
  if (!s.endReason && PLAYER_END_REASONS.has(body.end)) {
    s.endReason = body.end;
    s.endedAt = new Date(nowMs).toISOString();
  }

  s.checkIns += 1;
  s.lastCheckInAt = new Date(nowMs).toISOString();
  markDirty(s);
  return true;
}

// The cross-check: the server saw this session fetch the stream's playlist,
// which the player does every few seconds while it's loading or playing.
// Gaps of more than 30 seconds aren't counted.
function serverSeen(sid) {
  if (!sid) return;
  ensureLoaded();
  const s = bySid.get(hashSid(sid));
  if (!s) return;
  const nowMs = Date.now();
  if (s.serverLastSeenAt) {
    const gap = nowMs - Date.parse(s.serverLastSeenAt);
    if (gap > 0 && gap <= 30 * 1000) s.serverSeenSeconds = Math.round((s.serverSeenSeconds + gap / 1000) * 10) / 10;
  } else {
    s.serverFirstSeenAt = new Date(nowMs).toISOString();
  }
  s.serverLastSeenAt = new Date(nowMs).toISOString();
  markDirty(s);
}

// ---- Broadcasts ----

function broadcastStarted(channel) {
  ensureLoaded();
  const nowIso = new Date().toISOString();
  meta.broadcasts.forEach((b) => {
    // The app was down when the last one finished.
    if (b.channelId === channel.id && !b.endedAt) b.endedAt = nowIso;
  });
  meta.broadcasts.push({ channelId: channel.id, owner: channel.owner, startedAt: nowIso, endedAt: null });
  metaDirty = true;
}

function broadcastEnded(channelId) {
  ensureLoaded();
  const nowIso = new Date().toISOString();
  meta.broadcasts.forEach((b) => {
    if (b.channelId === channelId && !b.endedAt) {
      b.endedAt = nowIso;
      metaDirty = true;
    }
  });
}

// ---- Ending sessions nobody told us about ----

// Brings the broadcast list in line with the channels, for a stream that was
// already live when the app started (an update mid-match), or a stop that
// arrived while it was down.
function syncBroadcasts(db) {
  const nowIso = new Date().toISOString();
  Object.values(db.channels || {}).forEach((channel) => {
    const open = meta.broadcasts.filter((b) => b.channelId === channel.id && !b.endedAt);
    if (channel.isLive && !open.length) {
      meta.broadcasts.push({ channelId: channel.id, owner: channel.owner, startedAt: channel.lastLiveAt || nowIso, endedAt: null });
      metaDirty = true;
    } else if (!channel.isLive && !channel.publishing && open.length) {
      open.forEach((b) => { b.endedAt = nowIso; });
      metaDirty = true;
    }
  });
}

function sweep() {
  ensureLoaded();
  const nowMs = Date.now();
  const db = readDb();
  syncBroadcasts(db);
  allSessions().forEach((s) => {
    if (s.endReason) return;
    const lastContactMs = Date.parse(s.lastCheckInAt || s.openedAt);
    if (nowMs - lastContactMs > LOST_CONTACT_MS) {
      s.endReason = 'lost_contact';
      s.endedAt = new Date(lastContactMs).toISOString();
      markDirty(s);
      return;
    }
    // Still open, but the broadcast it was open for finished a while ago.
    const channel = db.channels[s.channelId];
    if (channel && channel.isLive) return;
    const openedMs = Date.parse(s.openedAt);
    const finished = meta.broadcasts
      .filter((b) => b.channelId === s.channelId && b.endedAt && Date.parse(b.endedAt) > openedMs)
      .sort((a, b) => (a.endedAt < b.endedAt ? 1 : -1))[0];
    if (finished && nowMs - Date.parse(finished.endedAt) > STREAM_ENDED_MS) {
      s.endReason = 'stream_ended';
      s.endedAt = finished.endedAt;
      markDirty(s);
    }
  });
}

function keepMonths(db, account) {
  const v = ((db.tokenSettings || {})[account] || {}).viewingKeepMonths;
  return KEEP_MONTHS_CHOICES.includes(v) ? v : DEFAULT_KEEP_MONTHS;
}

function cutoffFor(months, nowMs = Date.now()) {
  const d = new Date(nowMs);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString();
}

// Deletes records older than each account's setting.
function prune() {
  ensureLoaded();
  const db = readDb();
  const cutoffs = new Map();
  const cutoff = (account) => {
    if (!cutoffs.has(account)) cutoffs.set(account, cutoffFor(keepMonths(db, account)));
    return cutoffs.get(account);
  };
  shards.forEach((map, key) => {
    map.forEach((s, id) => {
      if (s.openedAt < cutoff(s.owner)) {
        map.delete(id);
        bySid.delete(s.sidHash);
        if (latest.get(viewerKey(s)) === s) latest.delete(viewerKey(s));
        dirtyShards.add(key);
      }
    });
    if (!map.size) shards.delete(key);
  });
  const before = meta.broadcasts.length;
  meta.broadcasts = meta.broadcasts.filter((b) => (b.endedAt || '9999') >= cutoff(b.owner));
  if (meta.broadcasts.length !== before) metaDirty = true;
  flush();
}

// Everything held for one viewer ID (the dashboard's delete button).
function deleteViewer(account, viewerId) {
  ensureLoaded();
  let n = 0;
  shards.forEach((map, key) => {
    map.forEach((s, id) => {
      if (s.owner === account && s.viewerId === viewerId) {
        map.delete(id);
        bySid.delete(s.sidHash);
        if (latest.get(viewerKey(s)) === s) latest.delete(viewerKey(s));
        dirtyShards.add(key);
        n++;
      }
    });
  });
  flush();
  return n;
}

// ---- The reply the club site (and the dashboard) reads ----

const round = (v) => (v == null ? null : Math.round(v));

function sessionOut(s) {
  const reported = s.checkIns > 0;
  return {
    id: s.id,
    media: s.media,
    opened_at: s.openedAt,
    first_played_at: s.firstPlayedAt,
    last_played_at: s.lastPlayedAt,
    played_seconds: reported ? round(s.playedSeconds) : null,
    startup_seconds: s.startupSeconds,
    stall_count: reported ? s.stallCount : null,
    stall_seconds: reported ? round(s.stallSeconds) : null,
    errors: reported ? s.errors.map((e) => ({ at: e.at, code: e.code })) : null,
    end_reason: s.endReason,
    device: s.device,
    server_seen_seconds: s.serverLastSeenAt ? round(s.serverSeenSeconds) : null,
    server_last_seen_at: s.serverLastSeenAt,
  };
}

// The broadcast for a match: every broadcast of the channel while any
// member had this match open. More than one: the first start, the last
// finish, and the time between them as gaps.
function broadcastFor(channelId, matchKey) {
  const ofMatch = allSessions().filter((s) => s.channelId === channelId && s.matchKey === matchKey);
  if (!ofMatch.length) return null;
  const from = ofMatch.reduce((m, s) => (s.openedAt < m ? s.openedAt : m), ofMatch[0].openedAt);
  const nowIso = new Date().toISOString();
  const to = ofMatch.reduce((m, s) => {
    const end = s.endReason ? (s.endedAt || s.lastCheckInAt || s.openedAt) : nowIso;
    return end > m ? end : m;
  }, from);
  const list = meta.broadcasts
    .filter((b) => b.channelId === channelId && b.startedAt <= to && (!b.endedAt || b.endedAt >= from))
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  if (!list.length) return null;
  const gaps = [];
  for (let i = 1; i < list.length; i++) {
    const prevEnd = list[i - 1].endedAt;
    if (prevEnd && prevEnd < list[i].startedAt) gaps.push({ from: prevEnd, to: list[i].startedAt });
  }
  return { started_at: list[0].startedAt, ended_at: list[list.length - 1].endedAt, gaps };
}

// The channel's current broadcast, or its latest one when offline, whether
// or not any member has opened it (streamWatch.js's status). Pieces less
// than STREAM_ENDED_MS apart are one broadcast, with gaps between them; it
// has ended once it has been offline that long.
function currentBroadcast(channelId, nowMs = Date.now()) {
  ensureLoaded();
  const list = meta.broadcasts
    .filter((b) => b.channelId === channelId)
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  if (!list.length) return null;
  let first = list.length - 1;
  while (first > 0) {
    const prev = list[first - 1];
    if (!prev.endedAt || Date.parse(list[first].startedAt) - Date.parse(prev.endedAt) > STREAM_ENDED_MS) break;
    first -= 1;
  }
  const pieces = list.slice(first);
  const gaps = [];
  for (let i = 1; i < pieces.length; i++) gaps.push({ from: pieces[i - 1].endedAt, to: pieces[i].startedAt });
  const last = pieces[pieces.length - 1];
  const ended = last.endedAt && nowMs - Date.parse(last.endedAt) >= STREAM_ENDED_MS ? last.endedAt : null;
  return { started_at: pieces[0].startedAt, ended_at: ended, gaps, last_piece_ended_at: last.endedAt || null };
}

function report({ account, channelId, viewerId, matchId = null }) {
  ensureLoaded();
  const db = readDb();
  const recordedFrom = [meta.recordedFrom, cutoffFor(keepMonths(db, account))].sort().pop();
  const mine = allSessions().filter((s) => s.owner === account && s.channelId === channelId && s.viewerId === viewerId
    && (matchId == null || s.matchId === matchId));
  const groups = new Map();
  mine.forEach((s) => {
    if (!groups.has(s.matchKey)) groups.set(s.matchKey, []);
    groups.get(s.matchKey).push(s);
  });
  const matches = Array.from(groups.entries()).map(([matchKey, list]) => {
    list.sort((a, b) => (a.openedAt < b.openedAt ? -1 : 1));
    const latest = list[list.length - 1];
    return {
      match_id: latest.matchId || null,
      match: latest.matchTitle || null,
      broadcast: broadcastFor(channelId, matchKey),
      sessions: list.map(sessionOut),
      _first: list[0].openedAt,
    };
  }).sort((a, b) => (a._first < b._first ? 1 : -1));
  matches.forEach((m) => delete m._first);
  return { viewer: viewerId, recorded_from: recordedFrom, matches };
}

// ---- Match summaries ----
//
// Every member's sessions for one match, added up: who watched, who never
// got it playing, who froze, the errors, how sessions ended, and the members
// worst affected. Shows whether a problem was the broadcast or one member.
const WORST_LIMIT = 10;

function median(nums) {
  if (!nums.length) return null;
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function summarise(channelId, matchKey, list) {
  list.sort((a, b) => (a.openedAt < b.openedAt ? -1 : 1));
  const latest = list[list.length - 1];
  const perViewer = new Map();
  const errors = {};
  const endReasons = {};
  list.forEach((s) => {
    const v = perViewer.get(s.viewerId) || { viewer: s.viewerId, sessions: 0, played_seconds: 0, stall_count: 0, stall_seconds: 0, errors: 0, played: false };
    v.sessions += 1;
    v.played_seconds += s.playedSeconds || 0;
    v.stall_count += s.stallCount || 0;
    v.stall_seconds += s.stallSeconds || 0;
    v.errors += (s.errors || []).length;
    if (s.firstPlayedAt) v.played = true;
    perViewer.set(s.viewerId, v);
    (s.errors || []).forEach((e) => { errors[e.code] = (errors[e.code] || 0) + 1; });
    const end = s.endReason || 'open';
    endReasons[end] = (endReasons[end] || 0) + 1;
  });
  const viewers = Array.from(perViewer.values());
  viewers.forEach((v) => {
    v.played_seconds = Math.round(v.played_seconds);
    v.stall_seconds = Math.round(v.stall_seconds);
  });
  const played = viewers.filter((v) => v.played);
  const froze = viewers.filter((v) => v.stall_count > 0);
  const worst = viewers
    .filter((v) => v.stall_count > 0 || v.errors > 0 || !v.played)
    .sort((a, b) => (b.stall_seconds - a.stall_seconds) || (b.errors - a.errors) || (a.played_seconds - b.played_seconds))
    .slice(0, WORST_LIMIT)
    .map(({ played: p, ...v }) => v);
  return {
    match_id: latest.matchId || null,
    match: latest.matchTitle || null,
    first_opened_at: list[0].openedAt,
    broadcast: broadcastFor(channelId, matchKey),
    viewers: viewers.length,
    sessions: list.length,
    never_played: viewers.length - played.length,
    played_seconds_median: median(played.map((v) => v.played_seconds)),
    viewers_with_freezes: froze.length,
    stall_count: froze.reduce((n, v) => n + v.stall_count, 0),
    stall_seconds: froze.reduce((n, v) => n + v.stall_seconds, 0),
    errors,
    end_reasons: endReasons,
    worst_affected: worst,
  };
}

// The channel's matches, newest first: all of them up to `limit`, or the one
// with this match_id.
function matchSummaries({ account, channelId, matchId = null, limit = 10 }) {
  ensureLoaded();
  const db = readDb();
  const recordedFrom = [meta.recordedFrom, cutoffFor(keepMonths(db, account))].sort().pop();
  const groups = new Map();
  allSessions().forEach((s) => {
    if (s.owner !== account || s.channelId !== channelId) return;
    if (matchId != null && s.matchId !== matchId) return;
    if (!groups.has(s.matchKey)) groups.set(s.matchKey, []);
    groups.get(s.matchKey).push(s);
  });
  const matches = Array.from(groups.entries())
    .map(([matchKey, list]) => summarise(channelId, matchKey, list))
    .sort((a, b) => (a.first_opened_at < b.first_opened_at ? 1 : -1))
    .slice(0, limit);
  return { recorded_from: recordedFrom, matches };
}

if (process.env.NODE_ENV !== 'test') {
  setInterval(flush, FLUSH_INTERVAL_MS).unref();
  setInterval(() => {
    try {
      sweep();
    } catch (err) {
      console.error('[viewing] Sweep failed:', err.message);
    }
  }, SWEEP_INTERVAL_MS).unref();
  setInterval(() => {
    try {
      prune();
    } catch (err) {
      console.error('[viewing] Clearing old records failed:', err.message);
    }
  }, 6 * 60 * 60 * 1000).unref();
  setTimeout(() => {
    try {
      prune();
    } catch (err) {
      console.error('[viewing] Clearing old records failed:', err.message);
    }
  }, 60 * 1000).unref();
}

module.exports = {
  matchSummaries,
  open,
  supersede,
  checkIn,
  serverSeen,
  broadcastStarted,
  broadcastEnded,
  currentBroadcast,
  STREAM_ENDED_MS,
  sweep,
  prune,
  flush,
  deleteViewer,
  report,
  deviceLabel,
  KEEP_MONTHS_CHOICES,
  DEFAULT_KEEP_MONTHS,
};
