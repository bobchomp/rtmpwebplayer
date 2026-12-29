// Settings → Show a title and description: off, viewers get none.
const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app;
test.before(async () => {
  const db = h.baseDb();
  Object.assign(db.channels.c1, { title: 'Ross County v Hibs', description: 'Live from Dingwall' });
  app = await h.startServer(db);
});
test.after(() => app.stop());

const status = async () => (await fetch(`${app.url}/api/channels/c1/status`, { headers: { Referer: 'http://localhost/' } })).json();
const embed = async () => (await fetch(`${app.url}/embed/c1?token=${encodeURIComponent(h.playerToken('fan1'))}`, { headers: { Referer: 'http://localhost/' } })).text();
const set = (on) => app.api('/api/channels/c1/settings', { method: 'PATCH', body: JSON.stringify({ showTitles: on }) });

test('on by default: viewers get the title and description', async () => {
  const s = await status();
  assert.equal(s.title, 'Ross County v Hibs');
  assert.equal(s.description, 'Live from Dingwall');
  assert.match(await embed(), /Live from Dingwall/);
});

test('off: none for viewers, kept for turning back on', async () => {
  assert.equal((await set(false)).status, 200);
  assert.equal(app.readDb().channels.c1.showTitles, false);
  const s = await status();
  assert.equal(s.title, '');
  assert.equal(s.description, '');
  const page = await embed();
  assert.doesNotMatch(page, /Ross County v Hibs|Live from Dingwall/);
  assert.match(page, /<title>Club TV · Live<\/title>/, 'the channel name stands in');

  assert.equal((await set(true)).status, 200);
  assert.equal(app.readDb().channels.c1.showTitles, undefined, 'on is the default, so nothing is stored');
  assert.equal((await status()).title, 'Ross County v Hibs');
});

test('YouTube and Facebook get the channel name when off', () => {
  const channelText = require('../src/channelText');
  const c = { name: 'Club TV', title: 'Ross County v Hibs', description: 'x', showTitles: false };
  assert.equal(channelText.title(c) || c.name, 'Club TV');
  assert.equal(channelText.description(c), '');
  assert.equal(channelText.title({ ...c, showTitles: undefined }), 'Ross County v Hibs');
});
