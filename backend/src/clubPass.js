// Passes and tickets for channels in API mode (see clubApi.js).
//
// A PASS is what the club site's server gets from POST /api/v1/passes: one
// viewer, one match. It's signed, not stored, so the app can check it
// without a database lookup. It's valid from 2 hours before kick-off until
// 2 hours after the stream for that match ends.
//
// Inside a valid pass, the player asks for a TICKET (POST /api/play/ticket),
// which lasts a few minutes and is renewed while the player is open. The
// video playlist only loads with a ticket, so a copied link soon stops
// working. Each chain of renewals is a SESSION; the one-device rule (stage
// 3) works on those.
//
// Video chunks don't need a ticket, so Cloudflare can cache them for every
// viewer: their addresses carry a per-broadcast code instead
// (segmentCode), which only a ticketed playlist reveals.

const crypto = require('crypto');
const { readDb } = require('./db');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const TICKET_MS = 5 * MINUTE;
// An expired ticket still loads the playlist while its session keeps
// renewing - the built-in iPhone player keeps requesting the playlist
// address it started with, so it can't pick up a new ticket.
const SESSION_IDLE_MS = 3 * MINUTE;
// The player checks in this often, so a device that vanishes (phone off,
// browser closed) stops counting as "watching" about a minute later.
const RENEW_EVERY_MS = 30 * 1000;
const DEVICE_IDLE_MS = 75 * 1000;
const PASS_EARLY_MS = 2 * HOUR;
const PASS_AFTER_STREAM_MS = 2 * HOUR;
// When the match's stream never ran (or its end wasn't seen), a pass runs
// out this long after kick-off.
const PASS_NO_STREAM_MS = 6 * HOUR;

function key(purpose) {
  return crypto.createHmac('sha256', process.env.SESSION_SECRET || 'dev-only-secret').update(`club-tv:${purpose}`).digest();
}

function sign(purpose, payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', key(purpose)).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function verify(purpose, token) {
  if (typeof token !== 'string' || token.length > 2000) return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expected = crypto.createHmac('sha256', key(purpose)).update(body).digest('base64url');
  if (expected.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(mac))) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch (err) {
    return null;
  }
}

// ---- Passes ----

function createPass(match, viewerId) {
  return sign('pass', { m: match.id, c: match.channelId, o: match.owner, u: viewerId, i: Date.now() });
}

// When a pass for this match can be used: { from, until } (ms; until may
// be Infinity while the match is streaming).
function passWindow(db, match) {
  const kickoff = new Date(match.kickoffAt).getTime();
  const channel = db.channels[match.channelId];
  const from = kickoff - PASS_EARLY_MS;
  if (channel && channel.isLive && channel.currentMatchId === match.id) return { from, until: Infinity };
  const until = match.streamEndedAt
    ? new Date(match.streamEndedAt).getTime() + PASS_AFTER_STREAM_MS
    : kickoff + PASS_NO_STREAM_MS;
  return { from, until };
}

// { ok, reason, pass, match, channel, window }. reason: 'invalid' (no pass,
// forged, another channel, match deleted), 'early', 'expired'.
function checkPass(token, channelId, now = Date.now()) {
  const pass = verify('pass', token);
  if (!pass || pass.c !== channelId) return { ok: false, reason: 'invalid' };
  const db = readDb();
  const match = (db.matches || {})[pass.m];
  const channel = db.channels[channelId];
  if (!match || !channel || match.channelId !== channelId || match.owner !== pass.o || channel.owner !== pass.o) {
    return { ok: false, reason: 'invalid' };
  }
  const window = passWindow(db, match);
  if (now < window.from) return { ok: false, reason: 'early', pass, match, channel, window };
  if (now > window.until) return { ok: false, reason: 'expired', pass, match, channel, window };
  return { ok: true, pass, match, channel, window };
}

// ---- Tickets and sessions ----

const sessions = new Map(); // sid -> { channelId, matchId, viewerId, renewedAt, stopped }

function pruneSessions(now) {
  sessions.forEach((s, sid) => { if (now - s.renewedAt > SESSION_IDLE_MS) sessions.delete(sid); });
}

// A new ticket for a checked pass, or { refused } - 'stopped' (this device
// was stopped from the club site) or 'other-device' (the viewer is already
// watching this match somewhere else). `sid` continues an existing session.
function issueTicket(check, sid) {
  const now = Date.now();
  pruneSessions(now);
  const existing = sid && sessions.get(sid);
  if (existing && existing.stopped) return { refused: 'stopped' };
  const same = existing && existing.matchId === check.match.id && existing.viewerId === check.pass.u;
  const id = same ? sid : crypto.randomUUID();

  // One device at a time: refused while another session for this viewer and
  // match has checked in recently.
  for (const [otherId, s] of sessions) {
    if (otherId !== id && !s.stopped && s.channelId === check.channel.id && s.matchId === check.match.id
      && s.viewerId === check.pass.u && now - s.renewedAt <= DEVICE_IDLE_MS) {
      return { refused: 'other-device' };
    }
  }

  sessions.set(id, { channelId: check.channel.id, matchId: check.match.id, viewerId: check.pass.u, renewedAt: now, stopped: false });
  const ticket = sign('ticket', { c: check.channel.id, m: check.match.id, u: check.pass.u, s: id, e: now + TICKET_MS });
  return { ticket, sid: id, renewInMs: RENEW_EVERY_MS };
}

// The club site's "Stop watching on other devices": ends every session for
// this viewer on these channels (one match, or all), so they can start
// watching where they are. Returns how many it stopped.
function stopViewer(channelIds, viewerId, matchId) {
  let stopped = 0;
  sessions.forEach((s) => {
    if (!s.stopped && channelIds.has(s.channelId) && s.viewerId === viewerId && (!matchId || s.matchId === matchId)) {
      s.stopped = true;
      stopped += 1;
    }
  });
  return stopped;
}

// The ticket's contents if it's good for this channel right now, else null.
// An expired ticket still counts while its session is renewing (see above).
function checkTicket(token, channelId, now = Date.now()) {
  const t = verify('ticket', token);
  if (!t || t.c !== channelId) return null;
  const session = sessions.get(t.s);
  if (session && session.stopped) return null;
  if (t.e >= now) return t;
  return session && now - session.renewedAt <= SESSION_IDLE_MS ? t : null;
}

// Whether a ticket's match is the one on air on its channel.
function ticketMatchesStream(t, channel) {
  return !!channel && channel.currentMatchId === t.m;
}

// ---- Video chunks ----

// The same for every viewer of one broadcast, so the chunks stay cacheable,
// but not guessable without a ticketed playlist.
function segmentCode(channel) {
  return crypto.createHmac('sha256', key('segments')).update(`${channel.id}:${channel.streamKey}:${channel.lastLiveAt || ''}`).digest('base64url').slice(0, 22);
}

module.exports = {
  createPass,
  passWindow,
  checkPass,
  issueTicket,
  stopViewer,
  checkTicket,
  ticketMatchesStream,
  segmentCode,
  TICKET_MS,
};
