// Lines up the main stream and the smaller version (lowVersion.js) for the
// player, so moving between them neither skips nor repeats a moment.
//
// The two come from the encoder as two separate RTMP connections, and each
// one's timestamps start from zero when it connects, so the same moment has
// different timestamps in each (20 seconds apart if the second output was
// started 20 seconds later). This works out, for each version, which clock
// time its timestamps stand for, and marks every piece in both playlists
// with the clock time it starts at (#EXT-X-PROGRAM-DATE-TIME). hls.js then
// matches pieces across versions by that time.
//
// How: while a smaller version is arriving, both playlists are read from
// the RTMP server every POLL_MS. A piece appears in its playlist as soon as
// the next keyframe arrives, so the clock time it first appears, less its
// end timestamp, gives that version's offset (plus a little delay, which is
// about the same for both since they leave the same encoder together). The
// smallest of the first SAMPLES pieces is used, then kept for the rest of
// that connection so the times stay steady. Each piece's own timestamp is
// read from its first few kilobytes.
//
// Nothing is added until both versions have their offset, and only to the
// two playlists offered together (main.m3u8 and low/index.m3u8).

const lowVersion = require('./lowVersion');
const { readDb } = require('./db');

const HLS_BASE = `${process.env.HLS_INTERNAL_URL || 'http://rtmp:8080'}/hls`;
const POLL_MS = 200;
const SAMPLES = 6;
const HEAD_BYTES = 16 * 1024;
const PTS_WRAP_S = 2 ** 33 / 90000;
const FORGET_MS = 2 * 60 * 1000;

// stream key -> { segs: Map(uri -> { pts, dur, pdt }), offset, samples, lastPts, primed, seenAt }
const streams = new Map();

// The first video timestamp in an MPEG-TS piece, in seconds, or null.
function firstVideoPts(buf) {
  let pmtPid = null;
  let videoPid = null;
  for (let i = 0; i + 188 <= buf.length; i += 188) {
    if (buf[i] !== 0x47) return null;
    const pid = ((buf[i + 1] & 0x1f) << 8) | buf[i + 2];
    const start = (buf[i + 1] & 0x40) !== 0;
    const adaptation = (buf[i + 3] >> 4) & 0x3;
    let p = i + 4;
    if (adaptation === 2) continue;
    if (adaptation === 3) p += 1 + buf[p];
    if (p >= i + 188 || !start) continue;
    if (pid === 0) {
      p += 1 + buf[p]; // pointer field
      // PAT: the first programme's PMT.
      const sectionEnd = p + 3 + (((buf[p + 1] & 0x0f) << 8) | buf[p + 2]);
      for (let q = p + 8; q + 4 <= Math.min(sectionEnd - 4, i + 188); q += 4) {
        const programme = (buf[q] << 8) | buf[q + 1];
        if (programme !== 0) { pmtPid = ((buf[q + 2] & 0x1f) << 8) | buf[q + 3]; break; }
      }
    } else if (pid === pmtPid) {
      p += 1 + buf[p];
      const sectionEnd = Math.min(p + 3 + (((buf[p + 1] & 0x0f) << 8) | buf[p + 2]) - 4, i + 188);
      let q = p + 12 + (((buf[p + 10] & 0x0f) << 8) | buf[p + 11]);
      while (q + 5 <= sectionEnd) {
        const type = buf[q];
        const esPid = ((buf[q + 1] & 0x1f) << 8) | buf[q + 2];
        if (type === 0x1b || type === 0x24) { videoPid = esPid; break; }
        q += 5 + (((buf[q + 3] & 0x0f) << 8) | buf[q + 4]);
      }
    } else if (pid === videoPid) {
      if (buf[p] !== 0 || buf[p + 1] !== 0 || buf[p + 2] !== 1 || !(buf[p + 7] & 0x80)) return null;
      const b = buf.subarray(p + 9, p + 14);
      const pts = (b[0] & 0x0e) * 536870912 + b[1] * 4194304 + (b[2] & 0xfe) * 16384 + b[3] * 128 + (b[4] >> 1);
      return pts / 90000;
    }
  }
  return null;
}

// [{ uri, dur }] from a media playlist.
function pieces(text) {
  const out = [];
  let dur = null;
  text.split('\n').forEach((line) => {
    const t = line.trim();
    if (t.startsWith('#EXTINF:')) dur = parseFloat(t.slice(8));
    else if (t && !t.startsWith('#')) { out.push({ uri: t, dur }); dur = null; }
  });
  return out;
}

async function poll(key) {
  const s = streams.get(key) || { segs: new Map(), offset: null, samples: 0, best: Infinity, lastPts: null, primed: false };
  streams.set(key, s);
  s.seenAt = Date.now();
  const r = await fetch(`${HLS_BASE}/${key}/index.m3u8`);
  if (!r.ok) return;
  const now = Date.now();
  const list = pieces(await r.text());
  for (const piece of list) {
    if (s.segs.has(piece.uri)) continue;
    const head = await fetch(`${HLS_BASE}/${key}/${piece.uri}`, { headers: { Range: `bytes=0-${HEAD_BYTES - 1}` } });
    if (!head.ok) continue;
    let pts = firstVideoPts(Buffer.from(await head.arrayBuffer()));
    if (pts == null || !Number.isFinite(piece.dur)) { s.segs.set(piece.uri, { pts: null }); continue; }
    if (s.lastPts != null) {
      if (pts < s.lastPts - PTS_WRAP_S / 2) pts += PTS_WRAP_S; // the 26-hour wrap
      else if (pts < s.lastPts - 1) { s.offset = null; s.samples = 0; s.best = Infinity; } // reconnected
    }
    s.lastPts = pts;
    const seg = { pts, dur: piece.dur, pdt: null };
    s.segs.set(piece.uri, seg);
    // Pieces already there when this started say nothing about when they arrived.
    if (s.primed && s.offset == null) {
      s.best = Math.min(s.best, now - (pts + piece.dur) * 1000);
      s.samples += 1;
      if (s.samples >= SAMPLES) s.offset = s.best;
    }
  }
  s.primed = true;
  // Forget pieces gone from the playlist.
  const current = new Set(list.map((p) => p.uri));
  for (const uri of s.segs.keys()) if (!current.has(uri)) s.segs.delete(uri);
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const db = readDb();
    const keys = [];
    Object.values(db.channels || {}).forEach((c) => {
      if (c.lowVersion === true && lowVersion.isArriving(c.id) && c.streamKey) keys.push(c.streamKey, c.streamKey + lowVersion.SUFFIX);
    });
    await Promise.all(keys.map((k) => poll(k).catch(() => {})));
    const nowMs = Date.now();
    for (const [k, s] of streams) if (nowMs - s.seenAt > FORGET_MS) streams.delete(k);
  } finally {
    busy = false;
  }
}

// Whether both versions of the channel have their offset: until then the
// two aren't offered together (routes/hlsProxy.js).
function ready(channel) {
  const main = streams.get(channel.streamKey);
  const low = streams.get(channel.streamKey + lowVersion.SUFFIX);
  return Boolean(main && low && main.offset != null && low.offset != null);
}

// The clock time a piece of `key` starts at, as ISO 8601, or null. Only
// once both versions of the channel have their offset.
function pieceTime(channel, key, uri) {
  const s = streams.get(key);
  const seg = s && s.segs.get(uri);
  if (!seg || seg.pts == null) return null;
  if (seg.pdt == null) {
    if (!ready(channel)) return null;
    seg.pdt = s.offset + seg.pts * 1000;
  }
  return new Date(seg.pdt).toISOString();
}

// The smaller version's playlist with its discontinuity numbers moved well
// away from the main stream's, so the two never share one.
const DISCONTINUITY_BASE = 1000000;
function ownDiscontinuities(text) {
  const tag = '#EXT-X-DISCONTINUITY-SEQUENCE:';
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith(tag));
  if (at !== -1) {
    lines[at] = tag + (DISCONTINUITY_BASE + (parseInt(lines[at].slice(tag.length), 10) || 0));
  } else {
    const head = lines.findIndex((l) => l.trim() === '#EXTM3U');
    lines.splice(head + 1, 0, tag + DISCONTINUITY_BASE);
  }
  return lines.join('\n');
}

let timer = null;
function start() {
  if (timer) return;
  timer = setInterval(() => tick().catch(() => {}), POLL_MS);
  timer.unref();
}

module.exports = { start, ready, pieceTime, ownDiscontinuities, firstVideoPts, tick };
