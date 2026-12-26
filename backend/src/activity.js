// The activity log shown in the admin panel: sign-ins (and refused
// sign-ins) and every change an admin makes. Kept in data/activity.json
// for 12 months, then deleted.
//
//   { at, actor, action, target, detail }
//
// actor and target are emails (or '' when there isn't one).

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./db');

const FILE = path.join(DATA_DIR, 'activity.json');
const KEEP_MONTHS = 12;
const MAX_ENTRIES = 20000;

function read() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8')).entries || [];
  } catch (err) {
    return [];
  }
}

function write(entries) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ entries }, null, 1));
  fs.renameSync(tmp, FILE);
}

function cutoff() {
  const d = new Date();
  d.setMonth(d.getMonth() - KEEP_MONTHS);
  return d.getTime();
}

function log(actor, action, target, detail) {
  try {
    const since = cutoff();
    const entries = read().filter((e) => Date.parse(e.at) >= since);
    entries.push({ at: new Date().toISOString(), actor: actor || '', action, target: target || '', detail: detail || '' });
    write(entries.slice(-MAX_ENTRIES));
  } catch (err) {
    // The log must never stop a sign-in or a change from happening.
    console.error('[activity] Couldn\'t write the activity log:', err.message);
  }
}

// Newest first.
function list({ limit = 200, search = '' } = {}) {
  const since = cutoff();
  const q = String(search || '').toLowerCase();
  return read()
    .filter((e) => Date.parse(e.at) >= since)
    .filter((e) => !q || `${e.actor} ${e.action} ${e.target} ${e.detail}`.toLowerCase().includes(q))
    .reverse()
    .slice(0, Math.min(1000, Math.max(1, limit)));
}

module.exports = { log, list };
