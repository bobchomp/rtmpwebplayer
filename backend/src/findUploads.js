// Signed Tokens: Find the viewer with clips sent straight from the admin's
// browser to this app, on its upload address (UPLOAD_HOST, which skips
// Cloudflare and its 100 MB limit). The club site's server makes an upload
// token for each search and collects the answer afterwards.
//
//   POST /api/viewing/:channelId/find/uploads   upload token; on the upload
//                                               address only; 202 { search_id }
//   GET  /api/viewing/:channelId/find/:id       stats token; { status, result, error }
//
// The upload token (HS256, the signing secret):
//   { scope: "find:upload", ch, jti, iat, exp, from?, to? }
// at most 15 minutes long, checked when the upload starts. Each jti can be
// used for one accepted upload; one that fails partway can be tried again
// with the same token until it runs out.
//
// Before reading anything: the allowed domain (CORS), the channel, the
// token, the 20 searches an hour, free disk space and the uploads at once.
// While reading: at most UPLOAD_MAX_FILES files, FILE_MAX_BYTES each and
// UPLOAD_MAX_BYTES in all, and STALL_MS without any data ends it.
//
// Searches never affect a live stream: they wait (queued) while any channel
// is live or its encoder is connected, then run one at a time at the
// lowest priority. A result is kept for RESULT_KEEP_MS after the search
// finishes; files waiting longer than QUEUED_MAX_MS are deleted and the
// search marked failed. A search that was reading when the app stopped is
// marked failed. Kept in data/find-searches.json, the files in
// data/find-uploads/<search id>/.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { readDb, DATA_DIR } = require('./db');
const findViewer = require('./findViewer');

const FILE = path.join(DATA_DIR, 'find-searches.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'find-uploads');
const UPLOAD_MAX_FILES = 12;
const FILE_MAX_BYTES = 200 * 1024 * 1024;
const UPLOAD_MAX_BYTES = 500 * 1024 * 1024;
// The multipart wrapping round the files.
const UPLOAD_OVERHEAD_BYTES = 1024 * 1024;
const UPLOADS_AT_ONCE = 2;
// Automated tests only (NODE_ENV=test) can shorten the stall time and
// change the spare disk space needed.
const TEST = process.env.NODE_ENV === 'test';
const STALL_MS = (TEST && Number(process.env.RWP_UPLOAD_STALL_MS)) || 30 * 1000;
// Free space needed besides the upload itself.
const DISK_SPARE_BYTES = (TEST && Number(process.env.RWP_UPLOAD_SPARE_BYTES)) || 1024 * 1024 * 1024;
const RESULT_KEEP_MS = 60 * 60 * 1000;
const QUEUED_MAX_MS = 24 * 60 * 60 * 1000;
const UPLOAD_TOKEN_MAX_LIFE_S = 15 * 60;
const CLOCK_LEEWAY_S = 60;
const FIND_PER_HOUR = 20;

// ---- The 20 searches an hour, shared with POST /find ----

const findRate = new Map(); // account -> { windowStart, count }

// Counts one search; true if that's over the limit.
function overFindLimit(account) {
  const now = Date.now();
  const r = findRate.get(account);
  if (!r || now - r.windowStart >= 60 * 60 * 1000) {
    findRate.set(account, { windowStart: now, count: 1 });
    return false;
  }
  r.count += 1;
  return r.count > FIND_PER_HOUR;
}

// An upload that failed partway: its search isn't counted after all.
function uncount(account) {
  const r = findRate.get(account);
  if (r && r.count > 0) r.count -= 1;
}

// ---- Stored searches ----

let store = null; // { searches: { id: search }, usedJti: { "account|jti": exp seconds } }

function load() {
  if (store) return store;
  try {
    store = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    store = {};
  }
  store.searches = store.searches || {};
  store.usedJti = store.usedJti || {};
  // Reading when the app stopped: failed, not left reading.
  Object.values(store.searches).forEach((s) => {
    if (s.status === 'reading') finish(s, 'failed', null, 'other');
  });
  persist();
  return store;
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(`${FILE}.tmp`, JSON.stringify(store));
    fs.renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    console.error('[find uploads] Saving failed:', err.message);
  }
}

function removeDir(id) {
  try {
    fs.rmSync(path.join(UPLOAD_DIR, id), { recursive: true, force: true });
  } catch (err) {
    console.error('[find uploads] Could not delete an upload:', err.message);
  }
}

function finish(s, status, result, error) {
  s.status = status;
  s.result = result;
  s.error = error;
  s.finishedAt = new Date().toISOString();
  delete s.files;
  removeDir(s.id);
}

function newSearchId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return `find_${Array.from(crypto.randomBytes(12), (b) => chars[b % chars.length]).join('')}`;
}

// ---- The upload token ----

function decodePart(part) {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch (err) {
    return null;
  }
}

// { ok: true, jti, dates } or { ok: false, error } for the channel's owner.
function verifyUploadToken(token, channel) {
  const bad = { ok: false, error: 'A valid upload token is needed.' };
  if (typeof token !== 'string' || !token || token.length > 4096) return bad;
  const parts = token.split('.');
  if (parts.length !== 3) return bad;
  const header = decodePart(parts[0]);
  if (!header || header.alg !== 'HS256') return bad;
  const s = ((readDb().tokenSettings || {})[channel.owner]) || {};
  const previousOk = s.previousSecret && s.previousSecretUntil && Date.parse(s.previousSecretUntil) > Date.now();
  const secrets = [s.secret, previousOk ? s.previousSecret : null].filter(Boolean);
  let given;
  try {
    given = Buffer.from(parts[2], 'base64url');
  } catch (err) {
    return bad;
  }
  const signed = secrets.some((secret) => {
    const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
  if (!signed) return bad;
  const claims = decodePart(parts[1]);
  // Only an upload token: never a player token or a stats token.
  if (!claims || typeof claims !== 'object' || claims.scope !== 'find:upload') return bad;
  const { ch, jti, iat, exp } = claims;
  if (ch !== channel.id) return bad;
  if (typeof jti !== 'string' || !jti.trim() || jti.length > 100) return bad;
  if (!Number.isFinite(iat) || !Number.isFinite(exp) || exp <= iat || exp - iat > UPLOAD_TOKEN_MAX_LIFE_S) return bad;
  const now = Date.now() / 1000;
  if (iat > now + CLOCK_LEEWAY_S || exp < now) return { ok: false, error: 'The upload token has run out. Make a new one.' };
  // from and to come from the token only, never the address.
  const dates = findViewer.searchDates({ from: claims.from, to: claims.to });
  if (typeof dates === 'string') return { ok: false, status: 400, error: dates };
  return { ok: true, jti: jti.trim(), exp, dates };
}

// ---- Free space ----

function freeBytes() {
  try {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const st = fs.statfsSync(UPLOAD_DIR);
    return st.bavail * st.bsize;
  } catch (err) {
    return 0;
  }
}

// ---- POST /api/viewing/:channelId/find/uploads ----

let uploading = 0;
const jtiInFlight = new Set();

// The club site's allowed domains: CORS for those only, on every reply.
function corsOrigin(req, channel) {
  const origin = req.headers.origin;
  if (!origin) return { allowed: true, origin: null }; // not from a browser
  const domains = ((readDb().tokenSettings || {})[channel.owner] || {}).domains || [];
  const m = /^https:\/\/([^/:]+)$/.exec(origin);
  return { allowed: Boolean(m && domains.includes(m[1].toLowerCase())), origin };
}

function setCors(res, origin) {
  if (!origin) return;
  res.set('Access-Control-Allow-Origin', origin);
  res.set('Access-Control-Expose-Headers', 'Retry-After');
  res.vary('Origin');
}

function channelFor(req) {
  const channel = readDb().channels[req.params.channelId];
  return channel && channel.websiteMode === 'tokens' ? channel : null;
}

function preflight(req, res) {
  res.set('Cache-Control', 'no-store');
  const channel = channelFor(req);
  if (!channel) return res.status(404).end();
  const cors = corsOrigin(req, channel);
  if (!cors.allowed) return res.status(403).end();
  setCors(res, cors.origin);
  res.set('Access-Control-Allow-Methods', 'POST');
  res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.set('Access-Control-Max-Age', '600');
  res.status(204).end();
}

function upload(req, res) {
  load();
  res.set('Cache-Control', 'no-store');
  // A refusal closes the connection, so the browser stops sending the files.
  const refuse = (status, body) => {
    res.set('Connection', 'close');
    return res.status(status).json(body);
  };
  const channel = channelFor(req);
  if (!channel) return refuse(404, { error: 'Channel not found.' });
  const cors = corsOrigin(req, channel);
  if (!cors.allowed) return refuse(403, { error: 'Uploads are only accepted from the club site\'s own domains.' });
  setCors(res, cors.origin);

  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  const check = verifyUploadToken(m ? m[1] : '', channel);
  if (!check.ok) return refuse(check.status || 401, { error: check.error });
  const jtiKey = `${channel.owner}|${check.jti}`;
  if (store.usedJti[jtiKey]) return refuse(401, { error: 'This upload token has already been used. Make a new one.' });
  if (jtiInFlight.has(jtiKey)) return refuse(401, { error: 'This upload token is already being used for an upload.' });

  const length = Number(req.headers['content-length']);
  if (Number.isFinite(length) && length > UPLOAD_MAX_BYTES + UPLOAD_OVERHEAD_BYTES) {
    return refuse(413, { error: 'A search can be up to 500 MB in all, and 200 MB a file.' });
  }
  if (overFindLimit(channel.owner)) {
    res.set('Retry-After', '3600');
    return refuse(429, { error: `Up to ${FIND_PER_HOUR} searches an hour. Try again later.` });
  }
  const needed = (Number.isFinite(length) ? length : UPLOAD_MAX_BYTES) + DISK_SPARE_BYTES;
  if (freeBytes() < needed) {
    uncount(channel.owner);
    res.set('Retry-After', '3600');
    return refuse(503, { error: 'The server is low on disk space, so it can\'t take uploads right now. Try again later.' });
  }
  if (uploading >= UPLOADS_AT_ONCE) {
    uncount(channel.owner);
    res.set('Retry-After', '30');
    return refuse(503, { error: 'Busy receiving other uploads. Try again in 30 seconds.' });
  }

  uploading += 1;
  jtiInFlight.add(jtiKey);
  const id = newSearchId();
  const dir = path.join(UPLOAD_DIR, id);
  let ended = false;
  let accepted = false;
  let total = 0;
  let stallTimer = null;
  const end = () => {
    if (ended) return;
    ended = true;
    uploading -= 1;
    jtiInFlight.delete(jtiKey);
    clearTimeout(stallTimer);
    if (!accepted) {
      uncount(channel.owner);
      removeDir(id);
    }
  };
  const fail = (status, error) => {
    if (!res.headersSent) {
      // Closes the connection once the reply is out: the rest of the body
      // isn't read, and the files already started are removed.
      res.set('Connection', 'close');
      res.status(status).json({ error });
    }
    end();
    setTimeout(() => req.destroy(), 1000).unref();
  };
  const stalled = () => {
    end();
    req.destroy();
  };
  stallTimer = setTimeout(stalled, STALL_MS);
  req.on('data', (chunk) => {
    total += chunk.length;
    clearTimeout(stallTimer);
    stallTimer = setTimeout(stalled, STALL_MS);
    if (total > UPLOAD_MAX_BYTES + UPLOAD_OVERHEAD_BYTES) fail(413, 'A search can be up to 500 MB in all, and 200 MB a file.');
  });
  // The browser gave up, or the connection was lost, before the reply.
  res.on('close', () => { if (!res.writableFinished && !accepted) end(); });

  const receive = multer({
    storage: multer.diskStorage({
      destination: (r, file, cb) => fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir)),
    }),
    limits: { files: UPLOAD_MAX_FILES, fileSize: FILE_MAX_BYTES, fields: 10, fieldSize: 1024 },
  }).array('files', UPLOAD_MAX_FILES);

  receive(req, res, (err) => {
    if (ended) return;
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return fail(413, 'Each file can be up to 200 MB.');
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return fail(400, `Send up to ${UPLOAD_MAX_FILES} files, as multipart form data, each in a field named files.`);
      }
      return fail(400, 'The upload couldn\'t be read. Send multipart form data with the files in a field named files.');
    }
    const files = (req.files || []).map((f) => ({ path: f.path, originalname: f.originalname, size: f.size }));
    if (!files.length) return fail(400, 'Send at least one picture or clip, in a field named files.');
    accepted = true;
    store.usedJti[jtiKey] = check.exp;
    store.searches[id] = {
      id, account: channel.owner, channelId: channel.id, from: check.dates.from, to: check.dates.to,
      status: 'queued', createdAt: new Date().toISOString(), files,
    };
    persist();
    end();
    res.status(202).json({ search_id: id });
    setImmediate(runQueue);
  });
}

// ---- GET /api/viewing/:channelId/find/:id (stats token) ----

function result(account, channelId, id) {
  load();
  const s = store.searches[id];
  if (!s || s.account !== account || s.channelId !== channelId) return null;
  return { status: s.status, result: s.status === 'done' ? s.result : null, error: s.status === 'failed' ? s.error : null };
}

// ---- Running the queue ----

let running = false;

function anythingLive(db) {
  return Object.values(db.channels || {}).some((c) => c.isLive || c.publishing);
}

function waitUntilNothingLive() {
  return new Promise((resolve) => {
    const check = () => (anythingLive(readDb()) ? setTimeout(check, 10 * 1000) : resolve());
    check();
  });
}

async function runQueue() {
  load();
  const nowMs = Date.now();
  let changed = false;
  Object.values(store.searches).forEach((s) => {
    if (s.status === 'queued' && nowMs - Date.parse(s.createdAt) > QUEUED_MAX_MS) {
      finish(s, 'failed', null, 'expired');
      changed = true;
    }
    if ((s.status === 'done' || s.status === 'failed') && nowMs - Date.parse(s.finishedAt) > RESULT_KEEP_MS) {
      delete store.searches[s.id];
      changed = true;
    }
  });
  Object.entries(store.usedJti).forEach(([k, exp]) => {
    if (exp * 1000 < nowMs - CLOCK_LEEWAY_S * 1000) { delete store.usedJti[k]; changed = true; }
  });
  if (changed) persist();

  if (running) return;
  const db = readDb();
  if (anythingLive(db)) return;
  const next = Object.values(store.searches)
    .filter((s) => s.status === 'queued')
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))[0];
  if (!next) return;

  running = true;
  next.status = 'reading';
  next.startedAt = new Date().toISOString();
  persist();
  try {
    const channel = db.channels[next.channelId];
    if (!channel) {
      finish(next, 'failed', null, 'other');
      return;
    }
    const { stills, unreadable } = await findViewer.stillsFromFiles(next.files, { low: true });
    if (!stills.length) {
      finish(next, 'failed', null, 'unreadable');
      return;
    }
    // Matching runs in this process: never while something is live.
    await waitUntilNothingLive();
    const reply = findViewer.searchReply({ account: next.account, channel, dates: { from: next.from, to: next.to }, stills, unreadable });
    finish(next, 'done', reply, null);
  } catch (err) {
    console.error('[find uploads] A search failed:', err.message);
    finish(next, 'failed', null, 'other');
  } finally {
    running = false;
    persist();
    setImmediate(runQueue);
  }
}

let timer = null;
function startQueue() {
  if (timer) return;
  load();
  timer = setInterval(() => runQueue().catch((err) => console.error('[find uploads]', err.message)), 10 * 1000);
  timer.unref();
  setImmediate(runQueue);
}

module.exports = {
  upload, preflight, result, startQueue, runQueue, overFindLimit, verifyUploadToken,
  FILE_MAX_BYTES, UPLOAD_MAX_BYTES, UPLOAD_MAX_FILES, STALL_MS, RESULT_KEEP_MS, QUEUED_MAX_MS,
};
