// The invisible watermark code (Signed Tokens, a channel's Settings), shared
// by the player, which draws it, and the dashboard's Find the viewer page,
// which reads it back from stills of a recording.
//
// Each viewer has a code number, and each code number its own pattern: a
// grid of GW x GH cells, each a little lighter or a little darker, picked
// by a random number generator seeded with the code. The player stretches
// that grid smoothly over the video at 1% strength, which is too faint to
// notice over moving pictures.
//
// Reading it back: the picture's own large shapes are taken away (each pixel
// minus the average around it), what's left is averaged per cell, and that
// is compared with each possible viewer's pattern. The right viewer's
// pattern lines up with thousands of cells at once and stands out; anyone
// else's scores like chance (around 0, rarely above 4.5). The score is in
// standard deviations, so it means the same whatever the picture.
(function (root) {
  var GW = 128;
  var GH = 72;
  var STRENGTH = 0.01;
  // Stills are shrunk to this width before reading: plenty for the pattern,
  // and quick.
  var READ_WIDTH = 640;
  // A recording may have lost a little off each edge.
  var CROPS = [0, 0.005, 0.01, 0.015, 0.02, 0.025, 0.03, 0.035, 0.04];

  function rng(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // +1 (lighter) or -1 (darker) for each cell.
  function pattern(code) {
    var next = rng(Math.imul(code, 2654435761) ^ 0x5bd1e995);
    var p = new Int8Array(GW * GH);
    for (var i = 0; i < p.length; i++) p[i] = next() < 0.5 ? -1 : 1;
    return p;
  }

  // A GW x GH canvas to stretch over the video, with smoothing on.
  function overlayCanvas(code, doc) {
    var c = (doc || document).createElement('canvas');
    c.width = GW; c.height = GH;
    var x = c.getContext('2d');
    var img = x.createImageData(GW, GH);
    var p = pattern(code);
    var alpha = Math.round(STRENGTH * 255);
    for (var i = 0; i < p.length; i++) {
      var v = p[i] > 0 ? 255 : 0;
      img.data[i * 4] = v; img.data[i * 4 + 1] = v; img.data[i * 4 + 2] = v; img.data[i * 4 + 3] = alpha;
    }
    x.putImageData(img, 0, 0);
    return c;
  }

  // ---- Reading ----

  // Brightness of each pixel, from canvas ImageData.
  function lumaFrom(imageData) {
    var d = imageData.data;
    var out = new Float32Array(imageData.width * imageData.height);
    for (var i = 0, j = 0; i < d.length; i += 4, j++) out[j] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    return { luma: out, width: imageData.width, height: imageData.height };
  }

  // Each pixel minus the average of the area around it (about three cells
  // across), so only fine detail - the pattern among it - is left.
  function residual(still) {
    var w = still.width, h = still.height, luma = still.luma;
    var rx = Math.max(1, Math.round((w / GW) * 1.5));
    var ry = Math.max(1, Math.round((h / GH) * 1.5));
    var tmp = new Float32Array(w * h);
    var out = new Float32Array(w * h);
    var x, y, s;
    for (y = 0; y < h; y++) {
      var row = y * w;
      s = 0;
      for (x = -rx; x <= rx; x++) s += luma[row + Math.min(w - 1, Math.max(0, x))];
      for (x = 0; x < w; x++) {
        tmp[row + x] = s / (2 * rx + 1);
        s += luma[row + Math.min(w - 1, x + rx + 1)] - luma[row + Math.max(0, x - rx)];
      }
    }
    for (x = 0; x < w; x++) {
      s = 0;
      for (y = -ry; y <= ry; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (y = 0; y < h; y++) {
        var d = luma[y * w + x] - s / (2 * ry + 1);
        // Sharp edges in the picture would drown the pattern out.
        out[y * w + x] = d > 6 ? 6 : d < -6 ? -6 : d;
        s += tmp[Math.min(h - 1, y + ry + 1) * w + x] - tmp[Math.max(0, y - ry) * w + x];
      }
    }
    return { data: out, width: w, height: h };
  }

  // The residual averaged per cell, assuming `crop` of the frame is missing
  // from each side of the still.
  function cells(res, crop) {
    var w = res.width, h = res.height, span = 1 - 2 * crop;
    var sum = new Float32Array(GW * GH), count = new Float32Array(GW * GH);
    var colOf = new Int32Array(w);
    for (var x = 0; x < w; x++) colOf[x] = Math.floor((crop + ((x + 0.5) / w) * span) * GW);
    for (var y = 0; y < h; y++) {
      var gy = Math.floor((crop + ((y + 0.5) / h) * span) * GH);
      if (gy < 0 || gy >= GH) continue;
      for (x = 0; x < w; x++) {
        var gx = colOf[x];
        if (gx < 0 || gx >= GW) continue;
        sum[gy * GW + gx] += res.data[y * w + x];
        count[gy * GW + gx]++;
      }
    }
    for (var i = 0; i < sum.length; i++) sum[i] = count[i] ? sum[i] / count[i] : 0;
    return sum;
  }

  // Zero average, unit spread.
  function normalise(f) {
    var i, mean = 0, v = 0;
    for (i = 0; i < f.length; i++) mean += f[i];
    mean /= f.length;
    for (i = 0; i < f.length; i++) { f[i] -= mean; v += f[i] * f[i]; }
    v = Math.sqrt(v / f.length) || 1;
    for (i = 0; i < f.length; i++) f[i] /= v;
    return f;
  }

  // Prepares stills ({ luma, width, height } each, the same recording) for
  // scoring: one combined cell grid per crop guess. Several stills add up,
  // so the pattern gets clearer while the pictures average out.
  function prepare(stills) {
    var residuals = stills.map(residual);
    return CROPS.map(function (crop) {
      var total = new Float32Array(GW * GH);
      residuals.forEach(function (res) {
        var f = normalise(cells(res, crop));
        for (var i = 0; i < f.length; i++) total[i] += f[i];
      });
      return normalise(total);
    });
  }

  // How strongly a code's pattern is in the prepared stills: the best over
  // the crop guesses, in standard deviations.
  function score(prepared, code) {
    var p = pattern(code), best = -Infinity, root = Math.sqrt(p.length);
    for (var k = 0; k < prepared.length; k++) {
      var f = prepared[k], s = 0;
      for (var i = 0; i < p.length; i++) s += p[i] > 0 ? f[i] : -f[i];
      if (s / root > best) best = s / root;
    }
    return best;
  }

  // What the best score means, given the next closest viewer's: 'found',
  // 'probable' (worth adding more stills) or 'not_found'. Chance alone
  // rarely goes above 4.5. The dashboard and the club site's endpoint both
  // use this, so they always agree.
  function verdict(best, second) {
    second = second || 0;
    if (best >= 7 && best - second >= 2.5) return 'found';
    if (best >= 5.5 && best - second >= 1.5) return 'probable';
    return 'not_found';
  }

  var api = {
    GW: GW, GH: GH, STRENGTH: STRENGTH, READ_WIDTH: READ_WIDTH,
    pattern: pattern, overlayCanvas: overlayCanvas, lumaFrom: lumaFrom, prepare: prepare, score: score, verdict: verdict,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RWPWatermark = api;
})(this);
