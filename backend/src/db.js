const fs = require('fs');
const path = require('path');
const credentials = require('./credentials');

// RWP_DATA_DIR: the automated tests (test/) run against a throwaway folder.
const DATA_DIR = process.env.RWP_DATA_DIR ? path.resolve(process.env.RWP_DATA_DIR) : path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify({ channels: {} }, null, 2));
  }
}

// Transparently upgrades older channel shapes into the current unified
// channel.outputs array. Also drops anything left from the first, removed
// YouTube relay (old per-channel connection fields, and 'youtube' outputs
// that kept their Google token on the output itself), so those tokens stop
// being stored. Current YouTube outputs keep theirs in db.youtubeTokens - see
// youtube.js. Idempotent - a no-op on every read after the first.
const LEGACY_YOUTUBE_FIELDS = ['youtube', 'youtubeEnabled', 'youtubeBroadcastId', 'youtubeIngestAddress', 'youtubeStreamName'];

function migrateChannel(channel) {
  channel.outputs = channel.outputs || [];

  // Pre-unified-outputs shape: a plain array of RTMP-only outputs.
  if (channel.customOutputs) {
    channel.customOutputs.forEach((output) => {
      channel.outputs.push(Object.assign({ type: 'rtmp' }, output));
    });
    delete channel.customOutputs;
  }

  LEGACY_YOUTUBE_FIELDS.forEach((field) => delete channel[field]);
  // Left by the removed "Send title to Restream" feature.
  delete channel.restreamTitleSync;
  delete channel.restreamTitleSyncStatus;
  channel.outputs = channel.outputs.filter((output) => !(output.type === 'youtube' && 'refreshToken' in output));

  return channel;
}

function readDb() {
  ensureDb();
  // Credentials are encrypted in the file and decrypted here (see credentials.js).
  const db = credentials.decryptDb(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
  Object.values(db.channels || {}).forEach(migrateChannel);
  // The Restream connection was removed; its stored sign-in goes too.
  // Rows already imported from it stay in the stats.
  delete db.restream;
  delete db.restreamAccounts;
  return db;
}

function writeDb(data) {
  ensureDb();
  const tmpFile = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(credentials.encryptedCopy(data), null, 2));
  fs.renameSync(tmpFile, DB_FILE);
}

// At start-up: encrypts any credentials still stored unencrypted (from
// before CREDENTIALS_KEY was set). Does nothing without the key.
function encryptStoredCredentials() {
  if (!credentials.isEnabled()) return;
  ensureDb();
  if (!credentials.hasPlainCredentials(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')))) return;
  writeDb(readDb());
  console.log('[credentials] Encrypted the credentials stored in db.json.');
}

module.exports = { readDb, writeDb, encryptStoredCredentials, DATA_DIR };
