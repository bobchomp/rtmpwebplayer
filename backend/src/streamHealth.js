// What the server is receiving from the encoder right now, for the channel
// page's Stream health box. Read from nginx-rtmp's own stats page
// (rtmp/nginx.conf.template, /stat on the internal port, never public).
// Only numbers go back to the browser, never the stream key.

const STAT_URL = `${process.env.HLS_INTERNAL_URL || 'http://rtmp:8080'}/stat`;

function tag(xml, name) {
  const m = xml.match(new RegExp(`<${name}>([^<]*)</${name}>`));
  return m ? m[1] : null;
}

function block(xml, name) {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? m[1] : '';
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

async function statXml() {
  const res = await fetch(STAT_URL, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`The RTMP server's stats page answered ${res.status}`);
  return res.text();
}

function publishingStreams(xml) {
  return xml.split('<stream>').slice(1).map((s) => s.split('</stream>')[0])
    .filter((s) => /<publishing\s*\/?>/.test(s));
}

async function health(streamKey) {
  const stream = publishingStreams(await statXml()).find((s) => tag(s, 'name') === streamKey);
  if (!stream) return { connected: false };
  return parse(stream);
}

// Every stream an encoder is sending right now, by stream key, from one
// read of the stats page (streamWatch.js reads it every 2 seconds).
async function allStreams() {
  const out = new Map();
  publishingStreams(await statXml()).forEach((s) => out.set(tag(s, 'name'), parse(s)));
  return out;
}

function parse(stream) {

  // How long the encoder has been connected: its own connection's time.
  // The stream's own <time> counts from when nginx first held the stream,
  // and nginx holds it while anything reads it, so a reader still waiting
  // from an earlier broadcast (a relay) would make it count from then.
  const publisher = stream.split('<client>').slice(1).map((c) => c.split('</client>')[0])
    .find((c) => /<publishing\s*\/?>/.test(c));
  const connectedMs = publisher ? num(tag(publisher, 'time')) : null;

  const meta = block(stream, 'meta');
  const video = block(meta, 'video');
  const audio = block(meta, 'audio');
  const kbps = (v) => (num(v) == null ? null : Math.round(num(v) / 1000));
  return {
    connected: true,
    // Grows while data arrives: how streamWatch.js knows when it stopped.
    bytesIn: num(tag(stream, 'bytes_in')),
    uptimeMs: connectedMs != null ? connectedMs : num(tag(stream, 'time')),
    bitrateKbps: kbps(tag(stream, 'bw_in')),
    videoKbps: kbps(tag(stream, 'bw_video')),
    audioKbps: kbps(tag(stream, 'bw_audio')),
    width: num(tag(video, 'width')),
    height: num(tag(video, 'height')),
    fps: num(tag(video, 'frame_rate')),
    videoCodec: tag(video, 'codec'),
    videoProfile: tag(video, 'profile'),
    audioCodec: tag(audio, 'codec'),
    sampleRate: num(tag(audio, 'sample_rate')),
    audioChannels: num(tag(audio, 'channels')),
  };
}

module.exports = { health, allStreams };
