// Find the viewer: which Signed Tokens viewer's player a recording came
// from, by reading the invisible code (see public/watermark-code.js) from
// stills of it.
//
// The dashboard's Find the viewer page reads stills in the browser. The
// club site's server sends files instead (POST /api/viewing/:channelId/find),
// and they're read here: ffmpeg turns each picture, or a dozen moments of a
// clip, into a greyscale still at the size the browser would use. The files
// are deleted as soon as they've been read.

const { execFile } = require('child_process');
const fs = require('fs');
const watermark = require('./public/watermark-code');
const plays = require('./plays');
const signedTokens = require('./signedTokens');

const CLIP_FRAMES = 12;
const FFMPEG_TIMEOUT_MS = 60 * 1000;

// Every Signed Tokens viewer of the channel who watched between `from` and
// `to`, with their code and Stats rows.
function candidates({ account, channelId, from, to }) {
  const key = signedTokens.watermarkKey(account);
  const byViewer = new Map();
  plays.listPlays({ owner: account, channelId, from: from || undefined, to: to || undefined })
    .filter((p) => p.viewerId)
    .forEach((p) => {
      if (!byViewer.has(p.viewerId)) {
        byViewer.set(p.viewerId, { viewerId: p.viewerId, code: signedTokens.watermarkCode(account, channelId, p.viewerId, key), plays: [] });
      }
      byViewer.get(p.viewerId).plays.push({
        match: p.matchTitle || '', firstPlayAt: p.firstPlayAt, latestPlayAt: p.latestPlayAt,
        city: p.city || '', country: p.country || '', type: p.type || '',
      });
    });
  return Array.from(byViewer.values());
}

// What a file is, from its first bytes: { kind: 'image' | 'video', format }
// with ffmpeg's name for the format, or null. Only these are passed to
// ffmpeg, always with the format named, so it never guesses: a playlist or
// other format that points at further files or addresses is never opened.
function detect(file) {
  const head = Buffer.alloc(16);
  const fd = fs.openSync(file, 'r');
  let n;
  try {
    n = fs.readSync(fd, head, 0, 16, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (n < 12) return null;
  if (head.readUInt32BE(0) === 0x89504e47) return { kind: 'image', format: 'png_pipe' };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { kind: 'image', format: 'jpeg_pipe' };
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return { kind: 'image', format: 'webp_pipe' };
  if (head.readUInt32BE(0) === 0x1a45dfa3) return { kind: 'video', format: 'matroska' };
  if (['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(head.toString('latin1', 4, 8))) return { kind: 'video', format: 'mov' };
  return null;
}

// Searches queued from direct uploads (findUploads.js) read at the lowest
// priority, so they never take time from anything else.
let lowPriority = false;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: FFMPEG_TIMEOUT_MS }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
    if (lowPriority) {
      try { require('os').setPriority(child.pid, 19); } catch (err) { /* stays at normal priority */ }
    }
  });
}

// A binary PGM (P5, 8-bit) from ffmpeg, as { luma, width, height }.
function fromPgm(buf) {
  let at = 0;
  const fields = [];
  while (fields.length < 4) {
    while (at < buf.length && /\s/.test(String.fromCharCode(buf[at]))) at++;
    if (buf[at] === 0x23) { // a comment
      while (at < buf.length && buf[at] !== 0x0a) at++;
      continue;
    }
    const start = at;
    while (at < buf.length && !/\s/.test(String.fromCharCode(buf[at]))) at++;
    if (start === at) throw new Error('Not a picture');
    fields.push(buf.toString('latin1', start, at));
  }
  at++;
  const [magic, w, h, max] = fields;
  const width = Number(w), height = Number(h);
  if (magic !== 'P5' || Number(max) !== 255 || !width || !height || buf.length - at < width * height) throw new Error('Not a picture');
  const luma = new Float32Array(width * height);
  for (let i = 0; i < luma.length; i++) luma[i] = buf[at + i];
  return { luma, width, height };
}

// One moment of a file as a still, READ_WIDTH wide at most, as the browser
// would read it.
async function stillAt(file, format, seconds) {
  const args = ['-v', 'error', '-nostdin', '-protocol_whitelist', 'file'];
  if (seconds != null) args.push('-ss', seconds.toFixed(3));
  args.push('-f', format, '-i', `file:${file}`, '-frames:v', '1',
    '-vf', `scale='min(${watermark.READ_WIDTH},iw)':-2:flags=area,format=gray`,
    '-f', 'image2pipe', '-c:v', 'pgm', 'pipe:1');
  return fromPgm(await run('ffmpeg', args));
}

// How long a clip lasts, in seconds.
async function duration(file, format) {
  const out = (await run('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-f', format,
    '-show_entries', 'format=duration', '-of', 'json', `file:${file}`])).toString();
  const seconds = Number((JSON.parse(out).format || {}).duration);
  return isFinite(seconds) && seconds > 0 ? seconds : 0;
}

// Stills from uploaded files (multer's { path, originalname }): one from
// each picture, CLIP_FRAMES from across each clip. Returns { stills,
// unreadable } where unreadable lists the files ffmpeg couldn't open.
async function stillsFromFiles(files, { low = false } = {}) {
  lowPriority = low;
  try {
    return await readStills(files);
  } finally {
    lowPriority = false;
  }
}

async function readStills(files) {
  const stills = [];
  const unreadable = [];
  for (const f of files) {
    try {
      const type = detect(f.path);
      if (!type) throw new Error('Not a supported file');
      if (type.kind === 'image') {
        stills.push(await stillAt(f.path, type.format, null));
      } else {
        const seconds = await duration(f.path, type.format);
        if (!seconds) throw new Error('No video');
        let read = 0;
        for (let i = 0; i < CLIP_FRAMES; i++) {
          // A moment can fail (a damaged part, or past the last frame):
          // skip it and use the rest.
          try {
            stills.push(await stillAt(f.path, type.format, seconds * (0.04 + 0.92 * i / (CLIP_FRAMES - 1))));
            read++;
          } catch (err) { /* skipped */ }
        }
        if (!read) throw new Error('No frames');
      }
    } catch (err) {
      unreadable.push(f.originalname || 'file');
    }
  }
  // Stills of different sizes can't be from the same recording.
  const sizes = new Map();
  stills.forEach((s) => sizes.set(`${s.width}x${s.height}`, (sizes.get(`${s.width}x${s.height}`) || 0) + 1));
  const common = Array.from(sizes.entries()).sort((a, b) => b[1] - a[1])[0];
  return { stills: common ? stills.filter((s) => `${s.width}x${s.height}` === common[0]) : [], unreadable };
}

// Scores every candidate against the stills, best first.
function rank(stills, viewers) {
  const prepared = watermark.prepare(stills);
  return viewers
    .map((v) => ({ viewer: v.viewerId, score: watermark.score(prepared, v.code) }))
    .sort((a, b) => b.score - a.score);
}

function removeFiles(files) {
  (files || []).forEach((f) => {
    try {
      fs.rmSync(f.path, { force: true });
    } catch (err) {
      console.error('[find] Could not delete an upload:', err.message);
    }
  });
}

// from/to: a date (from midnight, to the end of the day, UTC) or a full
// ISO 8601 time; to defaults to now, from to DAYS_DEFAULT before it.
// Returns { from, to } or an error message.
const DAYS_DEFAULT = 14;
const DAYS_MAX = 366;
function searchDates(input) {
  const read = (value, endOfDay) => {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') return NaN;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
    return Date.parse(day ? `${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z` : value);
  };
  let to = read(input.to, true);
  let from = read(input.from, false);
  if (Number.isNaN(to) || Number.isNaN(from)) return 'from and to must be dates (YYYY-MM-DD) or ISO 8601 times.';
  if (to == null) to = Date.now();
  if (from == null) from = to - DAYS_DEFAULT * 86400000;
  if (from > to) return 'from must be before to.';
  if (to - from > DAYS_MAX * 86400000) return `from and to can be at most ${DAYS_MAX} days apart.`;
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

// The reply to a search, from the stills read (POST /find, and a queued
// search's result).
function searchReply({ account, channel, dates, stills, unreadable }) {
  const viewers = candidates({ account, channelId: channel.id, from: dates.from, to: dates.to });
  const reply = {
    from: dates.from,
    to: dates.to,
    invisible_code_on: Boolean(channel.watermarkCode),
    stills: stills.length,
    unreadable,
    checked: viewers.length,
  };
  if (!viewers.length) return Object.assign(reply, { result: 'no_viewers', viewer: null, score: null, next_score: null, closest: [] });
  const ranked = rank(stills, viewers);
  const best = ranked[0];
  const next = ranked[1] ? ranked[1].score : null;
  const result = watermark.verdict(best.score, next || 0);
  const round = (n) => (n == null ? null : Math.round(n * 10) / 10);
  return Object.assign(reply, {
    result,
    viewer: result === 'not_found' ? null : best.viewer,
    score: round(best.score),
    next_score: round(next),
    closest: ranked.slice(0, 5).map((r) => ({ viewer: r.viewer, score: round(r.score) })),
  });
}

module.exports = { candidates, detect, stillsFromFiles, rank, removeFiles, searchDates, searchReply, CLIP_FRAMES };
