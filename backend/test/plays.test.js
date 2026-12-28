// Stats rows: IP addresses shortened, deleted, and never kept for members.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

const dir = h.useTempData();
const day = 86400000;
const row = (id, ip, ageDays, extra = {}) => {
  const at = new Date(Date.now() - ageDays * day).toISOString();
  return { id, owner: 'org1', channelId: 'c1', platform: 'website', ip, firstPlayAt: at, latestPlayAt: at, ...extra };
};
fs.writeFileSync(path.join(dir, 'plays.json'), JSON.stringify({ plays: [
  row('new', '81.2.69.142', 1),
  row('month', '81.2.69.142', 40),
  row('old', '81.2.69.142', 400),
  row('member', '81.2.69.142', 1, { viewerId: 'fan1' }),
] }));
const plays = require('../src/plays');

test('shortenIp keeps only the network part', () => {
  assert.equal(plays.shortenIp('81.2.69.142'), '81.2.69.0');
  assert.equal(plays.shortenIp('2001:db8:85a3::8a2e:370:7334'), '2001:db8:85a3::');
});

test('tidying: shortened after 30 days, deleted after 13 months, none for members', () => {
  plays.tidyIpAddresses();
  const byId = Object.fromEntries(plays.listPlays({ owner: 'org1' }).map((p) => [p.id, p]));
  assert.equal(byId.new.ip, '81.2.69.142');
  assert.equal(byId.month.ip, '81.2.69.0');
  assert.equal(byId.old.ip, undefined);
  assert.equal(byId.member.ip, undefined);
});
