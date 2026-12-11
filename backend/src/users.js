// Users and organisations, managed in the admin panel (routes/admin.js).
//
//   db.orgs[key]  = { id: key, name, features, notes, createdAt }
//   db.users[id]  = { id, email, name, org: key, role, disabled, notes,
//                     createdAt, lastSignInAt }
//
// An organisation's key is what channels, stats rows and Signed Tokens
// settings store as their `owner`, and what a signed-in session holds as
// `account` - so everything else in the app only ever deals with that key.
// Accounts moved over from ADMIN_EMAIL keep their email as the key (it's what
// their data already uses); new organisations get a random one. Changing a
// user's email never moves their data.
//
// ADMIN_ACCOUNT (comma-separated emails) are the site's admins: they sign in
// to the admin panel at /admin, and can also have channels of their own.
//
// An organisation can have several members (role 'owner' or 'member'); for
// now everyone is an owner, and the panel shows one person per organisation.

const crypto = require('crypto');
const { readDb, writeDb } = require('./db');

const FEATURES = ['signedTokens', 'youtube', 'facebook', 'publicLink'];
// For new organisations. Signed Tokens is for clubs, so it's off unless asked for.
const DEFAULT_FEATURES = { signedTokens: false, youtube: true, facebook: true, publicLink: true };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normaliseEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function adminAccountEmails() {
  return (process.env.ADMIN_ACCOUNT || '').split(',').map(normaliseEmail).filter(Boolean);
}

function isSiteAdmin(email) {
  return adminAccountEmails().includes(normaliseEmail(email));
}

function allUsers(db) {
  return Object.values(db.users || {});
}

function findUserByEmail(db, email) {
  const e = normaliseEmail(email);
  return allUsers(db).find((u) => u.email === e) || null;
}

function getUser(db, id) {
  return (db.users || {})[id] || null;
}

function getOrg(db, key) {
  return (db.orgs || {})[key] || null;
}

// An organisation's features, with anything missing treated as on (so
// organisations from before features existed keep everything they had).
function orgFeatures(db, key) {
  const org = getOrg(db, key);
  const f = (org && org.features) || {};
  const out = {};
  FEATURES.forEach((name) => { out[name] = f[name] !== false; });
  return out;
}

function cleanFeatures(input, base) {
  const out = Object.assign({}, base);
  FEATURES.forEach((name) => {
    if (input && typeof input[name] === 'boolean') out[name] = input[name];
  });
  return out;
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function newOrg(db, name, features, key) {
  db.orgs = db.orgs || {};
  const id = key || `org_${crypto.randomBytes(8).toString('hex')}`;
  db.orgs[id] = { id, name: text(name, 100), features: cleanFeatures(features, DEFAULT_FEATURES), notes: '', createdAt: new Date().toISOString() };
  return db.orgs[id];
}

function newUser(db, { email, name, org, role }) {
  db.users = db.users || {};
  const id = `usr_${crypto.randomBytes(8).toString('hex')}`;
  db.users[id] = {
    id, email: normaliseEmail(email), name: text(name, 100), org, role: role || 'owner',
    disabled: false, notes: '', createdAt: new Date().toISOString(), lastSignInAt: null,
  };
  return db.users[id];
}

// At start-up, the first time: every ADMIN_EMAIL address becomes a user with
// an organisation of its own, keyed by that email so its channels, stats and
// connections stay with it. Does nothing once there are users.
function migrateFromAdminEmail() {
  const db = readDb();
  if (allUsers(db).length) return;
  const emails = (process.env.ADMIN_EMAIL || '').split(',').map(normaliseEmail).filter(Boolean);
  if (!emails.length) return;
  emails.forEach((email) => {
    if (!getOrg(db, email)) newOrg(db, '', Object.assign({}, DEFAULT_FEATURES, { signedTokens: true }), email);
    newUser(db, { email, org: email });
  });
  writeDb(db);
  console.log(`[users] Moved ${emails.length} account(s) from ADMIN_EMAIL into the user list. ADMIN_EMAIL is no longer used and can be removed from .env.`);
}

// A site admin signing in for the first time gets an account of their own.
function ensureAdminUser(email) {
  const db = readDb();
  const existing = findUserByEmail(db, email);
  if (existing) return existing;
  const org = newOrg(db, '', DEFAULT_FEATURES);
  const user = newUser(db, { email, org: org.id });
  writeDb(db);
  return user;
}

function recordSignIn(userId) {
  const db = readDb();
  const user = getUser(db, userId);
  if (!user) return;
  user.lastSignInAt = new Date().toISOString();
  writeDb(db);
}

// What the admin panel sees for each user.
function describe(db, user) {
  const org = getOrg(db, user.org) || { id: user.org, name: '' };
  const channels = Object.values(db.channels || {}).filter((c) => c.owner === user.org);
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    disabled: !!user.disabled,
    notes: user.notes || '',
    createdAt: user.createdAt,
    lastSignInAt: user.lastSignInAt,
    isSiteAdmin: isSiteAdmin(user.email),
    org: { id: org.id, name: org.name || '', notes: org.notes || '', features: orgFeatures(db, org.id) },
    channelCount: channels.length,
    liveCount: channels.filter((c) => c.isLive).length,
  };
}

function listOrgs(db) {
  return Object.values(db.orgs || {}).map((o) => ({ id: o.id, name: o.name || '' }));
}

// Returns { user } or { error }.
function createUser(input) {
  const db = readDb();
  const email = normaliseEmail(input.email);
  if (!EMAIL.test(email)) return { error: 'Enter a valid email address.' };
  if (findUserByEmail(db, email)) return { error: 'There\'s already a user with that email.' };
  let orgKey = input.orgId;
  if (orgKey) {
    if (!getOrg(db, orgKey)) return { error: 'That organisation no longer exists.' };
  } else {
    orgKey = newOrg(db, input.orgName, input.features).id;
  }
  const user = newUser(db, { email, name: input.name, org: orgKey, role: input.orgId ? 'member' : 'owner' });
  if (typeof input.notes === 'string') user.notes = text(input.notes, 2000);
  writeDb(db);
  return { user: describe(db, user) };
}

// Returns { user, changes } or { error }. changes lists what changed, for the activity log.
function updateUser(id, input, actorEmail) {
  const db = readDb();
  const user = getUser(db, id);
  if (!user) return { error: 'User not found.' };
  const org = getOrg(db, user.org) || newOrg(db, '', DEFAULT_FEATURES, user.org);
  const changes = [];

  if (input.email !== undefined) {
    const email = normaliseEmail(input.email);
    if (!EMAIL.test(email)) return { error: 'Enter a valid email address.' };
    const other = findUserByEmail(db, email);
    if (other && other.id !== id) return { error: 'There\'s already a user with that email.' };
    if (email !== user.email) { changes.push(`email ${user.email} -> ${email}`); user.email = email; }
  }
  if (input.name !== undefined && text(input.name, 100) !== user.name) { user.name = text(input.name, 100); changes.push('name'); }
  if (input.notes !== undefined && text(input.notes, 2000) !== (user.notes || '')) { user.notes = text(input.notes, 2000); changes.push('notes'); }
  if (typeof input.disabled === 'boolean' && input.disabled !== !!user.disabled) {
    if (input.disabled && normaliseEmail(actorEmail) === user.email) return { error: 'You can\'t disable your own account.' };
    user.disabled = input.disabled;
    changes.push(input.disabled ? 'disabled' : 'enabled');
  }
  if (input.orgName !== undefined && text(input.orgName, 100) !== (org.name || '')) { org.name = text(input.orgName, 100); changes.push('organisation name'); }
  if (input.features) {
    const before = orgFeatures(db, org.id);
    org.features = cleanFeatures(input.features, before);
    FEATURES.forEach((f) => { if (before[f] !== org.features[f]) changes.push(`${f} ${org.features[f] ? 'on' : 'off'}`); });
  }
  writeDb(db);
  return { user: describe(db, user), changes };
}

module.exports = {
  FEATURES, normaliseEmail, adminAccountEmails, isSiteAdmin, findUserByEmail, getUser, getOrg, orgFeatures,
  migrateFromAdminEmail, ensureAdminUser, recordSignIn, describe, listOrgs, createUser, updateUser, allUsers,
};
