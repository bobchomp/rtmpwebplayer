// Signed Tokens: a channel's "Your website" output can be HTML (the embed
// code, open to anyone) or Signed Tokens, where the player only plays for
// people the account's own website lets in. That website's server signs a
// short token (a JWT, HS256) with a secret shared with us, and puts it in
// the player link:
//
//   https://<this site>/embed/<channel id>?token=<token>
//
// Token fields: sub (the club's viewer ID), ch (the channel ID), exp (Unix
// seconds), and optionally iat (Unix seconds) and match (a name for the
// Stats page).
//
//   db.tokenSettings[account] = { secret, secretCreatedAt, previousSecret,
//                                 previousSecretUntil, domains: [], siteUrl, refusalMessage }
//
// Making a new secret keeps the old one working for PREVIOUS_SECRET_MS, so
// the club site can switch over without cutting anyone off.
//
// The secret is kept as is, not hashed: checking a signature needs it.

const crypto = require('crypto');
const { readDb, writeDb } = require('./db');

const MAX_TOKEN_LIFE_S = 12 * 60 * 60;
const PREVIOUS_SECRET_MS = 24 * 60 * 60 * 1000;
// Clocks on two servers never agree exactly.
const CLOCK_LEEWAY_S = 60;

const DEFAULT_REFUSAL_MESSAGE = 'Watching this stream without a valid TV pass is against the law.';

function isTokensMode(channel) {
  return !!channel && channel.websiteMode === 'tokens';
}

// ---- Settings ----

function rawSettings(db, account) {
  return (db.tokenSettings || {})[account] || {};
}

// What the dashboard sees: never the secret itself.
// The previous secret, while it still works; null otherwise.
function activePrevious(s) {
  return s.previousSecret && s.previousSecretUntil && Date.parse(s.previousSecretUntil) > Date.now() ? s.previousSecret : null;
}

function getSettings(account) {
  const s = rawSettings(readDb(), account);
  return {
    hasSecret: !!s.secret,
    secretCreatedAt: s.secretCreatedAt || null,
    previousSecretUntil: activePrevious(s) ? s.previousSecretUntil : null,
    domains: s.domains || [],
    siteUrl: s.siteUrl || '',
    refusalMessage: s.refusalMessage || DEFAULT_REFUSAL_MESSAGE,
    // Live events (clubEvents.js): the address with its query string hidden.
    eventsUrl: s.eventsUrl ? require('./clubEvents').shown(s.eventsUrl) : '',
    // How long viewing records are kept (see viewing.js).
    viewingKeepMonths: [6, 12, 24, 36].includes(s.viewingKeepMonths) ? s.viewingKeepMonths : 24,
  };
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// Returns { errors, settings }.
function saveSettings(account, input) {
  const errors = [];
  const db = readDb();
  const next = Object.assign({}, rawSettings(db, account));

  if (input.domains !== undefined) {
    const list = (Array.isArray(input.domains) ? input.domains : String(input.domains).split(/[\s,]+/))
      .map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter(Boolean);
    const bad = list.filter((d) => !HOSTNAME.test(d));
    if (bad.length) errors.push(`Not a domain: ${bad.join(', ')}`);
    next.domains = [...new Set(list)].slice(0, 20);
  }
  if (input.siteUrl !== undefined) {
    const url = String(input.siteUrl).trim();
    if (url && !/^https:\/\/[^\s]+$/i.test(url)) errors.push('The club site link must start with https://');
    next.siteUrl = url.slice(0, 300);
  }
  if (input.refusalMessage !== undefined) {
    next.refusalMessage = String(input.refusalMessage).trim().slice(0, 500) || DEFAULT_REFUSAL_MESSAGE;
  }
  if (input.viewingKeepMonths !== undefined) {
    const months = Number(input.viewingKeepMonths);
    if (![6, 12, 24, 36].includes(months)) errors.push('Keep viewing records for 6, 12, 24 or 36 months.');
    else next.viewingKeepMonths = months;
  }
  if (errors.length) return { errors, settings: getSettings(account) };

  db.tokenSettings = db.tokenSettings || {};
  db.tokenSettings[account] = next;
  writeDb(db);
  return { errors, settings: getSettings(account) };
}

// ---- The secret ----

// A Signed Tokens channel of this account that's live, or whose encoder has
// connected and is about to go live. Regenerating then would cut everyone
// watching off, so it waits.
function liveTokensChannel(db, account) {
  return Object.values(db.channels || {}).find((c) => c.owner === account && isTokensMode(c) && (c.isLive || c.publishing)) || null;
}

// Makes the account's first secret, or a new one. The old one keeps working
// for 24 hours (so it's fine mid-match), unless stopped sooner with
// stopPreviousSecret. Returns { secret }.
function regenerateSecret(account) {
  const db = readDb();
  const current = rawSettings(db, account);
  const secret = crypto.randomBytes(32).toString('base64url');
  db.tokenSettings = db.tokenSettings || {};
  db.tokenSettings[account] = Object.assign({}, current, {
    secret,
    secretCreatedAt: new Date().toISOString(),
    previousSecret: current.secret || null,
    previousSecretUntil: current.secret ? new Date(Date.now() + PREVIOUS_SECRET_MS).toISOString() : null,
  });
  writeDb(db);
  return { secret };
}

// Ends the old secret's 24 hours early, for when it may have leaked.
function stopPreviousSecret(account) {
  const db = readDb();
  const current = rawSettings(db, account);
  if (!current.previousSecret) return {};
  db.tokenSettings[account] = Object.assign({}, current, { previousSecret: null, previousSecretUntil: null });
  writeDb(db);
  return {};
}

// Removes the secret, so no token works until a new one is made. Same rule
// as making one: not while a Signed Tokens channel is live or starting.
// Returns {} or { error }.
function deleteSecret(account) {
  const db = readDb();
  const live = liveTokensChannel(db, account);
  if (live) return { error: `${live.name} is ${live.isLive ? 'live' : 'starting'}. You can delete the secret once it has finished.` };
  const current = rawSettings(db, account);
  if (!current.secret) return {};
  const { secret, secretCreatedAt, previousSecret, previousSecretUntil, ...rest } = current;
  db.tokenSettings[account] = rest;
  writeDb(db);
  return {};
}

// ---- Checking a token ----

function decodePart(part) {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch (err) {
    return null;
  }
}

// { ok: true, claims } or { ok: false, reason }. Reasons: missing, invalid,
// wrong-channel, expired, too-long.
// { audio: true } for the audio player. A token's optional "media" claim
// says which player it opens: "video" (the default, when it's left out) or
// "audio". A fan allowed both gets two tokens.
function verifyToken(token, channel, { audio = false } = {}) {
  if (typeof token !== 'string' || !token) return { ok: false, reason: 'missing' };
  const parts = token.split('.');
  if (parts.length !== 3 || token.length > 4096) return { ok: false, reason: 'invalid' };

  const settings = rawSettings(readDb(), channel.owner);
  // The current secret, and the previous one during its 24 hours.
  const secrets = [settings.secret, activePrevious(settings)].filter(Boolean);
  if (!secrets.length) return { ok: false, reason: 'invalid' };

  // Only HS256: never "none", and never whatever else a token claims.
  const header = decodePart(parts[0]);
  if (!header || header.alg !== 'HS256') return { ok: false, reason: 'invalid' };

  let given;
  try {
    given = Buffer.from(parts[2], 'base64url');
  } catch (err) {
    return { ok: false, reason: 'invalid' };
  }
  const signedWith = (secret) => {
    const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  };
  if (!secrets.some(signedWith)) return { ok: false, reason: 'invalid' };

  const claims = decodePart(parts[1]);
  if (!claims || typeof claims !== 'object') return { ok: false, reason: 'invalid' };
  // A stats token (see verifyStatsToken) never opens the player.
  if (claims.scope !== undefined) return { ok: false, reason: 'invalid' };
  const { sub, ch, iat, exp, match, media, match_id: matchId } = claims;
  if (typeof sub !== 'string' || !sub.trim() || sub.length > 100) return { ok: false, reason: 'invalid' };
  // iat is optional: some libraries only add it when asked. Without it, the
  // 12-hour limit counts from now instead.
  if (!Number.isFinite(exp) || (iat !== undefined && !Number.isFinite(iat))) return { ok: false, reason: 'invalid' };
  if (match !== undefined && (typeof match !== 'string' || match.length > 200)) return { ok: false, reason: 'invalid' };
  if (media !== undefined && media !== 'video' && media !== 'audio') return { ok: false, reason: 'invalid' };
  // match_id: the club site's own ID for the match, which never changes.
  if (matchId !== undefined && (typeof matchId !== 'string' || !matchId.trim() || matchId.length > 100)) return { ok: false, reason: 'invalid' };
  if (ch !== channel.id) return { ok: false, reason: 'wrong-channel' };

  const now = Date.now() / 1000;
  const from = iat === undefined ? now : iat;
  if (exp - from > MAX_TOKEN_LIFE_S + (iat === undefined ? CLOCK_LEEWAY_S : 0) || from > now + CLOCK_LEEWAY_S) return { ok: false, reason: 'too-long' };
  if (exp <= now - CLOCK_LEEWAY_S) return { ok: false, reason: 'expired' };
  if ((media || 'video') !== (audio ? 'audio' : 'video')) return { ok: false, reason: 'wrong-media' };

  return { ok: true, claims: { sub: sub.trim(), ch, iat: iat === undefined ? null : iat, exp, match: match ? match.trim() : null, matchId: matchId ? matchId.trim() : null, media: media || 'video' } };
}

// Who and which match a token's viewer is, for Stats rows and viewing
// records: grouped by match_id when the token has one, else by the match
// name, else by broadcast. matchTitle is what's shown.
function viewerFromToken(claims, channel) {
  const title = claims.match || (() => {
    const started = channel.lastLiveAt ? new Date(channel.lastLiveAt) : new Date();
    return `Stream on ${started.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' })}`;
  })();
  const matchKey = claims.matchId ? `id:${claims.matchId}`
    : claims.match ? `match:${claims.match}` : `stream:${channel.lastLiveAt || ''}`;
  return { viewerId: claims.sub, matchKey, matchId: claims.matchId || null, matchTitle: title };
}

// ---- Stats tokens ----
//
// The club site's server reads viewing records with a short-lived token
// signed with the same secret: { "scope": "stats:read", "iat", "exp" }, at
// most 5 minutes long. Every member holds a player token signed with that
// secret too, so scope is required; and the player refuses any token with
// a scope (see verifyToken). Returns { ok, account } - the account whose
// secret (current, or previous during its overlap) signed it.
const STATS_TOKEN_MAX_LIFE_S = 5 * 60;

function verifyStatsToken(token) {
  if (typeof token !== 'string' || !token || token.length > 2048) return { ok: false };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false };
  const header = decodePart(parts[0]);
  if (!header || header.alg !== 'HS256') return { ok: false };
  let given;
  try {
    given = Buffer.from(parts[2], 'base64url');
  } catch (err) {
    return { ok: false };
  }
  const db = readDb();
  const account = Object.keys(db.tokenSettings || {}).find((acc) => {
    const s = rawSettings(db, acc);
    return [s.secret, activePrevious(s)].filter(Boolean).some((secret) => {
      const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
      return given.length === expected.length && crypto.timingSafeEqual(given, expected);
    });
  });
  if (!account) return { ok: false };
  const claims = decodePart(parts[1]);
  if (!claims || typeof claims !== 'object' || claims.scope !== 'stats:read') return { ok: false };
  const { iat, exp } = claims;
  if (!Number.isFinite(iat) || !Number.isFinite(exp) || exp <= iat || exp - iat > STATS_TOKEN_MAX_LIFE_S) return { ok: false };
  const now = Date.now() / 1000;
  if (iat > now + CLOCK_LEEWAY_S || exp < now - CLOCK_LEEWAY_S) return { ok: false };
  return { ok: true, account };
}

// ---- Test tokens ----
//
// The dashboard's "Try a test token": a 2-hour token for member
// "dashboard-test", signed with the current secret, so the owner can try the
// player as a member would without the club site.
const TEST_VIEWER = 'dashboard-test';

function makeTestToken(channel, media) {
  const settings = rawSettings(readDb(), channel.owner);
  if (!settings.secret) return null;
  const now = Math.floor(Date.now() / 1000);
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const claims = { sub: TEST_VIEWER, ch: channel.id, iat: now, exp: now + 2 * 60 * 60, match: 'Dashboard test' };
  if (media === 'audio') claims.media = 'audio';
  const signed = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}`;
  return `${signed}.${crypto.createHmac('sha256', settings.secret).update(signed).digest('base64url')}`;
}

// ---- Sessions: newest device wins ----
//
// Each time the player opens with a valid token (or its "Watch here instead"
// button is pressed), that device becomes the member's current session for
// the channel, and any older one stops: its status checks and playlist
// requests are refused as "other-device". Kept in memory only - after a
// restart the first device to check in becomes the current one again.

const sessions = new Map(); // `${owner}|${sub}|${channelId}` -> { sid, at }
const SESSION_KEEP_MS = (MAX_TOKEN_LIFE_S + 60 * 60) * 1000;

function sessionKey(channel, claims) {
  return `${channel.owner}|${claims.sub}|${channel.id}`;
}

// Also opens the session's viewing record (see viewing.js).
function startSession(channel, claims, { media = 'video', userAgent = '' } = {}) {
  const now = Date.now();
  for (const [key, s] of sessions) {
    if (now - s.at > SESSION_KEEP_MS) sessions.delete(key);
  }
  const sid = crypto.randomBytes(16).toString('base64url');
  sessions.set(sessionKey(channel, claims), { sid, at: now });
  try {
    require('./viewing').open({ channel, viewer: viewerFromToken(claims, channel), sid, media, userAgent });
  } catch (err) {
    console.error('[viewing] Opening a record failed:', err.message);
  }
  return sid;
}

function isCurrentSession(channel, claims, sid) {
  if (typeof sid !== 'string' || !sid) return false;
  const key = sessionKey(channel, claims);
  const current = sessions.get(key);
  if (!current) {
    sessions.set(key, { sid, at: Date.now() });
    return true;
  }
  return current.sid === sid;
}

// Whether this request (the player's status check or its playlist) may
// see the stream: a valid token in ?token= and the current session in
// ?sid=. { ok, reason, claims } - reasons as verifyToken, plus other-device.
function viewerAccess(req, channel, { audio = false } = {}) {
  const check = verifyToken(req.query.token, channel, { audio });
  if (!check.ok) return check;
  if (!isCurrentSession(channel, check.claims, req.query.sid)) {
    try {
      require('./viewing').supersede(req.query.sid);
    } catch (err) { /* recording never gets in the way */ }
    return { ok: false, reason: 'other-device', claims: check.claims };
  }
  return check;
}

// Video pieces carry this instead of a token, so Cloudflare can cache one
// copy for every viewer. It changes with each broadcast, so pieces can't be
// fetched without a playlist from the current one.
// The audio stream's pieces get a different code, so an audio-only token
// can't be used to fetch video pieces.
function segmentCode(channel, { audio = false } = {}) {
  const key = process.env.WEBHOOK_SECRET || process.env.SESSION_SECRET || '';
  return crypto.createHmac('sha256', key).update(`segments|${audio ? 'audio|' : ''}${channel.id}|${channel.lastLiveAt || ''}`).digest('base64url').slice(0, 22);
}

function segmentCodeMatches(channel, code, { audio = false } = {}) {
  const expected = Buffer.from(segmentCode(channel, { audio }));
  const given = Buffer.from(typeof code === 'string' ? code : '');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// ---- Invisible watermark code ----
//
// Each member's code number for a channel (see public/watermark-code.js).
// Worked out from a random key kept with the account's settings, so the
// same member always gets the same pattern on that channel, nobody can work
// out anyone else's, and Find the viewer can list every candidate from the
// Stats rows without anything else being stored.

function watermarkKey(account) {
  const db = readDb();
  const current = rawSettings(db, account);
  if (current.watermarkKey) return current.watermarkKey;
  const key = crypto.randomBytes(32).toString('base64url');
  db.tokenSettings = db.tokenSettings || {};
  db.tokenSettings[account] = Object.assign({}, current, { watermarkKey: key });
  writeDb(db);
  return key;
}

// A whole number from 1 to 2^31 - 1.
function watermarkCode(account, channelId, viewerId, key = watermarkKey(account)) {
  const n = crypto.createHmac('sha256', key).update(`watermark|${channelId}|${viewerId}`).digest().readUInt32BE(0) & 0x7fffffff;
  return n || 1;
}

// ---- What a refused viewer is told ----

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// { message, linkText, siteUrl } for a failed check.
function refusal(reason, account) {
  const settings = getSettings(account);
  const base = { siteUrl: settings.siteUrl };
  if (reason === 'expired') {
    return Object.assign(base, {
      message: 'Your access to this stream has ended. Go back to the club site to watch again.',
      linkText: 'Back to the club site',
    });
  }
  if (reason === 'wrong-media') {
    return Object.assign(base, {
      message: 'Your pass doesn\'t include this. Go back to the club site to see what it does include.',
      linkText: 'Back to the club site',
    });
  }
  return Object.assign(base, { message: settings.refusalMessage, linkText: 'Get a TV pass' });
}

// A whole page, shown instead of the player. With messages ({ channel,
// media, state, error }, for a Signed Tokens channel), it tells the club
// site's page why, like the players do (public/player-messages.js).
function refusalPage(info, messages = null) {
  let script = '';
  if (messages) {
    const domains = getSettings(messages.owner).domains.join(',');
    script = `<script src="/player-messages.js" data-channel="${escapeHtml(messages.channel)}" data-media="${escapeHtml(messages.media)}" data-domains="${escapeHtml(domains)}" data-state="${escapeHtml(messages.state)}" data-error="${escapeHtml(messages.error || '')}"></script>`;
  }
  const link = info.siteUrl
    ? `<a href="${escapeHtml(info.siteUrl)}" target="_top" rel="noopener">${escapeHtml(info.linkText)}</a>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Not available</title>
<style>
  html, body { margin: 0; height: 100%; background: #0E0F11; color: #fff; font: 16px/1.5 -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; padding: 24px; box-sizing: border-box; text-align: center; }
  p { margin: 0; max-width: 34em; font-size: 18px; font-weight: 600; }
  a { color: #0E0F11; background: #fff; padding: 10px 18px; border-radius: 8px; font-weight: 600; text-decoration: none; }
</style></head>
<body><main><p>${escapeHtml(info.message)}</p>${link}</main>${script}</body></html>`;
}

// The frame-ancestors rule for a Signed Tokens channel: only the account's
// own club site domains (and this site, for the dashboard preview).
function frameAncestorsFor(account) {
  const sources = getSettings(account).domains.map((d) => `https://${d}`).join(' ');
  return `frame-ancestors 'self'${sources ? ` ${sources}` : ''}`;
}

module.exports = {
  makeTestToken,
  verifyStatsToken,
  viewerFromToken,
  MAX_TOKEN_LIFE_S,
  isTokensMode,
  getSettings,
  saveSettings,
  regenerateSecret,
  stopPreviousSecret,
  deleteSecret,
  liveTokensChannel,
  verifyToken,
  startSession,
  viewerAccess,
  segmentCode,
  segmentCodeMatches,
  watermarkKey,
  watermarkCode,
  refusal,
  refusalPage,
  frameAncestorsFor,
};
