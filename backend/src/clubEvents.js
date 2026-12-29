// Signed Tokens: live events, sent to the club site's server.
//
// The account's "Send events to" address (Signed Tokens → Manage → Club
// site) gets a POST for each change streamWatch.js sees, as JSON:
//   { id, type, channel, at, problem, status }
// signed with the account's signing secret:
//   RWP-Signature: t=<Unix seconds>,v1=<hex HMAC-SHA256 of "rwp-event.<t>.<body>">
// with a second v1 for the previous secret while it still works (24 hours
// after a new one is made, unless stopped sooner).
//
// Delivery: any 2xx within TIMEOUT_MS. Otherwise tried again after RETRY_S,
// then given up. Events for one account go in order: the next waits until
// the one before is delivered or given up. The queue is kept in
// data/club-events.json, so waiting events survive a restart.
//
// The address must be https and lead only to public addresses: it's
// looked up again on every try, and the request goes to the address that
// was checked (so a name can't be pointed somewhere private in between).
// Redirects aren't followed. The address (which may hold a key in its
// query string), the secret and the signature are never logged.

const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const { readDb, DATA_DIR } = require('./db');

const FILE = path.join(DATA_DIR, 'club-events.json');
const TIMEOUT_MS = 10 * 1000;
const RETRY_S = [5, 15, 60, 5 * 60, 15 * 60];
const LOG_LENGTH = 20;
const MAX_URL_LENGTH = 500;
const PREVIOUS_SECRET_OK = (s) => s.previousSecret && s.previousSecretUntil && Date.parse(s.previousSecretUntil) > Date.now();

let store = null; // { queue: [event], log: { account: [entry] } }

function load() {
  if (store) return store;
  try {
    store = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    store = { queue: [], log: {} };
  }
  store.queue = store.queue || [];
  store.log = store.log || {};
  return store;
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(store));
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    console.error('[events] Saving the queue failed:', err.message);
  }
}

function settingsOf(account) {
  return ((readDb().tokenSettings || {})[account]) || {};
}

// Automated tests only (NODE_ENV=test): a stand-in club site on this
// machine, over plain http. Ignored anywhere else.
const TEST_LOCAL = process.env.NODE_ENV === 'test' && process.env.RWP_EVENTS_ALLOW_LOCAL === '1';

// ---- The address ----

// The address as typed, checked for shape. Returns an error message or null.
function addressProblem(url) {
  if (url.length > MAX_URL_LENGTH) return `The events address can be up to ${MAX_URL_LENGTH} characters.`;
  let u;
  try {
    u = new URL(url);
  } catch (err) {
    return 'That isn\'t a web address.';
  }
  if (u.protocol !== 'https:' && !(TEST_LOCAL && u.protocol === 'http:')) return 'The events address must start with https://';
  if (u.username || u.password) return 'The events address can\'t have a username or password in it.';
  if (u.hash) return 'The events address can\'t have a # part.';
  return null;
}

// How it's shown back: the query string, which may hold a key, hidden.
function shown(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}${u.search ? '?…' : ''}`;
  } catch (err) {
    return '';
  }
}

const blocked = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv4'));
[
  // IPv4-mapped addresses (::ffff:a.b.c.d) are checked as IPv4 in isPublic:
  // listing ::ffff:0:0/96 here would block every IPv4 address.
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
].forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv6'));

function isPublic(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPublic(mapped[1]);
  if (/^::ffff:/i.test(address)) return false; // the hex form of the same
  const family = net.isIP(address);
  if (!family) return false;
  return !blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

// The address's host looked up now: { address, family } of a public
// address to send to, or { error }. Every address it gives must be public.
async function resolvePublic(url) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  let list;
  if (net.isIP(host)) {
    list = [{ address: host, family: net.isIP(host) }];
  } else {
    try {
      list = await dns.lookup(host, { all: true, verbatim: true });
    } catch (err) {
      return { error: 'its name couldn\'t be looked up' };
    }
  }
  if (!list.length) return { error: 'its name couldn\'t be looked up' };
  if (!TEST_LOCAL && list.some((a) => !isPublic(a.address))) return { error: 'it leads to a private or local network' };
  return list[0];
}

// ---- Signing ----

function signatureHeader(account, body, tSeconds) {
  const s = settingsOf(account);
  const secrets = [s.secret, PREVIOUS_SECRET_OK(s) ? s.previousSecret : null].filter(Boolean);
  const parts = secrets.map((secret) => `v1=${crypto.createHmac('sha256', secret).update(`rwp-event.${tSeconds}.${body}`).digest('hex')}`);
  return `t=${tSeconds},${parts.join(',')}`;
}

// ---- One try ----

// { ok, status } or { ok: false, error }.
async function deliver(account, body) {
  const s = settingsOf(account);
  const url = s.eventsUrl;
  if (!url) return { ok: false, error: 'no events address' };
  const target = await resolvePublic(url);
  if (target.error) return { ok: false, error: `refused: ${target.error}` };
  if (!s.secret) return { ok: false, error: 'no signing secret' };
  const u = new URL(url);
  const t = Math.floor(Date.now() / 1000);
  const client = TEST_LOCAL && u.protocol === 'http:' ? require('http') : https;
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const req = client.request({
      method: 'POST',
      host: u.hostname.replace(/^\[|\]$/g, ''),
      servername: net.isIP(u.hostname) ? undefined : u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: `${u.pathname}${u.search}`,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'RWP-Signature': signatureHeader(account, body, t),
        'User-Agent': 'RTMP-Web-Player-Events/1',
      },
      // Only the address that was checked above.
      lookup: (hostname, options, cb) => (options && options.all
        ? cb(null, [{ address: target.address, family: target.family }])
        : cb(null, target.address, target.family)),
    }, (res) => {
      res.resume(); // the reply's body isn't needed
      res.on('end', () => {});
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      done({ ok, status: res.statusCode });
    });
    const timer = setTimeout(() => {
      req.destroy();
      done({ ok: false, error: 'no reply within 10 seconds' });
    }, TIMEOUT_MS);
    req.on('error', (err) => done({ ok: false, error: /certificate|SSL|TLS/i.test(err.message) ? 'its https certificate isn\'t valid' : 'couldn\'t connect' }));
    req.end(body);
  });
}

function resultText(r) {
  return r.status != null ? String(r.status) : r.error;
}

// ---- The queue ----

function newId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(16);
  return `evt_${Array.from(bytes, (b) => chars[b % chars.length]).join('')}`;
}

function logEntry(account, entry) {
  const list = store.log[account] || (store.log[account] = []);
  list.unshift(entry);
  if (list.length > LOG_LENGTH) list.length = LOG_LENGTH;
}

function updateLog(account, id, changes) {
  const entry = (store.log[account] || []).find((e) => e.id === id);
  if (entry) Object.assign(entry, changes);
}

// streamWatch.js: an event for the club site, if the account has an events
// address. The body is made now and kept, so every try sends the same.
function queue(channel, { type, at, problem = null, status }) {
  const account = channel.owner;
  if (!settingsOf(account).eventsUrl) return null;
  load();
  const id = newId();
  const body = JSON.stringify({ id, type, channel: channel.id, at, problem, status });
  const nowIso = new Date().toISOString();
  store.queue.push({ id, account, type, body, tries: 0, nextAt: Date.now(), createdAt: nowIso });
  logEntry(account, { id, type, problem, at: nowIso, state: 'waiting', tries: 0, result: null });
  persist();
  setImmediate(pump);
  return id;
}

const sending = new Set(); // accounts with a try under way

async function pump() {
  load();
  const now = Date.now();
  const heads = new Map();
  store.queue.forEach((e) => { if (!heads.has(e.account)) heads.set(e.account, e); });
  heads.forEach((e, account) => {
    if (sending.has(account) || e.nextAt > now) return;
    sending.add(account);
    attempt(e).finally(() => {
      sending.delete(account);
      setImmediate(pump);
    });
  });
}

async function attempt(e) {
  let r;
  try {
    r = await deliver(e.account, e.body);
  } catch (err) {
    r = { ok: false, error: 'couldn\'t connect' };
  }
  e.tries += 1;
  const gone = !settingsOf(e.account).eventsUrl;
  if (r.ok || gone || e.tries > RETRY_S.length) {
    store.queue = store.queue.filter((q) => q !== e);
    updateLog(e.account, e.id, { state: r.ok ? 'delivered' : 'failed', tries: e.tries, result: resultText(r) });
    if (!r.ok) console.error(`[events] Gave up on a ${e.type} event after ${e.tries} tries (${resultText(r)}).`);
  } else {
    e.nextAt = Date.now() + RETRY_S[e.tries - 1] * 1000;
    updateLog(e.account, e.id, { state: 'waiting', tries: e.tries, result: resultText(r) });
  }
  persist();
}

// ---- The dashboard ----

// "Send a test event": sent now, once, outside the queue. Returns the
// result to show: { ok, status } or { ok: false, error }.
async function sendTest(account, statusOf) {
  load();
  const db = readDb();
  const channel = Object.values(db.channels || {}).find((c) => c.owner === account && c.websiteMode === 'tokens') || null;
  const id = newId();
  const body = JSON.stringify({
    id, type: 'test', channel: channel ? channel.id : null, at: new Date().toISOString(), problem: null,
    status: channel ? statusOf(channel) : null,
  });
  const r = await deliver(account, body);
  logEntry(account, { id, type: 'test', at: new Date().toISOString(), state: r.ok ? 'delivered' : 'failed', tries: 1, result: resultText(r) });
  persist();
  return r;
}

function recent(account) {
  load();
  return (store.log[account] || []).map((e) => ({ type: e.type, problem: e.problem || null, at: e.at, state: e.state, tries: e.tries, result: e.result }));
}

// The address was changed or removed: events still waiting for the old
// one aren't sent to the new one.
function addressChanged(account) {
  load();
  store.queue.filter((e) => e.account === account).forEach((e) => {
    updateLog(account, e.id, { state: 'failed', result: 'events address changed' });
  });
  store.queue = store.queue.filter((e) => e.account !== account);
  persist();
}

let timer = null;
function startSending() {
  if (timer) return;
  timer = setInterval(pump, 1000);
  timer.unref();
}

module.exports = {
  queue, sendTest, recent, addressChanged, addressProblem, resolvePublic, shown, isPublic,
  signatureHeader, startSending, RETRY_S, TIMEOUT_MS,
};
