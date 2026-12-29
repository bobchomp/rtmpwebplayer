// Signed Tokens: the player tells the club site's page around it what it's
// doing, with postMessage. See "Messages from the player" in the Signed
// Tokens documentation.
//
//   { source: 'rwp-player', version: 1, channel, media, state, since, error, muted }
//
// Sent when the state changes, every 15 seconds, and in answer to the
// page's { source: 'rwp-page', version: 1, type: 'get_state' }. Only ever
// to the page's own exact origin, and only if that is https on one of the
// channel's allowed domains: never to '*', and nothing at all if the
// origin can't be worked out. No token and no member ID.
//
// The players: RwpPlayerMessages({ channel, media, domains, state, muted })
// where state() returns { state, error } and muted() true or false.
// The refusal page: this script's own data- attributes say it all.
(function () {
  var EVERY_MS = 15000;
  var CHECK_MS = 500;

  // The page's origin: Chrome and Safari say it directly; Firefox only
  // through the referrer (the club site's strict-origin-when-cross-origin
  // policy sends it).
  function parentOrigin(domains) {
    if (window.parent === window) return null;
    var origin = null;
    try {
      if (window.location.ancestorOrigins && window.location.ancestorOrigins.length) {
        origin = window.location.ancestorOrigins[0];
      } else if (document.referrer) {
        origin = new URL(document.referrer).origin;
      }
    } catch (e) {
      return null;
    }
    if (!origin) return null;
    var m = /^https:\/\/([^/:]+)$/.exec(origin);
    if (!m) return null;
    var host = m[1].toLowerCase();
    return (domains || []).indexOf(host) === -1 ? null : origin;
  }

  window.RwpPlayerMessages = function (opts) {
    var origin = parentOrigin(opts.domains);
    if (!origin) return { check: function () {} };
    var last = null;
    var since = null;

    function current() {
      var s = {};
      try { s = opts.state() || {}; } catch (e) { s = { state: 'error', error: 'other' }; }
      return { state: s.state || 'waiting', error: s.state === 'error' ? (s.error || 'other') : null };
    }

    function send(s) {
      try {
        var muted = false;
        try { muted = !!(opts.muted && opts.muted()); } catch (e) { /* not known */ }
        window.parent.postMessage({
          source: 'rwp-player',
          version: 1,
          channel: opts.channel,
          media: opts.media,
          state: s.state,
          since: since,
          error: s.error,
          muted: muted,
        }, origin);
      } catch (e) { /* never get in the way of playback */ }
    }

    function check() {
      var s = current();
      if (!last || s.state !== last.state || s.error !== last.error) {
        since = new Date().toISOString();
        last = s;
        send(s);
      }
    }

    window.addEventListener('message', function (e) {
      if (e.source !== window.parent || e.origin !== origin) return;
      var d = e.data;
      if (!d || typeof d !== 'object' || d.source !== 'rwp-page' || d.version !== 1 || d.type !== 'get_state') return;
      check();
      send(last);
    });

    check();
    setInterval(check, CHECK_MS);
    setInterval(function () { if (last) send(last); }, EVERY_MS);
    return { check: check };
  };

  // On the refusal page: <script src="/player-messages.js" data-channel
  // data-media data-domains data-state data-error></script>.
  var me = document.currentScript;
  if (me && me.getAttribute('data-state')) {
    var state = me.getAttribute('data-state');
    var error = me.getAttribute('data-error') || null;
    window.RwpPlayerMessages({
      channel: me.getAttribute('data-channel'),
      media: me.getAttribute('data-media') || 'video',
      domains: (me.getAttribute('data-domains') || '').split(',').filter(Boolean),
      state: function () { return { state: state, error: error }; },
      muted: function () { return false; },
    });
  }
})();
