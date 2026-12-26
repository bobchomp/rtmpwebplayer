// Blocked countries: a channel can refuse viewers in chosen countries (for
// example the UK during the 3pm blackout). Per channel, for both HTML and
// Signed Tokens channels; the channel's owner is never blocked.
//
//   channel.blockedCountries = ['GB', ...]   two-letter ISO codes
//   channel.countryMessage   = 'This stream isn't available in your country.'
//
// Location comes from the viewer's internet address, so a VPN gets round it.

const geoip = require('./geoip');

const DEFAULT_MESSAGE = "This stream isn't available in your country.";

// The location data lists these separately; choosing the UK covers them too.
const ALSO_BLOCKED_WITH = { GB: ['IM', 'JE', 'GG'] };

function clientIp(req) {
  return req.headers['cf-connecting-ip'] || req.ip;
}

// The viewer's two-letter country code, or null when it can't be told. The
// location database first; Cloudflare's own header when that isn't set up.
function viewerCountry(req) {
  const fromDb = geoip.lookupIp(clientIp(req)).countryCode;
  if (fromDb) return fromDb.toUpperCase();
  const fromCf = String(req.headers['cf-ipcountry'] || '').toUpperCase();
  return /^[A-Z]{2}$/.test(fromCf) && fromCf !== 'XX' ? fromCf : null;
}

function blockedList(channel) {
  const list = Array.isArray(channel.blockedCountries) ? channel.blockedCountries : [];
  const all = new Set(list);
  list.forEach((code) => (ALSO_BLOCKED_WITH[code] || []).forEach((extra) => all.add(extra)));
  return all;
}

// True when this viewer's country is on the channel's blocked list. An
// unknown country is let through.
function isBlocked(req, channel) {
  const list = blockedList(channel);
  if (!list.size) return false;
  const country = viewerCountry(req);
  return !!country && list.has(country);
}

function message(channel) {
  return channel.countryMessage || DEFAULT_MESSAGE;
}

// Cleans a list from the dashboard: unique, upper-case, two-letter codes.
function cleanList(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map((c) => String(c).trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)))].slice(0, 250);
}

module.exports = { DEFAULT_MESSAGE, viewerCountry, isBlocked, message, cleanList };
