// Stream health: "Live for" is how long the encoder has been connected.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

test('Live for is the encoder\'s own connection time, not the stream\'s', async () => {
  // As nginx-rtmp shows a stream that a relay was already waiting on: the
  // stream's time counts from the relay, the encoder's from when it connected.
  const xml = '<rtmp><server><application><live><stream><name>key1</name><time>90000000</time><bw_in>6000000</bw_in>'
    + '<client><id>1</id><time>90000500</time><flashver>LNX</flashver></client>'
    + '<client><id>2</id><time>1140000</time><flashver>FMLE/3.0</flashver><publishing/><active/></client>'
    + '<meta><video><width>1920</width><height>1080</height></video><audio></audio></meta><publishing/><active/></stream></live></application></server></rtmp>';
  const server = http.createServer((req, res) => { res.writeHead(200); res.end(xml); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.HLS_INTERNAL_URL = `http://127.0.0.1:${server.address().port}`;
  const { health } = require('../src/streamHealth');
  const h = await health('key1');
  server.close();
  assert.equal(h.connected, true);
  assert.equal(h.uptimeMs, 1140000, '19 minutes, not 25 hours');
  assert.equal(h.width, 1920);
});
