/* El Paso Seismic Monitor — noise.js
 * Station noise: probabilistic power spectral density (McNamara & Buland)
 * drawn from the /api/noise/* responses. Pure rendering plus the small
 * helpers the Stations tab needs; nothing here fetches on its own.
 *
 * Classic script sharing one global scope with its siblings; no build step.
 * Loads after waveforms.js (uses _sizeCanvas) and before stations.js.
 */

// Peterson (1993) model medians over the summary bands, baked so the table
// can draw a bar without the full curves. dB re 1 (m/s^2)^2/Hz.
var NOISE_BANDS = {
  short: { label: '0.05–0.2 s', nlnm: -168.0, nhnm: -91.5 },
  mid:   { label: '0.2–1 s',    nlnm: -166.9, nhnm: -114.0 },
  micro: { label: '2–10 s',     nlnm: -147.8, nhnm: -102.0 },
};
var NOISE_BAR_HEADROOM_DB = 15;
var NOISE_STATUS_LABEL = { ok: 'OK', dead: 'Dead', clipped: 'Clipped', noisy: 'Noisy', gap: 'Gap' };
var NOISE_STATUS_PILL  = { ok: 'ok', dead: 'bad', clipped: 'bad', noisy: 'warn', gap: 'unknown' };

// ── Colour ──────────────────────────────────────────────────────
// Sequential map surface → blue → accent → red, built from the theme tokens
// so it reads on both backgrounds. Cached per theme; cleared on switch.
var _noisePalette = null;
function _noiseRgb(hex) {
  var m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return [128, 128, 128];
  var n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function _noiseLerp(a, b, t) {
  return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
}
function noisePalette() {
  if (_noisePalette) return _noisePalette;
  var s = getComputedStyle(document.documentElement);
  function v(name, fb) { return s.getPropertyValue(name).trim() || fb; }
  var stops = [_noiseRgb(v('--canvas-bg', '#ffffff')), _noiseRgb(v('--blue', '#2f6fdb')), _noiseRgb(v('--accent', '#e8650f')), _noiseRgb(v('--red', '#d6342c'))];
  var N = 64, out = new Array(N);
  for (var i = 0; i < N; i++) {
    var t = i / (N - 1) * (stops.length - 1), k = Math.min(stops.length - 2, Math.floor(t));
    var c = _noiseLerp(stops[k], stops[k + 1], t - k);
    out[i] = 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')';
  }
  _noisePalette = out;
  return out;
}
function noiseOnThemeChange() { _noisePalette = null; noiseRedrawAll(); }

// ── Axes ────────────────────────────────────────────────────────
var _NOISE_PMIN = 0.02, _NOISE_PMAX = 100;
function _noiseColors() {
  var s = getComputedStyle(document.documentElement);
  function v(name, fb) { return s.getPropertyValue(name).trim() || fb; }
  return { bg: v('--canvas-bg', '#fff'), text: v('--text', '#15181e'), muted: v('--muted', '#697080'), grid: v('--border', '#d8dbe0'), mono: v('--font-mono', 'ui-monospace, Menlo, monospace'), surface: v('--surface', '#fff') };
}
function _noiseFmtPeriod(p) {
  if (p >= 10) return p.toFixed(0) + ' s';
  if (p >= 1) return p.toFixed(1).replace(/\.0$/, '') + ' s';
  if (p >= 0.1) return p.toFixed(2).replace(/0$/, '') + ' s';
  return p.toFixed(3).replace(/0+$/, '') + ' s';
}
function _noisePeriodTicks(xOf) {
  var out = [];
  [0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100].forEach(function(p) {
    if (p < _NOISE_PMIN || p > _NOISE_PMAX) return;
    out.push({ x: xOf(p), label: (p === 0.02 || p === 0.1 || p === 1 || p === 10 || p === 100) ? _noiseFmtPeriod(p) : '', major: p === 0.1 || p === 1 || p === 10 || p === 100 });
  });
  return out;
}

// Bin edges from the API's db_bins, which may be centres (hist row length)
// or edges (one more).
function _noiseBinEdges(bins, nCols) {
  if (bins.length === nCols + 1) return bins;
  var step = bins.length > 1 ? bins[1] - bins[0] : 1, e = new Array(bins.length + 1);
  for (var i = 0; i < bins.length; i++) e[i] = bins[i] - step / 2;
  e[bins.length] = bins[bins.length - 1] + step / 2;
  return e;
}

// ── PPSD ────────────────────────────────────────────────────────
// Registry of live plots so a theme change or resize can repaint them.
var _noisePlots = [];
function noiseRedrawAll() {
  _noisePlots = _noisePlots.filter(function(p) { return document.body.contains(p.canvas); });
  _noisePlots.forEach(function(p) { p.draw(); });
}

// Draw a PPSD (endpoint 2 payload) on `canvas`. Returns a handle with
// draw() for repaints. Hover shows period, frequency, median and the
// probability under the cursor.
function noiseRenderPpsd(canvas, data) {
  var state = { canvas: canvas, data: data, hover: null, draw: draw, geom: null };
  var PMAX_DB = 0.30;   // colour saturates at 30 % probability, as PQLX does

  // Per-period column probabilities, computed once.
  var periods = data.periods, hist = data.hist, nP = periods.length, nB = hist.length ? hist[0].length : 0;
  var prob = new Array(nP), colMax = 0;
  for (var i = 0; i < nP; i++) {
    var row = hist[i] || [], sum = 0, j;
    for (j = 0; j < row.length; j++) sum += row[j];
    var pr = new Float32Array(nB);
    if (sum > 0) for (j = 0; j < row.length; j++) { pr[j] = row[j] / sum; if (pr[j] > colMax) colMax = pr[j]; }
    prob[i] = pr;
  }
  var edges = _noiseBinEdges(data.db_bins || [], nB);
  var dbLo = -190, dbHi = -60;   // display range; the stored range is wider

  function draw() {
    var sz = _sizeCanvas(canvas, 260), W = sz.w, H = sz.h;
    var ctx = canvas.getContext('2d'), c = _noiseColors(), pal = noisePalette();
    ctx.setTransform(sz.dpr, 0, 0, sz.dpr, 0, 0);
    var L = 36, R = 16, T = 8, B = 20, pw = W - L - R, ph = H - T - B;
    ctx.fillStyle = c.bg; ctx.fillRect(0, 0, W, H);
    var lmin = Math.log10(_NOISE_PMIN), lmax = Math.log10(_NOISE_PMAX);
    function xOf(p) { return L + (Math.log10(p) - lmin) / (lmax - lmin) * pw; }
    function yOf(db) { return T + (dbHi - db) / (dbHi - dbLo) * ph; }
    state.geom = { L: L, T: T, pw: pw, ph: ph, xOf: xOf, yOf: yOf, lmin: lmin, lmax: lmax };

    // Heat: one rect per (period, bin) with probability > 0. Column edges
    // sit halfway (in log) to the neighbouring periods.
    for (var i = 0; i < nP; i++) {
      var p = periods[i];
      if (p < _NOISE_PMIN || p > _NOISE_PMAX) continue;
      var pl = i > 0 ? Math.sqrt(periods[i - 1] * p) : p / 1.05, pr2 = i < nP - 1 ? Math.sqrt(periods[i + 1] * p) : p * 1.05;
      var x0 = xOf(Math.max(pl, _NOISE_PMIN)), x1 = xOf(Math.min(pr2, _NOISE_PMAX));
      var col = prob[i];
      for (var j = 0; j < nB; j++) {
        var v = col[j];
        if (v <= 0) continue;
        var yTop = yOf(edges[j + 1]), yBot = yOf(edges[j]);
        if (yBot < T || yTop > T + ph) continue;
        ctx.fillStyle = pal[Math.min(63, Math.round(v / PMAX_DB * 63))];
        ctx.fillRect(x0, Math.max(T, yTop), Math.max(0.5, x1 - x0), Math.min(T + ph, yBot) - Math.max(T, yTop));
      }
    }

    // Grid + axes
    ctx.font = '10px ' + c.mono; ctx.fillStyle = c.muted; ctx.strokeStyle = c.grid; ctx.lineWidth = 1;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (var db = -180; db <= dbHi; db += 20) {
      var y = Math.round(yOf(db)) + 0.5;
      ctx.globalAlpha = 0.6; ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(L + pw, y); ctx.stroke(); ctx.globalAlpha = 1;
      ctx.fillText(db, L - 4, y);
    }
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    _noisePeriodTicks(xOf).forEach(function(t) {
      var x = Math.round(t.x) + 0.5;
      ctx.globalAlpha = t.major ? 0.6 : 0.3; ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, T + ph); ctx.stroke(); ctx.globalAlpha = 1;
      if (t.label) ctx.fillText(t.label, x, H - 6);
    });

    // Curves: models dashed, percentiles thin, median solid.
    function curve(vals, width, dash, color, alpha) {
      if (!vals) return;
      ctx.beginPath(); ctx.lineWidth = width; ctx.strokeStyle = color; ctx.globalAlpha = alpha; ctx.setLineDash(dash);
      var pen = false;
      for (var i = 0; i < nP; i++) {
        var v = vals[i], p = periods[i];
        if (v == null || isNaN(v) || p < _NOISE_PMIN || p > _NOISE_PMAX) { pen = false; continue; }
        var x = xOf(p), y = yOf(v);
        if (pen) ctx.lineTo(x, y); else ctx.moveTo(x, y);
        pen = true;
      }
      ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
    }
    curve(data.nlnm, 1, [4, 3], c.muted, 0.9);
    curve(data.nhnm, 1, [4, 3], c.muted, 0.9);
    curve(data.p10, 0.75, [], c.text, 0.55);
    curve(data.p90, 0.75, [], c.text, 0.55);
    curve(data.median, 1.5, [], c.text, 1);

    // Frame
    ctx.strokeStyle = c.grid; ctx.lineWidth = 1; ctx.strokeRect(L + 0.5, T + 0.5, pw - 1, ph - 1);

    // Hover: hairline + readout.
    if (state.hover != null) {
      var hp = Math.pow(10, lmin + (state.hover - L) / pw * (lmax - lmin));
      var hi = 0, best = Infinity;
      for (var k = 0; k < nP; k++) { var d = Math.abs(Math.log10(periods[k]) - Math.log10(hp)); if (d < best) { best = d; hi = k; } }
      var hx = Math.round(xOf(periods[hi])) + 0.5;
      ctx.strokeStyle = c.text; ctx.globalAlpha = 0.5; ctx.beginPath(); ctx.moveTo(hx, T); ctx.lineTo(hx, T + ph); ctx.stroke(); ctx.globalAlpha = 1;
      var med = data.median ? data.median[hi] : null;
      var txt = _noiseFmtPeriod(periods[hi]) + ' · ' + (1 / periods[hi]).toFixed(periods[hi] > 1 ? 2 : 1) + ' Hz' +
        (med != null ? ' · median ' + med.toFixed(0) + ' dB' : '') +
        (data.nhnm && data.nhnm[hi] != null && med != null ? ' · ' + (med - data.nhnm[hi] > 0 ? '+' : '') + (med - data.nhnm[hi]).toFixed(0) + ' vs NHNM' : '');
      ctx.font = '600 10px ' + c.mono;
      var tw = ctx.measureText(txt).width + 10, tx = Math.min(L + pw - tw - 4, Math.max(L + 4, hx + 8)), ty = T + 4;
      ctx.fillStyle = c.text; ctx.fillRect(tx, ty, tw, 16);
      ctx.fillStyle = c.bg; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(txt, tx + 5, ty + 8);
    }
  }

  canvas.addEventListener('mousemove', function(e) {
    var g = state.geom; if (!g) return;
    var x = e.clientX - canvas.getBoundingClientRect().left;
    state.hover = (x >= g.L && x <= g.L + g.pw) ? x : null;
    draw();
  });
  canvas.addEventListener('mouseleave', function() { state.hover = null; draw(); });
  _noisePlots.push(state);
  draw();
  return state;
}

// ── Daily heatmap ───────────────────────────────────────────────
// Endpoint 3 payload: median dB per (day, period). Days are laid out on a
// calendar axis from the first to the last day, so gaps stay visible.
var _noiseTip = null;
function _noiseShowTip(ev, text) {
  if (!_noiseTip) { _noiseTip = document.createElement('div'); _noiseTip.className = 'cmp-tip'; document.body.appendChild(_noiseTip); }
  _noiseTip.textContent = text; _noiseTip.style.display = 'block';
  var tw = _noiseTip.offsetWidth, th = _noiseTip.offsetHeight;
  var left = ev.clientX + 12, top = ev.clientY - th - 8;
  if (left + tw > window.innerWidth - 8) left = ev.clientX - tw - 12;
  if (top < 8) top = ev.clientY + 14;
  _noiseTip.style.left = left + 'px'; _noiseTip.style.top = top + 'px';
}
function _noiseHideTip() { if (_noiseTip) _noiseTip.style.display = 'none'; }

function noiseRenderDaily(canvas, data) {
  var state = { canvas: canvas, data: data, draw: draw, geom: null };
  var DB_LO = -175, DB_HI = -85;   // fixed so colours compare between stations
  var periods = data.periods, days = data.days || [], nP = periods.length;
  if (!days.length) { canvas.style.display = 'none'; return state; }
  var d0 = Date.parse(days[0] + 'T00:00:00Z'), d1 = Date.parse(days[days.length - 1] + 'T00:00:00Z');
  var nDays = Math.round((d1 - d0) / 86400000) + 1;
  var colOf = {}; days.forEach(function(d, i) { colOf[d] = i; });

  function draw() {
    var sz = _sizeCanvas(canvas, 150), W = sz.w, H = sz.h;
    var ctx = canvas.getContext('2d'), c = _noiseColors(), pal = noisePalette();
    ctx.setTransform(sz.dpr, 0, 0, sz.dpr, 0, 0);
    var L = 36, R = 16, T = 4, B = 18, pw = W - L - R, ph = H - T - B;
    ctx.fillStyle = c.bg; ctx.fillRect(0, 0, W, H);
    var lmin = Math.log10(_NOISE_PMIN), lmax = Math.log10(_NOISE_PMAX);
    function yOf(p) { return T + ph - (Math.log10(p) - lmin) / (lmax - lmin) * ph; }
    var cw = pw / nDays;
    state.geom = { L: L, T: T, pw: pw, ph: ph, cw: cw, yOf: yOf, lmin: lmin, lmax: lmax };

    for (var k = 0; k < nDays; k++) {
      var dayStr = new Date(d0 + k * 86400000).toISOString().slice(0, 10);
      var ri = colOf[dayStr];
      if (ri == null) continue;
      var row = data.median_db[ri], x0 = L + k * cw, w = Math.max(0.5, cw - 0.5);
      for (var i = 0; i < nP; i++) {
        var v = row[i], p = periods[i];
        if (v == null || isNaN(v) || p < _NOISE_PMIN || p > _NOISE_PMAX) continue;
        var pl = i > 0 ? Math.sqrt(periods[i - 1] * p) : p / 1.05, pr = i < nP - 1 ? Math.sqrt(periods[i + 1] * p) : p * 1.05;
        var y0 = yOf(Math.min(pr, _NOISE_PMAX)), y1 = yOf(Math.max(pl, _NOISE_PMIN));
        var t = Math.max(0, Math.min(1, (v - DB_LO) / (DB_HI - DB_LO)));
        ctx.fillStyle = pal[Math.round(t * 63)];
        ctx.fillRect(x0, y0, w, Math.max(0.5, y1 - y0));
      }
    }
    // Axes: period labels on the left, month / first / last ticks below.
    ctx.font = '10px ' + c.mono; ctx.fillStyle = c.muted; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    [0.1, 1, 10, 100].forEach(function(p) { ctx.fillText(_noiseFmtPeriod(p), L - 4, yOf(p)); });
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
    var ticks = [0], pm = days[0].slice(0, 7);
    for (var k2 = 1; k2 < nDays; k2++) {
      var ds = new Date(d0 + k2 * 86400000).toISOString().slice(0, 10);
      if (ds.slice(0, 7) !== pm) { ticks.push(k2); pm = ds.slice(0, 7); }
    }
    if (nDays > 1) ticks.push(nDays - 1);
    var lastX = -1e9;
    ticks.forEach(function(k3) {
      var x = L + k3 * cw + cw / 2, lab = new Date(d0 + k3 * 86400000).toISOString().slice(5, 10);
      if (x - lastX < 34) return;
      ctx.fillText(lab, x, H - 5); lastX = x;
    });
    ctx.strokeStyle = c.grid; ctx.lineWidth = 1; ctx.strokeRect(L + 0.5, T + 0.5, pw - 1, ph - 1);
  }

  canvas.addEventListener('mousemove', function(e) {
    var g = state.geom; if (!g) return;
    var r = canvas.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    var k = Math.floor((x - g.L) / g.cw);
    if (k < 0 || k >= nDays || y < g.T || y > g.T + g.ph) { _noiseHideTip(); return; }
    var dayStr = new Date(d0 + k * 86400000).toISOString().slice(0, 10), ri = colOf[dayStr];
    if (ri == null) { _noiseShowTip(e, dayStr + ' · no data'); return; }
    var lp = g.lmin + (g.T + g.ph - y) / g.ph * (g.lmax - g.lmin), hi = 0, best = Infinity;
    for (var i = 0; i < nP; i++) { var d = Math.abs(Math.log10(periods[i]) - lp); if (d < best) { best = d; hi = i; } }
    var v = data.median_db[ri][hi];
    _noiseShowTip(e, dayStr + ' · ' + _noiseFmtPeriod(periods[hi]) + ' · ' + (v == null ? '—' : v.toFixed(0) + ' dB') + (data.nseg ? ' · ' + data.nseg[ri] + ' seg' : ''));
  });
  canvas.addEventListener('mouseleave', _noiseHideTip);
  _noisePlots.push(state);
  draw();
  return state;
}

// ── Table cell ──────────────────────────────────────────────────
// Mid-band median as a number plus a bar from NLNM (left) to NHNM (right).
function noiseBandCell(db, band, valid) {
  var b = NOISE_BANDS[band] || NOISE_BANDS.mid;
  if (db == null || isNaN(db)) return '<span class="ov-dim">—</span>';
  var top = b.nhnm + NOISE_BAR_HEADROOM_DB;
  var t = Math.max(0, Math.min(1, (db - b.nlnm) / (top - b.nlnm)));
  var tick = (b.nhnm - b.nlnm) / (top - b.nlnm);
  var cls = db > b.nhnm ? 'nb-high' : db > b.nhnm - 10 ? 'nb-warn' : '';
  var rel = db - b.nhnm;
  return '<span class="noise-cell' + (valid === false ? ' is-invalid' : '') + '" title="' + esc(b.label) + ' median ' + db.toFixed(1) + ' dB, ' + (rel > 0 ? '+' : '') + rel.toFixed(0) + ' dB vs NHNM; bar runs NLNM to NHNM (tick) + ' + NOISE_BAR_HEADROOM_DB + ' dB' + (valid === false ? '; below this sensor’s corner, self-noise only' : '') + '">' +
    '<span class="mono">' + db.toFixed(0) + '</span><i class="nb ' + cls + '" style="--nh:' + (tick * 100).toFixed(0) + '%"><b style="width:' + (t * 100).toFixed(0) + '%"></b></i></span>';
}
function noiseTrendCell(trend) {
  if (trend == null || isNaN(trend)) return '<span class="ov-dim">—</span>';
  var a = Math.abs(trend);
  if (a < 1) return '<span class="ov-dim" title="Within 1 dB of the previous week">·</span>';
  return '<span class="' + (trend > 0 ? 'nt-up' : 'nt-down') + '" title="' + (trend > 0 ? '+' : '') + trend.toFixed(1) + ' dB versus the previous week">' + (trend > 0 ? '▲' : '▼') + ' ' + a.toFixed(0) + '</span>';
}
