// Looks at a live stream's picture and sound for streamWatch.js's checks:
// no_sound, black_picture and frozen_picture.
//
// One ffmpeg per checked stream, reading the RTMP server's own HLS copy
// (RTMP playback is only open to the RTMP server itself). It decodes only
// the keyframes (one every 2 seconds from a normal encoder), shrunk to
// 64 x 36 in grey, and the sound at 8,000 samples a second in mono. That
// costs about 1% of a CPU core, against 25% or more for decoding every
// frame, and it runs at the lowest priority, so it can never hold up the
// stream: if the server is busy, it just falls behind.
//
// Reports, through the callbacks:
//   onPicture({ at, dark, change })  per keyframe: the share of pixels that
//                                    are nearly black (0 to 1), and the
//                                    average change from the last keyframe
//                                    (0 to 255; null for the first)
//   onSound({ at, seconds, rms })    about every second: how many seconds
//                                    of sound arrived, and its loudness
//                                    (RMS, 0 to 1)

const { spawn } = require('child_process');
const os = require('os');

const WIDTH = 64;
const HEIGHT = 36;
const FRAME_BYTES = WIDTH * HEIGHT;
const SAMPLE_RATE = 8000;
// A pixel this dark or darker counts as black (0 to 255; limited-range
// video's black is 16).
const DARK_LEVEL = 32;

function start(url, { onPicture, onSound, onExit }) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-threads', '1',
    '-skip_frame', 'nokey',
    // From the newest piece of the playlist, not 30 seconds back.
    '-live_start_index', '-1',
    '-protocol_whitelist', 'http,tcp',
    '-i', url,
    '-map', '0:v:0?', '-vf', `scale=${WIDTH}:${HEIGHT},format=gray`, '-fps_mode', 'passthrough',
    '-f', 'rawvideo', 'pipe:1',
    '-map', '0:a:0?', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:3',
  ];
  const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore', 'pipe'] });
  try {
    os.setPriority(child.pid, 19);
  } catch (err) {
    // Not allowed to lower it: carries on at normal priority.
  }

  let picture = Buffer.alloc(0);
  let last = null;
  child.stdio[1].on('data', (chunk) => {
    picture = Buffer.concat([picture, chunk]);
    while (picture.length >= FRAME_BYTES) {
      const frame = picture.subarray(0, FRAME_BYTES);
      picture = picture.subarray(FRAME_BYTES);
      let dark = 0;
      let diff = 0;
      for (let i = 0; i < FRAME_BYTES; i++) {
        if (frame[i] <= DARK_LEVEL) dark += 1;
        if (last) diff += Math.abs(frame[i] - last[i]);
      }
      onPicture({ at: Date.now(), dark: dark / FRAME_BYTES, change: last ? diff / FRAME_BYTES : null });
      last = Buffer.from(frame);
    }
  });

  let sound = Buffer.alloc(0);
  child.stdio[3].on('data', (chunk) => {
    sound = Buffer.concat([sound, chunk]);
    const whole = sound.length - (sound.length % 2);
    if (whole < SAMPLE_RATE * 2) return; // about a second at a time
    let sum = 0;
    for (let i = 0; i < whole; i += 2) {
      const v = sound.readInt16LE(i) / 32768;
      sum += v * v;
    }
    const samples = whole / 2;
    onSound({ at: Date.now(), seconds: samples / SAMPLE_RATE, rms: Math.sqrt(sum / samples) });
    sound = sound.subarray(whole);
  });

  child.on('error', () => {}); // no ffmpeg: reported by the exit below
  child.on('close', (code) => onExit && onExit(code));
  return { stop: () => { try { child.kill('SIGKILL'); } catch (err) { /* gone already */ } } };
}

// dBFS from an RMS level: 0 is the loudest possible, silence is -Infinity.
function dbfs(rms) {
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

module.exports = { start, dbfs };
