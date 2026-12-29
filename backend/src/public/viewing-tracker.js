// Signed Tokens: viewing records, the player's side (see viewing.js).
//
// Measures this page's playback and sends running totals - totals so far,
// never changes since last time - every 15 seconds, when the page is hidden,
// and once more as it closes. Nothing here can stop or slow playback: every
// send is fire-and-forget, and anything unexpected is swallowed.
//
//   var tracker = ViewingTracker({ media: videoElement, sid: function () { return access.sid; } });
//   tracker.want(true)                       the member pressed play
//   tracker.want(false, { discardStall })    the player stopped (offline, paused, new broadcast)
//   tracker.error('network', always)         a playback error (counted while wanting, or always)
//   tracker.end('other_device')              stopped for good: other_device, expired or error
//   tracker.reset()                          a new session ("Watch here instead")
//   tracker.snapshot()                       what playback is doing now, for
//                                            the page messages (player-messages.js)
(function () {
  var CHECK_IN_MS = 15000;
  var TICK_MS = 500;
  var STALL_AFTER_MS = 1000;
  var MAX_ERRORS = 50;

  window.ViewingTracker = function (opts) {
    var media = opts.media;
    var sid = opts.sid;
    var s;

    function fresh() {
      return {
        played: 0, stalls: 0, stallMs: 0, startup: null,
        firstAt: null, lastAt: null, errors: [], end: null, endSent: false,
        wanting: false, requestedAt: null, resuming: false,
        lastSum: 0, lastTick: null, lastProgress: null, stallStart: null,
        errorSincePlay: false,
      };
    }
    s = fresh();

    function clock() { return window.performance && performance.now ? performance.now() : Date.now(); }

    function closeStall(t) {
      if (s.stallStart != null) {
        s.stallMs += Math.max(0, t - s.stallStart);
        s.stallStart = null;
      }
    }

    // Playing means the picture or sound moving forward. Measured from the
    // element's own record of what it has played (media.played), which the
    // browser keeps up to date even while a locked phone has stopped this
    // page's code, and which never counts a jump forward to live. A reload
    // starts that record again from nothing.
    function playedSoFar() {
      var r = media.played, sum = 0;
      for (var i = 0; r && i < r.length; i++) sum += r.end(i) - r.start(i);
      return sum;
    }

    function sample() {
      var t = clock();
      var sum = playedSoFar();
      var moved = false;
      if (s.lastSum != null && s.lastTick != null) {
        var d = sum - s.lastSum;
        var w = (t - s.lastTick) / 1000;
        if (d > 0.01) {
          var add = Math.min(d, w * Math.max(1, media.playbackRate || 1) + 0.5);
          if (add > 0) {
            s.played += add;
            moved = true;
          }
        }
      }
      if (moved) {
        if (s.firstAt == null) {
          s.firstAt = Date.now();
          if (s.requestedAt != null) s.startup = (t - s.requestedAt) / 1000;
        }
        s.lastAt = Date.now();
        s.lastProgress = t;
        s.errorSincePlay = false;
        s.resuming = false;
        closeStall(t);
      } else if (s.firstAt != null && s.wanting && !s.resuming && !media.seeking && s.lastProgress != null
          && s.stallStart == null && t - s.lastProgress > STALL_AFTER_MS) {
        // A freeze: wanted, after playback had started, and not moving for
        // over a second. Pausing, seeking and loading (the first time, or
        // again after pressing play) aren't freezes.
        s.stallStart = s.lastProgress;
        s.stalls += 1;
      }
      s.lastSum = sum;
      s.lastTick = t;
    }

    function body(final) {
      sample();
      var t = clock();
      var now = Date.now();
      var stallMs = s.stallMs + (s.stallStart != null ? t - s.stallStart : 0);
      var end = s.end;
      if (final && !end) end = s.wanting && s.errorSincePlay ? 'error' : 'closed';
      return {
        sid: sid(),
        played: Math.round(s.played * 10) / 10,
        stall_count: s.stalls,
        stall_seconds: Math.round(stallMs / 100) / 10,
        startup_seconds: s.startup == null ? null : Math.round(s.startup * 10) / 10,
        first_played_ago_ms: s.firstAt == null ? null : now - s.firstAt,
        last_played_ago_ms: s.lastAt == null ? null : now - s.lastAt,
        errors: s.errors.map(function (e) { return { ago_ms: now - e.at, code: e.code }; }),
        end: end,
      };
    }

    function send(final) {
      try {
        if (!sid()) return;
        if (s.endSent && !final) return;
        var json = JSON.stringify(body(final));
        if (s.end) s.endSent = true;
        if (final && navigator.sendBeacon) {
          navigator.sendBeacon('/api/viewing/checkin', new Blob([json], { type: 'text/plain' }));
          return;
        }
        fetch('/api/viewing/checkin', {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: json,
          keepalive: true,
        }).catch(function () {});
      } catch (e) { /* never get in the way of playback */ }
    }

    function safe(fn) {
      return function () {
        try { return fn.apply(null, arguments); } catch (e) { /* never get in the way of playback */ }
      };
    }

    // The player has no seek bar, so seeks are its own (catching up to live,
    // or nudging past a gap): they don't end a freeze.
    media.addEventListener('seeking', safe(function () { sample(); }));
    media.addEventListener('emptied', safe(function () { s.lastSum = 0; }));
    media.addEventListener('loadstart', safe(function () { s.lastSum = playedSoFar(); }));
    media.addEventListener('play', safe(function () {
      if (!s.wanting) s.resuming = true;
      s.wanting = true;
    }));
    // A pause by the member (or the phone): not wanting, so not a freeze.
    // The player's own reloads also fire pause, with nothing loaded - those
    // still count as wanting.
    media.addEventListener('pause', safe(function () {
      if (media.readyState === 0 || media.networkState === 0 || media.networkState === 3) return;
      s.wanting = false;
      closeStall(clock());
    }));

    setInterval(safe(sample), TICK_MS);
    setInterval(function () { send(false); }, CHECK_IN_MS);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') send(false);
    });
    window.addEventListener('pagehide', function () { send(true); });

    return {
      want: safe(function (on, o) {
        var t = clock();
        if (on) {
          if (!s.wanting) s.resuming = true;
          s.wanting = true;
          if (s.requestedAt == null && s.firstAt == null) s.requestedAt = t;
          return;
        }
        s.wanting = false;
        // The stream itself stopping (shown in the broadcast's gaps) isn't
        // counted as this viewer's freeze.
        if (o && o.discardStall && s.stallStart != null) {
          s.stallStart = null;
          s.stalls = Math.max(0, s.stalls - 1);
        } else {
          closeStall(t);
        }
      }),
      error: safe(function (code, always) {
        if (!s.wanting && !always) return;
        var now = Date.now();
        var last = s.errors[s.errors.length - 1];
        if (last && last.code === code && now - last.at < 10000) return;
        if (s.errors.length < MAX_ERRORS) s.errors.push({ at: now, code: code });
        s.errorSincePlay = true;
      }),
      end: safe(function (reason) {
        if (!s.end) s.end = reason;
        s.wanting = false;
        closeStall(clock());
        send(false);
      }),
      reset: safe(function () {
        s = fresh();
      }),
      checkIn: function () { send(false); },
      snapshot: function () {
        var t = clock();
        var lastError = s.errors[s.errors.length - 1];
        return {
          wanting: s.wanting,
          everPlayed: s.firstAt != null,
          progressing: s.lastProgress != null && t - s.lastProgress <= STALL_AFTER_MS + TICK_MS,
          stalled: s.stallStart != null,
          resuming: s.resuming,
          error: s.errorSincePlay && lastError ? lastError.code : null,
        };
      },
    };
  };
})();
