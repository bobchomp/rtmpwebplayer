// The admin panel's Server tab: disk space, what's deployed, how long it's
// been running, and whether email and Auth0 are connected. Also checks the
// disk every 15 minutes and emails the site admins when it's under 10%
// free (alerts.js), since a full disk stops streams.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DATA_DIR } = require('./db');
const mailer = require('./mailer');
const auth0Admin = require('./auth0Admin');
const alerts = require('./alerts');

const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');
const LOW_DISK_PCT = 10;
const CHECK_EVERY_MS = 15 * 60 * 1000;
const startedAt = new Date();

// Written by deploy.sh just before it builds: the commit being deployed.
function version() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8'));
  } catch (err) {
    return null;
  }
}

// The disk that holds the app's data (Docker keeps every volume on the
// server's own disk, so this is the server's disk).
function disk() {
  try {
    const s = fs.statfsSync(DATA_DIR);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    const freePct = total ? Math.round((free / total) * 1000) / 10 : 0;
    return { total, free, freePct, low: freePct < LOW_DISK_PCT };
  } catch (err) {
    return null;
  }
}

function folderSize(dir) {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) total += folderSize(p);
      else if (entry.isFile()) total += fs.statSync(p).size;
    }
  } catch (err) { /* missing folder: 0 */ }
  return total;
}

function report() {
  return {
    disk: disk(),
    lowDiskPct: LOW_DISK_PCT,
    dataBytes: folderSize(DATA_DIR),
    uploadsBytes: folderSize(UPLOADS_DIR),
    version: version(),
    startedAt: startedAt.toISOString(),
    memory: { total: os.totalmem(), free: os.freemem() },
    node: process.version,
    email: { configured: mailer.isConfigured(), from: process.env.EMAIL_FROM || '', alertsTo: mailer.alertRecipients().length },
    auth0: { login: !!(process.env.AUTH0_DOMAIN && process.env.AUTH0_CLIENT_ID), management: auth0Admin.isConfigured() },
    devSite: process.env.IS_DEV_SITE === 'true',
  };
}

function checkDisk() {
  const d = disk();
  if (d && d.low) alerts.diskLow({ freePct: d.freePct, freeBytes: d.free });
}

function startDiskCheck() {
  checkDisk();
  setInterval(checkDisk, CHECK_EVERY_MS).unref();
}

module.exports = { report, startDiskCheck, LOW_DISK_PCT };
