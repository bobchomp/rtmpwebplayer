const express = require('express');

const { readDb } = require('../db');
const { frameAncestorsHeader, isDirectNavigation, asViewer } = require('../embedSecurity');
const { buildPlayerHtml, buildAudioPlayerHtml } = require('../playerPage');
const { ownsChannel } = require('../accounts');
const signedTokens = require('../signedTokens');
const countryBlock = require('../countryBlock');


const router = express.Router();

// The video player, and (/:channelId/audio) the audio player: a slim bar
// that plays the stream's sound only. Both go through the same checks.
router.get('/:channelId', (req, res) => servePlayer(req, res, { audio: false }));
router.get('/:channelId/audio', (req, res) => servePlayer(req, res, { audio: true }));

function servePlayer(req, res, { audio }) {
  const db = readDb();
  const channel = db.channels[req.params.channelId];
  if (!channel) return res.status(404).send('Channel not found');

  const isAdmin = !!(req.session && req.session.isAdmin);
  const isOwner = ownsChannel(channel, req.session && req.session.account) && !asViewer(req);
  const tokensMode = signedTokens.isTokensMode(channel);

  // Blocked countries (the channel's Settings): refused before anything
  // else, in either mode. The owner is never blocked.
  if (!isOwner && countryBlock.isBlocked(req, channel)) {
    res.set('Content-Security-Policy', tokensMode ? signedTokens.frameAncestorsFor(channel.owner) : frameAncestorsHeader());
    res.set('Cache-Control', 'no-store');
    const siteUrl = tokensMode ? signedTokens.getSettings(channel.owner).siteUrl : '';
    return res.status(403).type('html').send(signedTokens.refusalPage({
      message: countryBlock.message(channel), siteUrl, linkText: 'Back to the club site',
    }, tokensMode ? { owner: channel.owner, channel: channel.id, media: audio ? 'audio' : 'video', state: 'error', error: 'blocked_country' } : null));
  }

  // Signed Tokens: only plays with a valid token from the club site, and
  // only inside the club site's domains. The owner (the dashboard preview)
  // needs neither.
  if (tokensMode && !isOwner) {
    res.set('Content-Security-Policy', signedTokens.frameAncestorsFor(channel.owner));
    res.set('Cache-Control', 'no-store');
    // Opened straight in a tab rather than in the club site's iframe.
    const check = isDirectNavigation(req) ? { ok: false, reason: 'invalid' } : signedTokens.verifyToken(req.query.token, channel, { audio });
    if (!check.ok) {
      return res.status(403).type('html').send(signedTokens.refusalPage(signedTokens.refusal(check.reason, channel.owner), {
        owner: channel.owner, channel: channel.id, media: audio ? 'audio' : 'video', state: check.reason === 'expired' ? 'expired' : 'refused',
      }));
    }
    // This device becomes the member's current one (newest device wins).
    const sid = signedTokens.startSession(channel, check.claims, { media: audio ? 'audio' : 'video', userAgent: req.headers['user-agent'] });
    // The page messages go only to these (public/player-messages.js).
    const domains = signedTokens.getSettings(channel.owner).domains;
    // No picture, so no watermarks.
    if (audio) return res.type('html').send(buildAudioPlayerHtml(channel, { access: { token: req.query.token, sid, domains } }));
    // Watermarks (the channel's Settings): the corner mark shows this
    // member's viewer ID, faint, in the top-right corner.
    const corner = channel.watermarkCorner
      ? { text: check.claims.sub, opacity: channel.watermarkStrength === 'subtle' ? 0.05 : 0.09 }
      : null;
    // The invisible code: a faint pattern unique to this member, read back
    // by Signed Tokens -> Find the viewer.
    const code = channel.watermarkCode ? signedTokens.watermarkCode(channel.owner, channel.id, check.claims.sub) : null;
    return res.type('html').send(buildPlayerHtml(channel, { access: { token: req.query.token, sid, corner, code, domains } }));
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
  res.type('html').send(audio ? buildAudioPlayerHtml(channel) : buildPlayerHtml(channel));
}

module.exports = router;
