// The smaller version: a second, lower-resolution stream that the encoder
// (OBS with a second output, or vMix) sends alongside the main one, for
// viewers on slow connections. It's published to the same RTMP address with
// the channel's stream key plus SUFFIX, accepted only while the channel's
// Smaller version setting is on (channel.lowVersion), and never counts as
// the channel going live or starts the relays: only the main stream does.
// The player is then given a playlist offering both versions, and hls.js
// moves each viewer between them by itself (see routes/hlsProxy.js).
//
// The server never re-encodes anything: it only repackages what arrives,
// as for the main stream.

const SUFFIX = '-low';

// Channel ids whose smaller version is arriving right now. In memory: after
// a restart nginx-rtmp sends on_publish again only for new connections, so
// an encoder already sending carries on unseen until it reconnects. The
// playlist then simply offers the main version alone.
const publishing = new Set();

// { key, low } for an RTMP stream name.
function split(name) {
  const text = String(name || '');
  if (text.endsWith(SUFFIX) && text.length > SUFFIX.length) return { key: text.slice(0, -SUFFIX.length), low: true };
  return { key: text, low: false };
}

module.exports = {
  SUFFIX,
  split,
  started: (channelId) => publishing.add(channelId),
  stopped: (channelId) => publishing.delete(channelId),
  isArriving: (channelId) => publishing.has(channelId),
};
