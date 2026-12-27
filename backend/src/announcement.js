// A message from the site admins shown at the top of every user's
// dashboard (never to viewers), set in the admin panel's Announcement tab.
// Stored in db.json as db.announcement:
//   { message, until (YYYY-MM-DD, last day shown, or ''), closable, updatedAt }
// updatedAt changes with every save, so a closed banner comes back when the
// message is changed.

const { readDb, writeDb } = require('./db');

function get() {
  return readDb().announcement || null;
}

// The announcement to show now, or null: none set, or past its last day.
function current() {
  const a = get();
  if (!a || !a.message) return null;
  if (a.until) {
    const end = new Date(`${a.until}T23:59:59`);
    if (!Number.isNaN(end.getTime()) && Date.now() > end.getTime()) return null;
  }
  return { message: a.message, closable: !!a.closable, updatedAt: a.updatedAt };
}

function set({ message, until, closable }) {
  const text = String(message || '').trim().slice(0, 500);
  if (!text) return { error: 'Write the message first.' };
  const day = String(until || '').trim();
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) return { error: 'That end date isn\'t a date.' };
  const db = readDb();
  db.announcement = { message: text, until: day, closable: !!closable, updatedAt: new Date().toISOString() };
  writeDb(db);
  return { announcement: db.announcement };
}

function clear() {
  const db = readDb();
  const had = !!db.announcement;
  delete db.announcement;
  writeDb(db);
  return had;
}

module.exports = { get, current, set, clear };
