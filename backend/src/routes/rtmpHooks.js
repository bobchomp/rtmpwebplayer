const express = require('express');
const { readDb, writeDb } = require('../db');
const { secretMatches } = require('../safeCompare');
const streamSessions = require('../streamSessions');
const { PLATFORMS, beginOutput, endOutput } = require('../liveOutputs');
const { audioOn } = require('../embedSecurity');

const viewing = require('../viewing');
const lowVersion = require('../lowVersion');
const streamWatch = require('../streamWatch');
const router = express.Router();

// These webhooks are only ever called by the rtmp container over the
// internal Docker network; Caddy also refuses /api/rtmp/* from outside.
function checkSecret(req, res) {
  if (!secretMatches(req.query.secret, process.env.WEBHOOK_SECRET)) {
    res.status(403).send('Forbidden');
    return false;
  }
  return true;
}

function findChannelByKey(db, streamKey) {
  return Object.values(db.channels).find((c) => c.streamKey === streamKey);
}

// A brand-new RTMP connection is accepted (and the encoder needs the ack)
// well before nginx has actually written a usable HLS segment - especially
// with a CDN in front, where the very first requests can take a few extra
// seconds to settle. Waiting this long before flipping isLive means nobody
// (dashboard included) ever sees "live" during that window, so there's
// never a moment where the play button is visible but silently can't do
// anything yet.
const LIVE_DELAY_MS = Number(process.env.LIVE_DELAY_MS) || 15000;

// Keyed by channel id - lets a quick reconnect (or a disconnect before the
// delay elapses) cancel a still-pending "go live" from an earlier publish
// rather than stacking up or firing late for a stream that already ended.
const pendingLiveTimers = {};

function cancelPendingLive(channelId) {
  if (pendingLiveTimers[channelId]) {
    clearTimeout(pendingLiveTimers[channelId]);
    delete pendingLiveTimers[channelId];
  }
}

// Called by nginx-rtmp when a publisher starts pushing to /live/<streamKey>.
// Returning non-2xx here rejects the publish, so this doubles as stream-key auth.
router.post('/on_publish', (req, res) => {
  if (!checkSecret(req, res)) return;

  // The smaller version (see lowVersion.js): accepted only while the
  // channel's setting is on, and nothing else happens.
  const named = lowVersion.split(req.body.name);
  if (named.low) {
    const owner = findChannelByKey(readDb(), named.key);
    if (!owner || owner.lowVersion !== true) return res.status(403).send('Invalid stream key');
    lowVersion.started(owner.id);
    return res.status(200).send('OK');
  }

  const streamKey = req.body.name;
  const db = readDb();
  const channel = findChannelByKey(db, streamKey);
  if (!channel) return res.status(403).send('Invalid stream key');

  // Direct YouTube/Facebook outputs: mark this publish with a fresh session
  // id and start creating the broadcast now, so it's ready (and the relay
  // released) within seconds. See liveOutputs.js. `publishing` tells the
  // output switches (and the relay) that the encoder is connected.
  channel.publishing = true;
  streamWatch.connected(channel);
  const starts = (channel.outputs || []).map((output) => beginOutput(channel, output)).filter(Boolean);
  writeDb(db);

  // Respond immediately so the publish isn't delayed - nginx is waiting on
  // this HTTP response to decide whether to accept the connection at all.
  res.status(200).send('OK');

  starts.forEach((start) => start());

  cancelPendingLive(channel.id);
  pendingLiveTimers[channel.id] = setTimeout(() => {
    delete pendingLiveTimers[channel.id];
    // This runs detached from any request/promise chain, so an uncaught
    // throw here (e.g. ENOSPC from writeDb's fs.writeFileSync) would
    // otherwise crash the whole process instead of just this one channel.
    try {
      const freshDb = readDb();
      const freshChannel = freshDb.channels[channel.id];
      if (!freshChannel) return;
      freshChannel.isLive = true;
      freshChannel.lastLiveAt = new Date().toISOString();
      writeDb(freshDb);
      streamSessions.start(channel.id);
      viewing.broadcastStarted(freshChannel);
      streamWatch.wentLive(freshChannel);
    } catch (err) {
      console.error(`Failed to flip channel ${channel.id} live:`, err.message);
    }
  }, LIVE_DELAY_MS);
});

// Called by nginx-rtmp when the publisher disconnects.
router.post('/on_publish_done', (req, res) => {
  if (!checkSecret(req, res)) return;

  const named = lowVersion.split(req.body.name);
  if (named.low) {
    const owner = findChannelByKey(readDb(), named.key);
    if (owner) lowVersion.stopped(owner.id);
    return res.status(200).send('OK');
  }

  const streamKey = req.body.name;
  const db = readDb();
  const channel = findChannelByKey(db, streamKey);
  if (channel) {
    cancelPendingLive(channel.id);
    channel.isLive = false;
    channel.publishing = false;
    streamWatch.disconnected(channel);
    // YouTube/Facebook broadcasts: kept for a short grace period so a quick
    // reconnect carries on in the same one, then ended (see liveOutputs.js).
    const finishes = (channel.outputs || []).map((output) => endOutput(channel, output, 'Stream stopped')).filter(Boolean);
    writeDb(db);
    try {
      streamSessions.end(channel.id);
      viewing.broadcastEnded(channel.id);
    } catch (err) {
      console.error(`Failed to end the stream session for ${channel.id}:`, err.message);
    }
    finishes.forEach((finish) => finish());
  }
  res.status(200).send('OK');
});

// Internal only (protected by WEBHOOK_SECRET) - used by the rtmp container's
// relay-start.sh script, polled every few seconds for the whole stream, to
// find every output it should be sending to right now. Outputs switched on
// mid-stream are picked up and ones switched off are stopped.
//
// Plain text, one "id<TAB>rtmp-url" pair per line (tab rather than a more
// common character like "|" or "," since neither is guaranteed absent from
// a pasted stream key) - empty body means nothing is ready (yet, or ever).
router.get('/relay-targets', (req, res) => {
  if (!checkSecret(req, res)) return;

  // The smaller version has no relays and no audio player: 410 tells
  // relay-start.sh to exit straight away.
  if (lowVersion.split(req.query.streamKey).low) return res.status(410).type('text/plain').send('');

  const streamKey = req.query.streamKey;
  const db = readDb();
  const channel = findChannelByKey(db, streamKey);
  if (!channel) return res.type('text/plain').send('');
  // The encoder has gone: tells relay-start.sh to stop its relays and exit,
  // in case relay-stop.sh didn't get to it.
  if (channel.publishing === false) return res.status(410).type('text/plain').send('');

  const lines = [];

  (channel.outputs || []).forEach((output) => {
    if (!output.enabled) return;
    if (output.type === 'rtmp' && output.rtmpUrl && output.streamKey) {
      lines.push(`${output.id}\t${output.rtmpUrl}/${output.streamKey}`);
    } else if (PLATFORMS[output.type] && output.session && output.broadcastId && output.ingestUrl) {
      // Only once this publish's broadcast is created and bound, so YouTube
      // sees the video arrive for that broadcast and starts it.
      lines.push(`${output.id}\t${output.ingestUrl}`);
    }
  });

  // The audio player output: relay-start.sh makes a sound-only HLS stream
  // for it (always the id 'audio', so there's only ever one).
  if (audioOn(channel)) lines.push('audio\taudio-hls');

  res.type('text/plain').send(lines.join('\n'));
});

module.exports = router;
