// The list of emails the app has sent (mailer.js), shown in the admin
// panel's Emails tab: set-password links, problem alerts and test emails,
// and whether Resend accepted each one. Kept in data/emails.json for 12
// months, then deleted. The email's text isn't kept.
//
//   { at, to, subject, kind, ok, error, id }

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./db');

const FILE = path.join(DATA_DIR, 'emails.json');
const KEEP_MONTHS = 12;
const MAX_ENTRIES = 5000;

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
  fs.writeFileSync(tmp, JSON.stringify({ entries }, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

function cutoff() {
  const d = new Date();
  d.setMonth(d.getMonth() - KEEP_MONTHS);
  return d.getTime();
}

function record({ to, subject, kind, ok, error, id }) {
  try {
    const since = cutoff();
    const entries = read().filter((e) => Date.parse(e.at) >= since);
    entries.push({
      at: new Date().toISOString(),
      to: (Array.isArray(to) ? to : [to]).join(', '),
      subject: subject || '',
      kind: kind || 'other',
      ok: !!ok,
      error: error || '',
      id: id || '',
    });
    write(entries.slice(-MAX_ENTRIES));
  } catch (err) {
    // Never stops an email from being sent.
    console.error('[emails] Couldn\'t write the email log:', err.message);
  }
}

// Newest first.
function list({ limit = 200, search = '' } = {}) {
  const since = cutoff();
  const q = String(search || '').toLowerCase();
  return read()
    .filter((e) => Date.parse(e.at) >= since)
    .filter((e) => !q || `${e.to} ${e.subject} ${e.kind} ${e.error}`.toLowerCase().includes(q))
    .reverse()
    .slice(0, Math.min(1000, Math.max(1, limit)));
}

module.exports = { record, list };
