// The player's side of API mode: swapping a pass for a ticket, and the
// message shown when it can't watch. See clubPass.js.

const express = require('express');
const clubApi = require('../clubApi');
const clubPass = require('../clubPass');

const router = express.Router();

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function formatWhen(ms) {
  return new Date(ms).toLocaleString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London',
  });
}

// What a viewer who can't watch is told: { code, message, linkText, siteUrl }.
function refusal(check, owner) {
  const settings = clubApi.getSettings(owner);
  const base = { siteUrl: settings.siteUrl, linkText: 'Get a TV pass' };
  if (check.reason === 'early') {
    return Object.assign(base, {
      code: 'early',
      message: `Your pass for ${check.match.title} works from ${formatWhen(check.window.from)}, 2 hours before kick-off.`,
      linkText: 'Back to the club site',
    });
  }
  if (check.reason === 'expired') {
    return Object.assign(base, { code: 'expired', message: `Your pass for ${check.match.title} has run out.` });
  }
  if (check.reason === 'other-device') {
    return Object.assign(base, {
      code: 'other-device',
      message: 'This account is already watching the stream elsewhere. Please stop watching on your other device before continuing here.',
      linkText: 'Back to the club site',
    });
  }
  if (check.reason === 'stopped') {
    return Object.assign(base, {
      code: 'stopped',
      message: 'You started watching on another device, so the stream has stopped here.',
      linkText: 'Back to the club site',
    });
  }
  if (check.reason === 'other-match') {
    return Object.assign(base, {
      code: 'other-match',
      message: `This stream isn't ${check.match.title}. Your pass is for that match only.`,
      linkText: 'Back to the club site',
    });
  }
  return Object.assign(base, { code: 'no-pass', message: settings.piracyMessage });
}

// A whole page, for when the embed itself is refused.
function refusalPage(info) {
  const link = info.siteUrl
    ? `<a href="${escapeHtml(info.siteUrl)}" target="_top" rel="noopener">${escapeHtml(info.linkText)}</a>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Not available</title>
<style>
  html, body { margin: 0; height: 100%; background: #0E0F11; color: #fff; font: 16px/1.5 -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; padding: 24px; box-sizing: border-box; text-align: center; }
  p { margin: 0; max-width: 34em; font-size: 18px; font-weight: 600; }
  a { color: #0E0F11; background: #fff; padding: 10px 18px; border-radius: 8px; font-weight: 600; text-decoration: none; }
</style></head>
<body><main><p>${escapeHtml(info.message)}</p>${link}</main></body></html>`;
}

// The player swaps its pass for a ticket, and renews it with `sid` while
// it stays open.
router.post('/ticket', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { channelId, pass, sid } = req.body || {};
  const check = clubPass.checkPass(pass, channelId);
  if (!check.ok) {
    const owner = check.channel ? check.channel.owner : null;
    return res.status(403).json({ error: refusal(check, owner) });
  }
  const issued = clubPass.issueTicket(check, typeof sid === 'string' ? sid : null);
  if (issued.refused) {
    return res.status(403).json({ error: refusal(Object.assign({}, check, { reason: issued.refused }), check.channel.owner) });
  }
  res.json({ ticket: issued.ticket, sid: issued.sid, renewInMs: issued.renewInMs });
});

module.exports = { router, refusal, refusalPage };
