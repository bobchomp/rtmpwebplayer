const express = require('express');

const { readDb } = require('../db');
const { frameAncestorsHeader, isDirectNavigation } = require('../embedSecurity');
const { buildPlayerHtml } = require('../playerPage');
const { ownsChannel } = require('../accounts');
const clubApi = require('../clubApi');
const clubPass = require('../clubPass');
const play = require('./play');


const router = express.Router();

router.get('/:channelId', (req, res) => {
  const db = readDb();
  const channel = db.channels[req.params.channelId];
  if (!channel) return res.status(404).send('Channel not found');

  const isAdmin = !!(req.session && req.session.isAdmin);

  // API mode: only plays with a valid pass, inside the club site's domains.
  // The owner (the dashboard's preview) needs neither.
  if (clubApi.isApiMode(channel) && !ownsChannel(channel, req.session && req.session.account)) {
    const settings = clubApi.getSettings(channel.owner);
    const sources = settings.domains.map((d) => `https://${d}`).join(' ');
    res.set('Content-Security-Policy', `frame-ancestors 'self'${sources ? ` ${sources}` : ''}`);
    res.set('Cache-Control', 'no-store');
    const check = isDirectNavigation(req) ? { ok: false, reason: 'invalid' } : clubPass.checkPass(req.query.pass, channel.id);
    if (!check.ok) return res.status(403).type('html').send(play.refusalPage(play.refusal(check, channel.owner)));
    return res.type('html').send(buildPlayerHtml(channel, { pass: req.query.pass }));
  }

  // This page is meant to live inside an iframe on an approved site, not to
  // be opened directly - just refuse, rather than redirecting to the Public
  // Link output (if this channel has one) - that link is something you hand
  // out deliberately, not something a blocked embed visit should ever expose
  // on your behalf. Admin exempted so you can still open it directly
  // yourself to check on things.
  if (isDirectNavigation(req) && !isAdmin) {
    return res.status(403).send('Access denied.');
  }

  // Controls which sites may frame this page at all - see ALLOWED_EMBED_DOMAINS.
  res.set('Content-Security-Policy', frameAncestorsHeader());
  // Without this, a browser (or the CDN) could serve a stale cached copy of
  // this page's script indefinitely - e.g. the dashboard's own live-preview
  // iframe, left open across many deploys, silently running old player code
  // until someone thought to manually clear site data.
  res.set('Cache-Control', 'no-store');
  // With "Your Website" switched off this is still the normal player - it
  // just never sees the stream as live (see embedHiddenFor), so it shows the
  // offline cover instead of anything that looks broken.
  res.type('html').send(buildPlayerHtml(channel));
});

module.exports = router;
