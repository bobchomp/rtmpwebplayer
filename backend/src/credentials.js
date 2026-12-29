// Encrypts the credentials kept in db.json, so a copy of the file (a backup,
// a stray download) doesn't hand over access to anyone's YouTube channel,
// Facebook Page or Signed Tokens site. db.js decrypts them as it reads the
// file and encrypts them as it writes it, so the rest of the app never sees
// the difference.
//
// The key comes from CREDENTIALS_KEY in .env (openssl rand -hex 32). Without
// it, credentials are stored as before, unencrypted, and a warning is logged.
// Losing the key means every encrypted credential has to be set up again
// (reconnect YouTube and Facebook, make a new Signed Tokens secret), so keep
// it with the server's other secrets and its backups.
//
// Stored form: enc:v1:<iv>.<tag>.<ciphertext>, base64url, AES-256-GCM.

const crypto = require('crypto');

const PREFIX = 'enc:v1:';

let warned = false;
let missingKeyLogged = false;
let wrongKeyLogged = false;
function key() {
  const raw = process.env.CREDENTIALS_KEY || '';
  if (!raw) {
    if (!warned) {
      console.warn('[credentials] CREDENTIALS_KEY is not set - credentials in db.json are stored unencrypted.');
      warned = true;
    }
    return null;
  }
  // Any length of secret works; it's hashed to the 32 bytes AES-256 needs.
  return crypto.createHash('sha256').update(raw).digest();
}

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

function encrypt(value, k) {
  if (typeof value !== 'string' || !value || isEncrypted(value) || !k) return value;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return PREFIX + [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

function decrypt(value, k) {
  if (!isEncrypted(value)) return value;
  if (!k) {
    // Leave it encrypted: only the features that need it stop working
    // (YouTube, Facebook, Signed Tokens), not the whole app.
    if (!missingKeyLogged) {
      console.error('[credentials] db.json has encrypted credentials but CREDENTIALS_KEY is not set - YouTube, Facebook and Signed Tokens won\'t work until it is.');
      missingKeyLogged = true;
    }
    return value;
  }
  try {
    const [iv, tag, data] = value.slice(PREFIX.length).split('.').map((p) => Buffer.from(p, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', k, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch (err) {
    // A different key from the one it was encrypted with. Left encrypted,
    // as when the key is missing, so it isn't lost if the right key returns.
    if (!wrongKeyLogged) {
      console.error('[credentials] Couldn\'t decrypt a credential in db.json - CREDENTIALS_KEY isn\'t the key it was encrypted with.');
      wrongKeyLogged = true;
    }
    return value;
  }
}

// Every credential in db.json: each value of db.youtubeTokens and
// db.facebookTokens, and the Signed Tokens secrets and watermark key of each
// account, and its events address (its query string may hold a key).
// Calls fn(value) and stores what it returns.
function eachCredential(db, fn) {
  ['youtubeTokens', 'facebookTokens'].forEach((name) => {
    const map = db[name];
    if (!map) return;
    Object.keys(map).forEach((id) => { map[id] = fn(map[id]); });
  });
  Object.values(db.tokenSettings || {}).forEach((s) => {
    ['secret', 'previousSecret', 'watermarkKey', 'eventsUrl'].forEach((field) => {
      if (s[field]) s[field] = fn(s[field]);
    });
  });
}

// db.js: after parsing the file.
function decryptDb(db) {
  const k = key();
  eachCredential(db, (v) => decrypt(v, k));
  return db;
}

// db.js: a copy of what's about to be written, with credentials encrypted.
function encryptedCopy(db) {
  const k = key();
  if (!k) return db;
  const copy = JSON.parse(JSON.stringify(db));
  eachCredential(copy, (v) => encrypt(v, k));
  return copy;
}

// Whether the file still holds any unencrypted credential (for the
// start-up pass that encrypts what an older version left behind).
function hasPlainCredentials(rawDb) {
  let found = false;
  eachCredential(rawDb, (v) => { if (typeof v === 'string' && v && !isEncrypted(v)) found = true; return v; });
  return found;
}

module.exports = { decryptDb, encryptedCopy, hasPlainCredentials, isEnabled: () => !!key() };
