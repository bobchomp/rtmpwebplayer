// Channels in API mode: the club TV feature. A channel's "Your website"
// output can be HTML (the embed code, as before) or API, where the player
// only plays through passes the account's own website asks for over the
// API (routes/apiV1.js). This module keeps the account's API keys, its API
// settings, and the matches its website creates.
//
//   db.apiKeys[account]      = [{ id, name, prefix, hash, createdAt, lastUsedAt }]
//   db.apiSettings[account]  = { domains: [], siteUrl, piracyMessage }
//   db.matches[id]           = { id, owner, channelId, externalId, title, kickoffAt, createdAt, updatedAt }
//
// Keys are stored hashed: the full key is shown once, when it's created.

const crypto = require('crypto');
const { readDb, writeDb } = require('./db');

const HOUR = 60 * 60 * 1000;
// A match counts as "on" from 2 hours before kick-off. Picking which match a
// stream is for looks up to 4 hours after kick-off (a match, extra time, a
// late finish).
const MATCH_EARLY_MS = 2 * HOUR;
const MATCH_LATE_MS = 4 * HOUR;

const DEFAULT_PIRACY_MESSAGE = 'Watching this stream without a valid TV pass is against the law.';

function isApiMode(channel) {
  return !!channel && channel.websiteMode === 'api';
}

function hashKey(secret) {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

// ---- Keys ----

function listKeys(account) {
  const keys = (readDb().apiKeys || {})[account] || [];
  return keys.map(({ hash, ...shown }) => shown);
}

function createKey(account, name) {
  const secret = `rwp_${crypto.randomBytes(32).toString('base64url')}`;
  const record = {
    id: crypto.randomUUID(),
    name: (name || '').trim().slice(0, 60) || 'API key',
    prefix: secret.slice(0, 12),
    hash: hashKey(secret),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };
  const db = readDb();
  db.apiKeys = db.apiKeys || {};
  db.apiKeys[account] = (db.apiKeys[account] || []).concat(record);
  writeDb(db);
  const { hash, ...shown } = record;
  return { key: shown, secret };
}

function revokeKey(account, id) {
  const db = readDb();
  const keys = (db.apiKeys || {})[account] || [];
  const left = keys.filter((k) => k.id !== id);
  if (left.length === keys.length) return false;
  db.apiKeys[account] = left;
  writeDb(db);
  return true;
}

// The account a key belongs to, or null. Comparing hashes means the lookup
// doesn't leak anything through timing about how much of a key matched.
function accountForKey(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('rwp_')) return null;
  const hash = hashKey(secret);
  const db = readDb();
  for (const [account, keys] of Object.entries(db.apiKeys || {})) {
    const key = keys.find((k) => crypto.timingSafeEqual(Buffer.from(k.hash), Buffer.from(hash)));
    if (key) {
      // Only written now and then, not on every call.
      if (!key.lastUsedAt || Date.now() - new Date(key.lastUsedAt).getTime() > 60 * 1000) {
        key.lastUsedAt = new Date().toISOString();
        writeDb(db);
      }
      return account;
    }
  }
  return null;
}

// ---- Settings ----

function getSettings(account) {
  const s = (readDb().apiSettings || {})[account] || {};
  return {
    domains: s.domains || [],
    siteUrl: s.siteUrl || '',
    piracyMessage: s.piracyMessage || DEFAULT_PIRACY_MESSAGE,
  };
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// Returns { errors, settings }.
function saveSettings(account, input) {
  const errors = [];
  const current = getSettings(account);
  const next = Object.assign({}, current);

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
    if (url && !/^https?:\/\/[^\s]+$/i.test(url)) errors.push('The club site link must start with https://');
    next.siteUrl = url.slice(0, 300);
  }
  if (input.piracyMessage !== undefined) {
    next.piracyMessage = String(input.piracyMessage).trim().slice(0, 500) || DEFAULT_PIRACY_MESSAGE;
  }
  if (errors.length) return { errors, settings: current };

  const db = readDb();
  db.apiSettings = db.apiSettings || {};
  db.apiSettings[account] = next;
  writeDb(db);
  return { errors, settings: next };
}

// ---- Matches ----

const EXTERNAL_ID = /^[A-Za-z0-9_.:-]{1,100}$/;

// What the API and the dashboard show for a match.
function publicMatch(m) {
  return {
    id: m.externalId,
    channelId: m.channelId,
    title: m.title,
    kickoffAt: m.kickoffAt,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

function listMatches(account, channelId) {
  return Object.values(readDb().matches || {})
    .filter((m) => m.owner === account && (!channelId || m.channelId === channelId))
    .sort((a, b) => a.kickoffAt.localeCompare(b.kickoffAt));
}

function findMatch(db, account, externalId) {
  return Object.values(db.matches || {}).find((m) => m.owner === account && m.externalId === externalId) || null;
}

// Checks a match's fields. `partial` allows leaving fields out (an update).
function validateMatch(db, account, input, { partial } = {}) {
  const errors = [];
  const out = {};
  if (input.channelId !== undefined || !partial) {
    const channel = db.channels[input.channelId];
    if (!channel || channel.owner !== account) errors.push('channelId must be one of your channels');
    else if (!isApiMode(channel)) errors.push('That channel isn\'t in API mode. Switch its Your website output to API first.');
    else out.channelId = channel.id;
  }
  if (input.title !== undefined || !partial) {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > 200) errors.push('title is required (up to 200 characters)');
    else out.title = title;
  }
  if (input.kickoffAt !== undefined || !partial) {
    const t = Date.parse(input.kickoffAt);
    if (typeof input.kickoffAt !== 'string' || Number.isNaN(t)) errors.push('kickoffAt must be a date and time, e.g. 2026-12-05T15:00:00Z');
    else out.kickoffAt = new Date(t).toISOString();
  }
  return { errors, values: out };
}

// Returns { status, error?, match? }.
function createMatch(account, input) {
  const db = readDb();
  if (typeof input.id !== 'string' || !EXTERNAL_ID.test(input.id)) {
    return { status: 400, error: 'id is required: your own match ID, up to 100 letters, numbers, - _ . or :' };
  }
  if (findMatch(db, account, input.id)) return { status: 409, error: 'A match with that id already exists. Update it instead.' };
  const { errors, values } = validateMatch(db, account, input);
  if (errors.length) return { status: 400, error: errors.join('. ') };
  const now = new Date().toISOString();
  const match = Object.assign({ id: crypto.randomUUID(), owner: account, externalId: input.id, createdAt: now, updatedAt: now }, values);
  db.matches = db.matches || {};
  db.matches[match.id] = match;
  writeDb(db);
  return { status: 201, match };
}

function updateMatch(account, externalId, input) {
  const db = readDb();
  const match = findMatch(db, account, externalId);
  if (!match) return { status: 404, error: 'Match not found' };
  const { errors, values } = validateMatch(db, account, input, { partial: true });
  if (errors.length) return { status: 400, error: errors.join('. ') };
  Object.assign(match, values, { updatedAt: new Date().toISOString() });
  writeDb(db);
  return { status: 200, match };
}

function deleteMatch(account, externalId) {
  const db = readDb();
  const match = findMatch(db, account, externalId);
  if (!match) return false;
  delete db.matches[match.id];
  Object.values(db.channels || {}).forEach((c) => { if (c.currentMatchId === match.id) c.currentMatchId = null; });
  writeDb(db);
  return true;
}

// ---- Which match is on air ----

// The match a stream starting now is most likely for: the nearest kick-off
// on this channel, from 2 hours ahead to 4 hours ago.
function pickMatch(db, channel, now = Date.now()) {
  let best = null;
  Object.values(db.matches || {}).forEach((m) => {
    if (m.channelId !== channel.id) return;
    const k = new Date(m.kickoffAt).getTime();
    if (now < k - MATCH_EARLY_MS || now > k + MATCH_LATE_MS) return;
    if (!best || Math.abs(k - now) < Math.abs(new Date(best.kickoffAt).getTime() - now)) best = m;
  });
  return best;
}

function currentMatch(db, channel) {
  const m = channel.currentMatchId && (db.matches || {})[channel.currentMatchId];
  return m && m.channelId === channel.id ? m : null;
}

module.exports = {
  DEFAULT_PIRACY_MESSAGE,
  isApiMode,
  listKeys,
  createKey,
  revokeKey,
  accountForKey,
  getSettings,
  saveSettings,
  publicMatch,
  listMatches,
  findMatch,
  createMatch,
  updateMatch,
  deleteMatch,
  pickMatch,
  currentMatch,
};
