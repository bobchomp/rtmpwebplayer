// Signed Tokens: what the incoming stream is doing, for the club site.
//
// Follows each Signed Tokens channel's incoming stream and keeps:
//   state    offline, live or dropped, and since when
//   problems the stream checks failing now (see RULES)
// and sends the club site an event (clubEvents.js) when they change:
//   stream.started          the channel goes live for a new broadcast
//   stream.dropped          no data has arrived for DROP_MS
//   stream.recovered        data has been back for RECOVER_MS after a drop
//   stream.ended            offline for viewing.STREAM_ENDED_MS (5 minutes)
//   stream.problem_started  a check has failed for its rule's time
//   stream.problem_cleared  it has passed again for CLEAR_MS
//
// When data last arrived comes from the RTMP server's stats page, read
// every TICK_MS: the stream's byte count grows while data arrives. A drop
// is counted from then, so a connection that stops sending without closing
// (the RTMP server only closes it after 10 seconds without data) is
// reported as soon as the RTMP server says so, not 10 seconds later.
//
// The picture and sound checks are streamCheck.js's, while a channel is
// live. Their state is kept in data/stream-watch.json, so a restart of the
// app doesn't send stream.started again for a broadcast already running,
// or a problem that's already been reported.

const fs = require('fs');
const path = require('path');
const { readDb, DATA_DIR } = require('./db');
const streamHealth = require('./streamHealth');
const streamCheck = require('./streamCheck');
const viewing = require('./viewing');
const clubEvents = require('./clubEvents');
const { audioOn } = require('./embedSecurity');

const STATE_FILE = path.join(DATA_DIR, 'stream-watch.json');
const TICK_MS = 2000;
const DROP_MS = 10 * 1000;
const RECOVER_MS = 5 * 1000;
// A connection must last this long before it counts as a broadcast.
const START_MS = 10 * 1000;
const CLEAR_MS = 10 * 1000;
const KEEP_OBSERVATIONS_MS = 60 * 1000;
// The checks need a keyframe at least this often to say anything.
const PICTURE_STALE_MS = 15 * 1000;
// The sound arrives a whole HLS fragment at a time, which is as long as the
// encoder's keyframe interval (about 8 seconds with OBS's automatic
// setting), so gaps between readings of up to that are normal.
const SOUND_STALE_MS = 20 * 1000;
const QUIET_DB = -60;
const BLACK_SHARE = 0.98;
// Average change between keyframes, out of 255, below which nothing moved.
const STILL_CHANGE = 0.5;
// Over WEAK_WINDOW_MS, less than this share of real time arriving.
const WEAK_WINDOW_MS = 30 * 1000;
const WEAK_REAL_TIME_SHARE = 0.8;

// How long each check must fail before it's a problem.
const RULES = {
  no_sound: 20 * 1000,
  black_picture: 15 * 1000,
  frozen_picture: 30 * 1000,
  weak_connection: 30 * 1000,
};
const CODES = Object.keys(RULES);

const HLS_BASE = process.env.HLS_INTERNAL_URL || 'http://rtmp:8080';

// channelId -> watch. Saved: state, since, lastDataAt, connectedAt,
// pendingStart, problems. The rest is only kept in memory.
const watches = new Map();
let loaded = false;
let dirty = false;
let lastSave = 0;

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    Object.entries(saved).forEach(([id, w]) => watches.set(id, Object.assign(blank(), w)));
  } catch (err) {
    // None yet.
  }
}

function blank() {
  return {
    state: 'offline', since: null, lastDataAt: null, connectedAt: null, pendingStart: false, problems: {},
    lastBytes: null, backAt: null, info: null, checkedAt: null,
    checker: null, checkerStartedAt: null, restartAt: 0,
    pictures: [], sounds: [], rules: {}, bitrates: [], ticks: 0,
  };
}

function save(force) {
  if (!dirty && !force) return;
  const now = Date.now();
  if (!force && now - lastSave < 10 * 1000) return;
  const out = {};
  watches.forEach((w, id) => {
    out[id] = { state: w.state, since: w.since, lastDataAt: w.lastDataAt, connectedAt: w.connectedAt, pendingStart: w.pendingStart, problems: w.problems };
  });
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(out));
    fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
    dirty = false;
    lastSave = now;
  } catch (err) {
    console.error('[streamWatch] Saving failed:', err.message);
  }
}

function watch(channelId) {
  load();
  if (!watches.has(channelId)) watches.set(channelId, blank());
  return watches.get(channelId);
}

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const isTokens = (channel) => channel && channel.websiteMode === 'tokens';

// ---- What the RTMP hooks tell us ----

// The encoder connected (on_publish).
function connected(channel) {
  const w = watch(channel.id);
  w.connectedAt = Date.now();
  w.lastDataAt = Date.now();
  dirty = true;
}

// The encoder went (on_publish_done). If data was still arriving, it
// stopped now; otherwise it stopped when it was last seen.
function disconnected(channel) {
  const w = watch(channel.id);
  const now = Date.now();
  if (w.lastDataAt && now - w.lastDataAt < TICK_MS * 1.5) w.lastDataAt = now;
  w.connectedAt = null;
  w.pendingStart = false;
  dirty = true;
  setImmediate(() => tick().catch(() => {}));
}

// The channel went live (rtmpHooks.js, LIVE_DELAY_MS after connecting).
// A new broadcast unless it's back after a drop.
function wentLive(channel) {
  const w = watch(channel.id);
  if (w.state === 'offline') {
    w.pendingStart = true;
    dirty = true;
    setImmediate(() => tick().catch(() => {}));
  }
}

// ---- Events ----

function send(channel, type, atMs, problem = null) {
  if (!isTokens(channel)) return;
  try {
    clubEvents.queue(channel, { type, at: iso(atMs), problem, status: status(channel) });
  } catch (err) {
    console.error(`[streamWatch] Queuing ${type} failed:`, err.message);
  }
}

function setState(w, state, sinceMs) {
  w.state = state;
  w.since = iso(sinceMs);
  dirty = true;
}

// Every problem goes, with no events (a drop or the end clears them).
function resetChecks(w) {
  stopChecker(w);
  w.problems = {};
  w.rules = {};
  w.pictures = [];
  w.sounds = [];
}

// ---- The checks ----

function observe(w, code, bad, atMs) {
  const r = w.rules[code] || (w.rules[code] = { badSince: null, goodSince: null });
  if (bad) {
    r.goodSince = null;
    if (r.badSince == null) r.badSince = atMs;
  } else {
    r.badSince = null;
    if (r.goodSince == null) r.goodSince = atMs;
  }
}

function startChecker(w, channel) {
  if (w.checker || Date.now() < w.restartAt) return;
  w.checkerStartedAt = Date.now();
  w.checker = streamCheck.start(`${HLS_BASE}/hls/${channel.streamKey}/index.m3u8`, {
    onPicture: (p) => {
      w.pictures.push(p);
      observe(w, 'black_picture', p.dark >= BLACK_SHARE, p.at);
      if (p.change != null) observe(w, 'frozen_picture', p.change < STILL_CHANGE, p.at);
    },
    onSound: (s) => {
      w.sounds.push(s);
      observe(w, 'no_sound', streamCheck.dbfs(s.rms) < QUIET_DB, s.at);
    },
    onExit: () => {
      w.checker = null;
      // Ended by itself while still live: try again shortly.
      w.restartAt = Date.now() + 5000;
    },
  });
}

function stopChecker(w) {
  if (w.checker) {
    const c = w.checker;
    w.checker = null;
    c.stop();
  }
  w.checkerStartedAt = null;
}

function median(list) {
  if (!list.length) return null;
  const s = list.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Which checks can't run right now.
function notChecked(w, nowMs) {
  const out = [];
  const info = w.info;
  const lastPicture = w.pictures[w.pictures.length - 1];
  const pictureOk = info && info.width && lastPicture && nowMs - lastPicture.at < PICTURE_STALE_MS;
  if (!pictureOk) out.push('black_picture', 'frozen_picture');
  const hasAudio = info && info.audioCodec;
  const lastSound = w.sounds[w.sounds.length - 1];
  // No sound track at all is itself no_sound, so that's checked.
  if (hasAudio && !(lastSound && nowMs - lastSound.at < SOUND_STALE_MS)) out.push('no_sound');
  return out;
}

function runChecks(w, channel, nowMs) {
  const info = w.info;
  w.pictures = w.pictures.filter((p) => nowMs - p.at < KEEP_OBSERVATIONS_MS);
  w.sounds = w.sounds.filter((s) => nowMs - s.at < KEEP_OBSERVATIONS_MS);

  // No sound track: no_sound straight away (the rule's time still applies).
  if (info && !info.audioCodec) observe(w, 'no_sound', true, nowMs);

  // Weak connection: the bitrate under half its usual level for this
  // broadcast, or less than real time arriving.
  if (info && info.bitrateKbps != null) {
    w.ticks += 1;
    // The usual level: from moving pictures only, likewise.
    const stillNow = ['frozen_picture', 'black_picture'].some((c) => w.rules[c] && w.rules[c].badSince != null);
    if (!stillNow && w.ticks % 5 === 0 && w.bitrates.length < 2000) w.bitrates.push(info.bitrateKbps);
  }
  // A still or black picture needs far fewer bits, so a low bitrate then
  // says nothing about the connection (unless the encoder pads it, as
  // OBS's CBR does): only the arrival rate below counts.
  const still = ['frozen_picture', 'black_picture'].some((c) => w.rules[c] && w.rules[c].badSince != null);
  const usual = w.bitrates.length >= 6 ? median(w.bitrates) : null;
  const lowBitrate = !still && usual != null && info && info.bitrateKbps != null && info.bitrateKbps < usual / 2;
  let slow = false;
  if (w.checkerStartedAt && nowMs - w.checkerStartedAt > WEAK_WINDOW_MS + 10 * 1000 && info && info.audioCodec) {
    const arrived = w.sounds.filter((s) => nowMs - s.at < WEAK_WINDOW_MS).reduce((sum, s) => sum + s.seconds, 0);
    slow = arrived < (WEAK_WINDOW_MS / 1000) * WEAK_REAL_TIME_SHARE;
  }
  observe(w, 'weak_connection', lowBitrate || slow, nowMs);

  const skipped = new Set(notChecked(w, nowMs));
  CODES.forEach((code) => {
    const r = w.rules[code];
    if (!r) return;
    if (skipped.has(code)) {
      // Can't tell now: a problem already reported stays until it passes.
      r.badSince = null;
      return;
    }
    if (!w.problems[code] && r.badSince != null && nowMs - r.badSince >= RULES[code]) {
      w.problems[code] = iso(r.badSince);
      dirty = true;
      send(channel, 'stream.problem_started', r.badSince, code);
    } else if (w.problems[code] && r.goodSince != null && nowMs - r.goodSince >= CLEAR_MS) {
      delete w.problems[code];
      dirty = true;
      send(channel, 'stream.problem_cleared', r.goodSince, code);
    }
  });
}

// ---- Every TICK_MS ----

let ticking = false;

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    load();
    const db = readDb();
    const channels = Object.values(db.channels || {}).filter(isTokens);
    const active = channels.filter((c) => c.publishing || c.isLive || (watches.get(c.id) && watches.get(c.id).state !== 'offline'));
    // Stop checking channels that have gone (deleted, or not Signed Tokens).
    watches.forEach((w, id) => {
      if (!channels.some((c) => c.id === id)) stopChecker(w);
    });
    if (!active.length) return;

    let streams = new Map();
    try {
      streams = await streamHealth.allStreams();
    } catch (err) {
      // The RTMP server is unreachable: no data arrives.
    }
    const nowMs = Date.now();
    active.forEach((channel) => step(channel, streams.get(channel.streamKey) || null, nowMs));
  } finally {
    ticking = false;
    save(false);
  }
}

function step(channel, info, nowMs) {
  const w = watch(channel.id);
  w.info = info;
  w.checkedAt = nowMs;
  if (info) {
    if (w.lastBytes == null || info.bytesIn !== w.lastBytes) w.lastDataAt = nowMs;
    w.lastBytes = info.bytesIn;
  } else {
    w.lastBytes = null;
  }
  const fresh = Boolean(info) && w.lastDataAt != null && nowMs - w.lastDataAt < TICK_MS * 2;

  if (w.state === 'offline') {
    if (channel.isLive && !w.pendingStart && !w.connectedAt) {
      // Already live when the app started (or switched to Signed Tokens
      // mid-stream): carries on, with no stream.started.
      setState(w, 'live', Date.parse(channel.lastLiveAt) || nowMs);
      w.connectedAt = nowMs;
    } else if (w.pendingStart) {
      if (!fresh && !channel.publishing) {
        w.pendingStart = false;
        dirty = true;
      } else if (fresh && w.connectedAt && nowMs - w.connectedAt >= START_MS) {
        w.pendingStart = false;
        w.bitrates = [];
        w.ticks = 0;
        resetChecks(w);
        const startedMs = Date.parse(channel.lastLiveAt) || nowMs;
        setState(w, 'live', startedMs);
        send(channel, 'stream.started', startedMs);
      }
    }
  } else if (w.state === 'live') {
    if (w.lastDataAt == null || nowMs - w.lastDataAt >= DROP_MS) {
      resetChecks(w);
      setState(w, 'dropped', w.lastDataAt || nowMs);
      w.backAt = null;
      send(channel, 'stream.dropped', w.lastDataAt || nowMs);
    }
  } else if (w.state === 'dropped') {
    if (fresh) {
      if (w.backAt == null) w.backAt = nowMs;
      if (nowMs - w.backAt >= RECOVER_MS) {
        setState(w, 'live', w.backAt);
        send(channel, 'stream.recovered', w.backAt);
        w.backAt = null;
      }
    } else {
      w.backAt = null;
      const droppedMs = Date.parse(w.since);
      if (nowMs - droppedMs >= viewing.STREAM_ENDED_MS) {
        const b = viewing.currentBroadcast(channel.id, nowMs);
        const endedMs = (b && Date.parse(b.last_piece_ended_at)) || droppedMs;
        setState(w, 'offline', endedMs);
        w.connectedAt = null;
        send(channel, 'stream.ended', endedMs);
      }
    }
  }

  if (w.state === 'live' && info) {
    startChecker(w, channel);
    runChecks(w, channel, nowMs);
  } else {
    stopChecker(w);
  }
}

// ---- The status reply (GET /api/viewing/:channelId/status) ----

function round1(n) {
  return n == null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10;
}

function status(channel) {
  const w = watch(channel.id);
  const nowMs = Date.now();
  const b = viewing.currentBroadcast(channel.id, nowMs);
  const live = w.state === 'live' && w.info;
  const info = live ? w.info : null;
  let levelDb = null;
  if (info && info.audioCodec) {
    const recent = w.sounds.filter((s) => nowMs - s.at < 4000);
    if (recent.length) {
      const meanSquare = recent.reduce((sum, s) => sum + s.rms * s.rms * s.seconds, 0) / recent.reduce((sum, s) => sum + s.seconds, 0);
      levelDb = Math.max(-100, round1(streamCheck.dbfs(Math.sqrt(meanSquare))) ?? -100);
    }
  }
  let since = w.since;
  if (w.state === 'offline' && b && b.ended_at) since = b.ended_at;
  return {
    checked_at: iso(w.checkedAt && nowMs - w.checkedAt < TICK_MS * 3 ? w.checkedAt : nowMs),
    state: w.state,
    since: since || null,
    broadcast: b ? { started_at: b.started_at, ended_at: b.ended_at, gaps: b.gaps } : null,
    video: info && info.width ? { width: info.width, height: info.height, fps: info.fps, bitrate_kbps: info.videoKbps } : null,
    audio: info ? { present: Boolean(info.audioCodec), level_db: levelDb, bitrate_kbps: info.audioCodec ? info.audioKbps : null } : null,
    problems: Object.entries(w.problems).map(([code, s]) => ({ code, since: s })).sort((a, b2) => (a.since < b2.since ? -1 : 1)),
    not_checked: live ? notChecked(w, nowMs) : [],
    audio_player_on: audioOn(channel),
  };
}

// ---- Running ----

let timer = null;
function startWatching() {
  if (timer) return;
  timer = setInterval(() => tick().catch((err) => console.error('[streamWatch]', err.message)), TICK_MS);
  timer.unref();
}

function stopAll() {
  watches.forEach((w) => stopChecker(w));
  save(true);
}

module.exports = { connected, disconnected, wentLive, status, tick, startWatching, stopAll, RULES, DROP_MS, RECOVER_MS, CLEAR_MS };
