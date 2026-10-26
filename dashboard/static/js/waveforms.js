/* El Paso Seismic Monitor — waveforms.js
 * Shared waveform rendering + the zoomable trace viewer used by the
 * Waveviewer tab and the event waveform popup. Review mode has its own
 * interaction layer (picking) in review.js but draws with the same
 * primitives: _plotGeom, _strokeWave, _drawYAxis, _drawTimeBand,
 * drawSpectrogramCanvas, _drawCursorInfo.
 *
 * Classic script sharing one global scope with its siblings; no build step.
 * Load order is fixed in index.html (definitions first, boot.js last):
 *   theme-chrome.js → map.js → util.js → monitor.js → pipeline-panels.js → filters-polling.js → tabs.js → helicorder.js → catalog.js → waveforms.js → review.js → waveviewer.js → pipeline-control.js → boot.js
 */

// ── Time helpers ────────────────────────────────────────────────
function parseTimeStr(s) {
  if (!s) return 0;
  var str = String(s);
  // If the string already carries an explicit timezone (Z, +HH:MM, -HH:MM),
  // parse it as-is; otherwise assume UTC and append Z.
  var hasTz = /(Z|[+-]\d{2}:?\d{2})$/.test(str);
  var t = Date.parse(hasTz ? str : (str.replace(' ', 'T') + 'Z'));
  return isNaN(t) ? 0 : t / 1000;
}

function timeToIso(t) {
  return new Date(t * 1000).toISOString();
}

// hh:mm:ss.mmm (UTC) for cursor readouts.
function fmtClockMs(t) {
  var d = new Date(t * 1000);
  var p = function(n, w) { var s = String(n); while (s.length < w) s = '0' + s; return s; };
  return p(d.getUTCHours(), 2) + ':' + p(d.getUTCMinutes(), 2) + ':' + p(d.getUTCSeconds(), 2) + '.' + p(d.getUTCMilliseconds(), 3);
}

// Choose a "nice" tick interval (1/2/5 × 10^n) targeting ~6-8 ticks.
function _niceTickInterval(durSec, targetTicks) {
  targetTicks = targetTicks || 7;
  var rough = durSec / targetTicks;
  var exp = Math.floor(Math.log10(rough));
  var base = rough / Math.pow(10, exp);
  var nice;
  if      (base < 1.5) nice = 1;
  else if (base < 3)   nice = 2;
  else if (base < 7)   nice = 5;
  else                 nice = 10;
  return nice * Math.pow(10, exp);
}

// Format a time offset (seconds) relative to a reference time, choosing
// precision based on the magnitude of the tick interval.
function _formatTimeOffset(offsetSec, interval) {
  var decimals;
  if      (interval >= 1)    decimals = 1;
  else if (interval >= 0.1)  decimals = 1;
  else if (interval >= 0.01) decimals = 2;
  else                       decimals = 3;
  var s = offsetSec.toFixed(decimals);
  if (offsetSec > 0 && s[0] !== '-') s = '+' + s;
  return s + 's';
}

// Light is the implicit default (no attribute on <html>) per styles.css;
// dark is opted in via data-theme="dark". Centralised so the rest of the
// JS doesn't re-litigate the convention.
function _isLightTheme() {
  return document.documentElement.getAttribute('data-theme') !== 'dark';
}

function _waveColors() {
  // Read from the design tokens so the canvas tracks whatever the active
  // theme is (light, dark, or a future theme that adds new --canvas-bg
  // etc. values).
  var s = getComputedStyle(document.documentElement);
  function v(name, fallback) {
    return (s.getPropertyValue(name).trim()) || fallback;
  }
  return {
    bg:       v('--canvas-bg', '#ffffff'),
    trace:    v('--blue',      '#2563eb'),
    ot:       v('--text',      '#334155'),
    axisText: v('--muted',     '#64748b'),
    grid:     v('--border',    '#e2e8f0'),
    accent:   v('--accent',    '#ea680c'),
    mono:     v('--font-mono', 'ui-monospace, Menlo, monospace'),
    pickP:    v('--pick-p',    '#b42a22'),
    pickS:    v('--pick-s',    '#2f7a3e'),
    predP:    v('--pred-p',    '#2d8a9e'),
    predS:    v('--pred-s',    '#a8701a'),
  };
}

// Plot geometry shared by every waveform canvas. A band at the bottom is
// reserved for the time axis so amplitude labels on the right edge can
// never collide with time labels, whatever the canvas height.
var AXIS_BAND_H = 16;
function _plotGeom(H) {
  var top = 2, bottom = H - AXIS_BAND_H;
  return { top: top, bottom: bottom, mid: (top + bottom) / 2, amp: ((bottom - top) / 2) * 0.9 };
}

// Size the backing store to the CSS box at device resolution. Returns the
// CSS size + dpr so callers can draw in CSS pixels after setTransform.
function _sizeCanvas(canvas, fallbackH) {
  var dpr = window.devicePixelRatio || 1;
  var w = canvas.clientWidth || 800;
  var h = canvas.clientHeight || fallbackH || 100;
  var bw = Math.round(w * dpr), bh = Math.round(h * dpr);
  if (canvas.width !== bw) canvas.width = bw;
  if (canvas.height !== bh) canvas.height = bh;
  return { w: w, h: h, dpr: dpr };
}

function _formatSI(v) {
  var a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1)    return v.toFixed(1);
  if (a >= 1e-3) return (v * 1e3).toFixed(1) + 'e-3';
  if (a >= 1e-6) return (v * 1e6).toFixed(1) + 'e-6';
  return v.toExponential(1);
}

// Peak absolute value of data[i0..i1] (clamped to the array).
function _peakAbs(data, i0, i1) {
  var n = data.length;
  if (i0 < 0) i0 = 0;
  if (i1 > n - 1) i1 = n - 1;
  var m = 0;
  for (var i = i0; i <= i1; i++) { var a = Math.abs(data[i]); if (a > m) m = a; }
  return m;
}

// Stroke samples i0..i1. x is linear in the sample index (x0 + (i-i0)*dx);
// y comes from yOf(value). When there are more than two samples per CSS
// pixel the polyline is replaced by a min/max envelope per pixel column:
// faster, and spikes narrower than a pixel can't disappear.
function _strokeWave(ctx, data, i0, i1, x0, dx, yOf) {
  var n = i1 - i0 + 1;
  if (n <= 0) return;
  ctx.beginPath();
  if (dx >= 0.5) {
    for (var j = i0; j <= i1; j++) {
      var x = x0 + (j - i0) * dx;
      var y = yOf(data[j]);
      if (j === i0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
  } else {
    var col = -1, mn = 0, mx = 0, prevMid = null;
    for (var k = i0; k <= i1; k++) {
      var px = Math.floor(x0 + (k - i0) * dx);
      var v = data[k];
      if (px !== col) {
        if (col >= 0) {
          var yTop = yOf(mx), yBot = yOf(mn);
          if (prevMid !== null) { ctx.moveTo(col - 0.5, prevMid); ctx.lineTo(col + 0.5, (yTop + yBot) / 2); }
          ctx.moveTo(col + 0.5, yTop); ctx.lineTo(col + 0.5, yBot);
          prevMid = (yTop + yBot) / 2;
        }
        col = px; mn = v; mx = v;
      } else {
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
    }
    if (col >= 0) { ctx.moveTo(col + 0.5, yOf(mx)); ctx.lineTo(col + 0.5, yOf(mn)); }
  }
  ctx.stroke();
}

function _drawYAxis(ctx, c, maxAbs, mid, amp, W, H) {
  ctx.font = '9px ' + c.mono;
  ctx.textAlign = 'right';
  ctx.lineWidth = 0.5;

  // Ticks: +max, +half, 0, -half, -max — overlaid on the right edge, all
  // inside the plot area (the time band below is reserved by _plotGeom).
  // The unit rides on the top tick only, so it can't collide with anything.
  var ticks = [maxAbs, maxAbs * 0.5, 0, -maxAbs * 0.5, -maxAbs];
  ticks.forEach(function(val, i) {
    var y = mid - (val / maxAbs) * amp;
    ctx.strokeStyle = c.grid;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(W, y);
    ctx.lineTo(W - 6, y);
    ctx.stroke();
    ctx.setLineDash([]);
    var label = _formatSI(val) + (i === 0 ? ' m/s' : '');
    var tw = ctx.measureText(label).width;
    ctx.fillStyle = c.bg;
    ctx.globalAlpha = 0.75;
    ctx.fillRect(W - tw - 10, y - 5, tw + 5, 10);
    ctx.globalAlpha = 1.0;
    ctx.fillStyle = c.axisText;
    ctx.fillText(label, W - 7, y + 3);
  });
  ctx.textAlign = 'left';
}

// Time axis in the reserved bottom band: nice-interval major ticks relative
// to refT with faint gridlines through the plot, short minor ticks (1/5),
// labels centred on the tick and kept inside the canvas at both edges.
function _drawTimeBand(ctx, c, tStart, dur, refT, W, H, geom) {
  var interval = _niceTickInterval(dur, 7);
  var minor = interval / 5;
  var rel0 = tStart - refT;                       // offset of the left edge
  var first = Math.ceil(rel0 / interval - 1e-6) * interval;
  var firstMinor = Math.ceil(rel0 / minor - 1e-6) * minor;
  ctx.font = '10px ' + c.mono;
  ctx.fillStyle = c.axisText;
  ctx.strokeStyle = c.grid;
  ctx.lineWidth = 0.5;
  ctx.textAlign = 'left';
  // band separator
  ctx.beginPath();
  ctx.moveTo(0, geom.bottom + 0.5);
  ctx.lineTo(W, geom.bottom + 0.5);
  ctx.stroke();
  ctx.globalAlpha = 0.55;
  for (var m = firstMinor; m <= rel0 + dur + 1e-9; m += minor) {
    var xm = ((m - rel0) / dur) * W;
    ctx.beginPath(); ctx.moveTo(xm, geom.bottom); ctx.lineTo(xm, geom.bottom + 4); ctx.stroke();
  }
  ctx.globalAlpha = 1.0;
  for (var rel = first; rel <= rel0 + dur + 1e-9; rel += interval) {
    var x = ((rel - rel0) / dur) * W;
    ctx.setLineDash([1, 3]);
    ctx.beginPath();
    ctx.moveTo(x, geom.top);
    ctx.lineTo(x, geom.bottom);
    ctx.stroke();
    ctx.setLineDash([]);
    var label = _formatTimeOffset(rel, interval);
    var tw = ctx.measureText(label).width;
    var lx = x - tw / 2;
    if (lx < 2) lx = 2;
    if (lx + tw > W - 2) lx = W - 2 - tw;
    ctx.fillText(label, lx, H - 4);
  }
}

// Vertical marker through the plot area with a small label.
function _drawMarker(ctx, x, geom, color, width, dash, label, labelY, font) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.setLineDash(dash);
  ctx.beginPath();
  ctx.moveTo(x, geom.top); ctx.lineTo(x, geom.bottom);
  ctx.stroke();
  ctx.setLineDash([]);
  if (label) {
    ctx.fillStyle = color;
    ctx.font = font;
    ctx.textAlign = 'left';
    ctx.fillText(label, x + 3, labelY);
  }
}

// Cursor readout pill at the top of the canvas. Placed right of x, flipped
// left near the right edge; background colour from the caller.
function _drawCursorInfo(ctx, W, cx, text, color, mono) {
  ctx.font = 'bold 11px ' + (mono || 'monospace');
  ctx.textAlign = 'left';
  var tw = ctx.measureText(text).width;
  var bw = tw + 8, bh = 14;
  var bx = cx + 4;
  if (bx + bw > W - 2) bx = cx - bw - 4;
  if (bx < 2) bx = 2;
  ctx.fillStyle = color;
  ctx.fillRect(bx, 2, bw, bh);
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, bx + 4, 2 + bh / 2);
  ctx.textBaseline = 'alphabetic';
}

// ── Generic trace renderer ──────────────────────────────────────
// opts: { view: {start,end} absolute epoch s (null = whole trace),
//         refT: epoch s for the time-axis zero (default: event time or
//               trace start), maxAbs: common-scale peak (default: visible
//         peak of this trace), gain: multiplier (default 1),
//         picks: override trace.picks, hilite: pick object to emphasise }
// Returns the geometry the caller needs for overlays.
function renderWaveformCanvas(canvas, trace, eventTime, cssW, cssH, dpr, opts) {
  opts = opts || {};
  var ctx = canvas.getContext('2d');
  dpr = dpr || 1;
  var W = cssW || canvas.width;
  var H = cssH || canvas.height;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  var data = trace.data || [];
  var n = data.length;
  var c = _waveColors();

  ctx.fillStyle = c.bg;
  ctx.fillRect(0, 0, W, H);
  if (n === 0) return null;

  var sr = trace.sampling_rate || 100;
  var tStart = parseTimeStr(trace.starttime);
  var tEnd = tStart + n / sr;
  var vs = opts.view ? opts.view.start : tStart;
  var ve = opts.view ? opts.view.end : tEnd;
  var dur = ve - vs;
  if (dur <= 0) return null;
  var refT = (opts.refT != null) ? opts.refT : (eventTime ? parseTimeStr(eventTime) : tStart);

  var geom = _plotGeom(H);
  var i0 = Math.max(0, Math.floor((vs - tStart) * sr));
  var i1 = Math.min(n - 1, Math.ceil((ve - tStart) * sr));
  var visPeak = _peakAbs(data, i0, i1);
  var maxAbs = opts.maxAbs || visPeak || 1;
  if (maxAbs === 0) maxAbs = 1;
  var gain = opts.gain || 1;

  function tx(t) { return ((t - vs) / dur) * W; }
  function yOf(v) { return geom.mid - (v / maxAbs) * geom.amp * gain; }

  // Waveform, clipped to the plot area so a high gain can't spill into the
  // time band.
  ctx.save();
  ctx.beginPath(); ctx.rect(0, geom.top, W, geom.bottom - geom.top); ctx.clip();
  ctx.strokeStyle = c.trace;
  ctx.lineWidth = 1;
  _strokeWave(ctx, data, i0, i1, tx(tStart + i0 / sr), W / (dur * sr), yOf);
  ctx.restore();

  // Origin time
  if (eventTime) {
    var originT = parseTimeStr(eventTime);
    if (originT >= vs && originT <= ve) _drawMarker(ctx, tx(originT), geom, c.ot, 1.5, [6, 4], 'OT', geom.bottom - 4, 'bold 12px ' + c.mono);
  }

  // Picks
  var picks = opts.picks || trace.picks || [];
  picks.forEach(function(pick) {
    if (!pick.time) return;
    var pickT = parseTimeStr(pick.time);
    if (pickT < vs || pickT > ve) return;
    var color = pick.phase === 'P' ? c.pickP : c.pickS;
    var hi = opts.hilite === pick;
    var label = pick.phase + (pick.probability != null ? ' ' + Math.round(pick.probability * 100) + '%' : '');
    _drawMarker(ctx, tx(pickT), geom, color, hi ? 3.5 : 2, [4, 3], label, 14, 'bold 12px ' + c.mono);
  });

  _drawTimeBand(ctx, c, vs, dur, refT, W, H, geom);
  _drawYAxis(ctx, c, maxAbs / gain, geom.mid, geom.amp, W, H);
  return { W: W, H: H, geom: geom, vs: vs, ve: ve, dur: dur, tStart: tStart, sr: sr, refT: refT, maxAbs: maxAbs, visPeak: visPeak };
}

// ── Spectrogram ─────────────────────────────────────────────────
// `view` is the absolute {start,end} window to crop to; null = full trace.
function drawSpectrogramCanvas(canvas, trace, eventTime, picks, view) {
  var sz = _sizeCanvas(canvas, 50);
  var ctx = canvas.getContext('2d');
  ctx.setTransform(sz.dpr, 0, 0, sz.dpr, 0, 0);

  if (!trace.spectrogram_b64) return;

  // Decode once per trace; later calls (zoom, pick edits) paint synchronously.
  if (!trace._specImg || trace._specImgSrc !== trace.spectrogram_b64) {
    var im = new Image();
    trace._specImg = im;
    trace._specImgSrc = trace.spectrogram_b64;
    // Paint whichever canvas the trace owns by the time the image decodes
    // (a reload may have replaced the one this call was given).
    im.onload = function() { drawSpectrogramCanvas(trace._specCanvas || canvas, trace, eventTime, picks, trace._specView !== undefined ? trace._specView : view); };
    im.src = 'data:image/png;base64,' + trace.spectrogram_b64;
    return;
  }
  trace._specView = view;
  if (trace._specImg.complete && trace._specImg.naturalWidth) {
    _paintSpectrogram(ctx, trace._specImg, trace, eventTime, picks, sz.w, sz.h, view);
  }
}

function _paintSpectrogram(ctx, img, trace, eventTime, picks, cssW, cssH, view) {
  ctx.clearRect(0, 0, cssW, cssH);
  var sr = trace.sampling_rate || 100;
  var fullStart = parseTimeStr(trace.starttime);
  var fullEnd = fullStart + (trace.data ? trace.data.length / sr : 0);
  var full = fullEnd - fullStart;
  var vs = view ? view.start : fullStart, ve = view ? view.end : fullEnd;
  var dur = ve - vs;
  if (full <= 0 || dur <= 0) return;
  // Image pixel x maps to time fullStart + 0.5 s + (x / imgW) * full: the
  // STFT centre offset the server bakes in. Crop the source rect to the
  // visible window.
  var imgW = img.naturalWidth, imgH = img.naturalHeight;
  function tToImgX(t) { return ((t - fullStart - 0.5) / full) * imgW; }
  var sx0 = tToImgX(vs), sx1 = tToImgX(ve);
  var cx0 = Math.max(0, sx0), cx1 = Math.min(imgW, sx1);
  if (cx1 > cx0) {
    var dx0 = ((cx0 - sx0) / (sx1 - sx0)) * cssW;
    var dx1 = ((cx1 - sx0) / (sx1 - sx0)) * cssW;
    ctx.drawImage(img, cx0, 0, cx1 - cx0, imgH, dx0, 0, dx1 - dx0, cssH);
  }

  // Frequency axis labels (right edge). Translucent black on light,
  // translucent white on dark so they read against any colormap density.
  ctx.fillStyle = _isLightTheme() ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.7)';
  ctx.font = '9px monospace';
  ctx.textAlign = 'right';
  var nyquist = sr / 2;
  var labels = [0, nyquist * 0.25, nyquist * 0.5, nyquist * 0.75, nyquist];
  var padTop = 10, padBot = 4;
  labels.forEach(function(freq, i) {
    var frac = i / (labels.length - 1);
    var y = (cssH - padBot) - frac * (cssH - padTop - padBot);
    ctx.fillText(freq.toFixed(0) + ' Hz', cssW - 3, y);
  });
  ctx.textAlign = 'left';

  // Pick lines (same time mapping as the waveform above)
  var picksToShow = picks || (trace.picks || []);
  picksToShow.forEach(function(pick) {
    if (!pick.time) return;
    var frac = (parseTimeStr(pick.time) - vs) / dur;
    if (frac < 0 || frac > 1) return;
    var px = frac * cssW;
    ctx.strokeStyle = pick.phase === 'P' ? cssColor('--pick-p') : cssColor('--pick-s');
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, cssH); ctx.stroke();
    ctx.setLineDash([]);
  });

  // Origin time line
  if (eventTime) {
    var frac2 = (parseTimeStr(eventTime) - vs) / dur;
    if (frac2 >= 0 && frac2 <= 1) {
      ctx.strokeStyle = cssColor('--text');
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(frac2 * cssW, 0); ctx.lineTo(frac2 * cssW, cssH); ctx.stroke();
      ctx.setLineDash([]);
    }
  }
}

// ── Zoomable trace viewer ───────────────────────────────────────
// One shared time window across every trace in a container, with mouse
// zoom (drag a span, Ctrl/Cmd+wheel about the cursor, double-click to fit),
// pan (Shift+wheel, horizontal wheel, ← →), amplitude gain (↑ ↓) and a
// per-trace / common scale toggle. Used by the Waveviewer tab and the event
// waveform popup; review mode has its own copy of this logic because
// picking owns the mouse there.
//
// cfg: { body: scroll container, readout: el for the window text,
//        fitBtn: button, scaleBtn: button, gainEl: el for "×2" text,
//        isActive: fn → whether keyboard shortcuts apply, minWindow: s }
function createWaveView(cfg) {
  var MIN_WINDOW = cfg.minWindow || 0.25;
  var wv = { view: null, gain: 1, scale: 'auto', entries: [], eventTime: null, refT: null };
  var redrawPending = false;
  var drag = null;              // {canvas, x0, x1}
  var hover = null;             // {entry, clientX}
  var hoverPending = false;

  function fullExtent() {
    var s = Infinity, e = -Infinity;
    wv.entries.forEach(function(en) {
      var tr = en.trace;
      if (!tr.data || !tr.data.length || !tr.starttime) return;
      var a = parseTimeStr(tr.starttime), b = a + tr.data.length / (tr.sampling_rate || 100);
      if (a < s) s = a;
      if (b > e) e = b;
    });
    return (s < e) ? { start: s, end: e } : null;
  }
  function current() { return wv.view || fullExtent(); }

  function setView(start, end) {
    var full = fullExtent();
    if (!full) return;
    var dur = Math.max(MIN_WINDOW, Math.min(end - start, full.end - full.start));
    if (start < full.start) start = full.start;
    if (start + dur > full.end) start = full.end - dur;
    if (dur >= (full.end - full.start) - 1e-6) wv.view = null;
    else wv.view = { start: start, end: start + dur };
    scheduleRedraw();
  }
  function zoomAt(t, factor) {
    var v = current(); if (!v) return;
    var dur = v.end - v.start, frac = (t - v.start) / dur, nd = dur * factor;
    setView(t - frac * nd, t - frac * nd + nd);
  }
  function pan(frac) {
    var v = current(); if (!v || !wv.view) return;
    var d = (v.end - v.start) * frac;
    setView(v.start + d, v.end + d);
  }
  function reset() { wv.view = null; scheduleRedraw(); }
  function setGain(g) { wv.gain = Math.max(1 / 8, Math.min(64, g)); scheduleRedraw(); }
  function toggleScale() { wv.scale = wv.scale === 'auto' ? 'common' : 'auto'; scheduleRedraw(); }

  function commonMax() {
    var v = current(); if (!v) return null;
    var m = 0;
    wv.entries.forEach(function(en) {
      var tr = en.trace; if (!tr.data || !tr.data.length) return;
      var sr = tr.sampling_rate || 100, t0 = parseTimeStr(tr.starttime);
      var p = _peakAbs(tr.data, Math.floor((v.start - t0) * sr), Math.ceil((v.end - t0) * sr));
      if (p > m) m = p;
    });
    return m || null;
  }

  function canvasToTime(canvas, clientX) {
    var rect = canvas.getBoundingClientRect();
    var v = current(); if (!v) return 0;
    var frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return v.start + frac * (v.end - v.start);
  }

  function drawEntry(en, cm) {
    var sz = _sizeCanvas(en.canvas, 100);
    var ref = wv.refT != null ? wv.refT : (wv.eventTime ? parseTimeStr(wv.eventTime) : null);
    en.geom = renderWaveformCanvas(en.canvas, en.trace, wv.eventTime, sz.w, sz.h, sz.dpr,
      { view: wv.view, maxAbs: wv.scale === 'common' ? cm : null, gain: wv.gain, refT: ref, hilite: en.hilite || null });
    if (en.spec) drawSpectrogramCanvas(en.spec, en.trace, wv.eventTime, null, wv.view);
  }

  function redraw() {
    var cm = wv.scale === 'common' ? commonMax() : null;
    wv.entries.forEach(function(en) { drawEntry(en, cm); });
    updateChrome();
  }
  function scheduleRedraw() {
    if (redrawPending) return;
    redrawPending = true;
    requestAnimationFrame(function() { redrawPending = false; redraw(); });
  }

  function updateChrome() {
    if (cfg.readout) {
      var v = wv.view;
      if (!v) cfg.readout.textContent = 'full window';
      else { var d = v.end - v.start; cfg.readout.textContent = (d >= 10 ? d.toFixed(0) : d >= 1 ? d.toFixed(1) : d.toFixed(2)) + ' s window'; }
    }
    if (cfg.fitBtn) cfg.fitBtn.disabled = !wv.view;
    if (cfg.scaleBtn) {
      cfg.scaleBtn.textContent = wv.scale === 'auto' ? 'Normalized' : 'True amplitude';
      cfg.scaleBtn.title = wv.scale === 'auto' ? 'Normalized: each trace scaled to its own peak. Click for true amplitude, one scale for all traces (T).' : 'True amplitude: one scale for all traces. Click to normalize each trace (T).';
    }
    if (cfg.gainEl) { cfg.gainEl.textContent = wv.gain === 1 ? '' : '×' + (wv.gain >= 1 ? wv.gain.toFixed(wv.gain % 1 ? 1 : 0) : wv.gain.toFixed(2)); }
  }

  function nearestPick(en, clientX) {
    var picks = en.trace.picks || [];
    if (!picks.length || !en.geom) return null;
    var rect = en.canvas.getBoundingClientRect();
    var tol = 6 / rect.width * en.geom.dur;
    var t = canvasToTime(en.canvas, clientX), best = null, bd = Infinity;
    picks.forEach(function(p) { var d = Math.abs(parseTimeStr(p.time) - t); if (d < tol && d < bd) { bd = d; best = p; } });
    return best;
  }

  function paintHover() {
    hoverPending = false;
    if (!hover) return;
    var en = hover.entry, cm = wv.scale === 'common' ? commonMax() : null;
    var pk = nearestPick(en, hover.clientX);
    en.hilite = pk;
    drawEntry(en, cm);
    if (!en.geom) return;
    var g = en.geom, ctx = en.canvas.getContext('2d'), c = _waveColors();
    var rect = en.canvas.getBoundingClientRect();
    var pxX = hover.clientX - rect.left;
    if (pxX < 0 || pxX > rect.width) return;
    var cx = (pxX / rect.width) * g.W;
    var t = g.vs + (pxX / rect.width) * g.dur;
    ctx.strokeStyle = c.accent; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(cx, g.geom.top); ctx.lineTo(cx, g.geom.bottom); ctx.stroke(); ctx.setLineDash([]);
    var text;
    if (pk) {
      text = pk.phase + (pk.probability != null ? ' ' + Math.round(pk.probability * 100) + '%' : '') + '  ' + _formatTimeOffset(parseTimeStr(pk.time) - g.refT, 0.001) + '  ' + fmtClockMs(parseTimeStr(pk.time));
    } else {
      var i = Math.round((t - g.tStart) * g.sr);
      var amp = (i >= 0 && i < en.trace.data.length) ? _formatSI(en.trace.data[i]) + ' m/s' : '';
      text = _formatTimeOffset(t - g.refT, 0.001) + '  ' + fmtClockMs(t) + (amp ? '  ' + amp : '');
    }
    _drawCursorInfo(ctx, g.W, cx, text, pk ? (pk.phase === 'P' ? c.pickP : c.pickS) : c.accent, c.mono);
  }

  function bind(en) {
    var canvas = en.canvas;
    canvas.addEventListener('mousedown', function(e) {
      if (e.button !== 0) return;
      drag = { canvas: canvas, x0: e.clientX, x1: e.clientX, en: en };
      e.preventDefault();
    });
    canvas.addEventListener('mousemove', function(e) {
      if (drag && drag.canvas === canvas) {
        drag.x1 = e.clientX;
        drawEntry(en, wv.scale === 'common' ? commonMax() : null);
        if (!en.geom) return;
        var rect = canvas.getBoundingClientRect(), g = en.geom, ctx = canvas.getContext('2d'), c = _waveColors();
        var a = ((drag.x0 - rect.left) / rect.width) * g.W, b = ((e.clientX - rect.left) / rect.width) * g.W;
        ctx.fillStyle = 'rgba(37, 99, 235, 0.15)';
        ctx.fillRect(Math.min(a, b), g.geom.top, Math.abs(b - a), g.geom.bottom - g.geom.top);
        var dt = Math.abs(canvasToTime(canvas, drag.x1) - canvasToTime(canvas, drag.x0));
        _drawCursorInfo(ctx, g.W, Math.max(a, b), 'Δ ' + dt.toFixed(3) + ' s', c.trace, c.mono);
        return;
      }
      hover = { entry: en, clientX: e.clientX };
      if (!hoverPending) { hoverPending = true; requestAnimationFrame(paintHover); }
    });
    canvas.addEventListener('mouseleave', function() {
      hover = null; en.hilite = null;
      if (drag && drag.canvas === canvas) drag = null;
      drawEntry(en, wv.scale === 'common' ? commonMax() : null);
    });
    canvas.addEventListener('mouseup', function(e) {
      if (!drag || drag.canvas !== canvas) return;
      var d = drag; drag = null;
      if (Math.abs(e.clientX - d.x0) >= 4) {
        var t0 = canvasToTime(canvas, d.x0), t1 = canvasToTime(canvas, e.clientX);
        setView(Math.min(t0, t1), Math.max(t0, t1));
      } else {
        drawEntry(en, wv.scale === 'common' ? commonMax() : null);
      }
    });
    canvas.addEventListener('dblclick', function(e) { e.preventDefault(); reset(); });
    canvas.addEventListener('wheel', function(e) {
      var horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        zoomAt(canvasToTime(canvas, e.clientX), e.deltaY > 0 ? 1.25 : 0.8);
      } else if (e.shiftKey || horizontal) {
        if (!wv.view) return;
        e.preventDefault();
        var dd = horizontal ? e.deltaX : e.deltaY;
        pan(Math.max(-0.5, Math.min(0.5, dd / 600)));
      }
    }, { passive: false });
    if (en.spec) {
      en.spec.addEventListener('wheel', function(e) {
        if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomAt(canvasToTime(canvas, e.clientX), e.deltaY > 0 ? 1.25 : 0.8); }
      }, { passive: false });
      en.spec.addEventListener('dblclick', function(e) { e.preventDefault(); reset(); });
    }
  }

  // Public API
  wv.clear = function(eventTime) { wv.entries = []; wv.view = null; wv.eventTime = eventTime || null; updateChrome(); };
  wv.add = function(canvas, spec, trace) {
    var en = { canvas: canvas, spec: spec || null, trace: trace, geom: null, hilite: null };
    wv.entries.push(en);
    bind(en);
    drawEntry(en, wv.scale === 'common' ? commonMax() : null);
    return en;
  };
  wv.redraw = scheduleRedraw;
  wv.reset = reset;
  wv.setView = setView;
  wv.zoomAt = zoomAt;
  wv.pan = pan;
  wv.current = current;
  wv.toggleScale = toggleScale;
  wv.setGain = setGain;
  wv.handleKey = function(e) {
    // Returns true when the key was consumed.
    var k = e.key;
    if (k === '+' || k === '=') { var v1 = current(); if (v1) zoomAt((v1.start + v1.end) / 2, 0.5); }
    else if (k === '-' || k === '_') { var v2 = current(); if (v2) zoomAt((v2.start + v2.end) / 2, 2); }
    else if (k === '0') reset();
    else if (k === 'ArrowLeft') pan(-0.2);
    else if (k === 'ArrowRight') pan(0.2);
    else if (k === 'ArrowUp') setGain(wv.gain * 1.5);
    else if (k === 'ArrowDown') setGain(wv.gain / 1.5);
    else if (k === 't' || k === 'T') toggleScale();
    else return false;
    e.preventDefault();
    return true;
  };

  if (cfg.fitBtn) cfg.fitBtn.addEventListener('click', reset);
  if (cfg.scaleBtn) cfg.scaleBtn.addEventListener('click', toggleScale);
  if (cfg.isActive) {
    document.addEventListener('keydown', function(e) {
      if (!cfg.isActive()) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      var tag = e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (document.querySelector('.modal-overlay.open')) return;
      wv.handleKey(e);
    });
  }
  // Canvases are sized to their CSS box; redraw when the container resizes
  // instead of letting the browser stretch the bitmap.
  if (cfg.body && window.ResizeObserver) {
    var ro = new ResizeObserver(function() { if (wv.entries.length) scheduleRedraw(); });
    ro.observe(cfg.body);
  }
  updateChrome();
  return wv;
}

// Compact row for a trace that has no samples (missing file, gap, retired).
// ── Band-pass presets ───────────────────────────────────────────
// Standard monitoring bands for a 100 sps local network, shared by review
// mode, the Waveviewer and the event popup. fmin alone is a high-pass and
// both corners a band-pass (the API chooses the filter from what is sent;
// 4 corners, zero phase). 'custom' reveals the two corner inputs.
var WAVE_FILTERS = [
  { id: 'raw',    label: 'Raw',                  fmin: null, fmax: null, title: 'No filter' },
  { id: 'hp1',    label: 'HP 1 Hz',              fmin: 1,    fmax: null, title: 'High-pass 1 Hz: removes microseism and long-period drift, keeps everything above' },
  { id: 'rg',     label: '0.5\u20132 Hz \u00b7 Rg / blast',fmin: 0.5, fmax: 2,  title: 'Rg surface wave from shallow sources (quarry blasts): 0.5\u20132 s periods; cuts body-wave and cultural energy above 2 Hz' },
  { id: 'reg',    label: '0.5\u20135 Hz \u00b7 Regional',  fmin: 0.5, fmax: 5,  title: 'Regional events beyond ~100 km: low-frequency energy, cuts cultural noise' },
  { id: 'loc',    label: '1\u201310 Hz \u00b7 Local',      fmin: 1,   fmax: 10, title: 'General local-earthquake band' },
  { id: 'loc2',   label: '2\u201320 Hz \u00b7 Small local',fmin: 2,   fmax: 20, title: 'Small nearby events: drops microseism and traffic rumble, keeps the sharp onset' },
  { id: 'hf',     label: '5\u201330 Hz \u00b7 Onsets',     fmin: 5,   fmax: 30, title: 'Sharpest P onsets for picking very local events' },
  { id: 'custom', label: 'Custom\u2026',          custom: true, title: 'Enter your own corners (Hz)' },
];
function wfFilterGet(id) {
  for (var i = 0; i < WAVE_FILTERS.length; i++) if (WAVE_FILTERS[i].id === id) return WAVE_FILTERS[i];
  return WAVE_FILTERS[0];
}
function wfFilterFill(sel) {
  if (!sel || sel.options.length) return;
  sel.innerHTML = WAVE_FILTERS.map(function(f) {
    return '<option value="' + f.id + '" title="' + esc(f.title || '') + '">' + esc(f.label) + '</option>';
  }).join('');
  sel.title = wfFilterGet(sel.value).title || '';
}
// Show the corner inputs only for Custom.
function wfFilterSyncCustom(sel, wrap) {
  if (!sel) return;
  var f = wfFilterGet(sel.value);
  if (wrap) wrap.hidden = !f.custom;
  sel.title = f.title || '';
}
// {id, fmin, fmax, query, error} from the select plus the custom inputs.
function wfFilterRead(sel, minEl, maxEl) {
  var f = wfFilterGet(sel ? sel.value : 'raw'), fmin = f.fmin, fmax = f.fmax, err = null;
  if (f.custom) {
    fmin = parseFloat(minEl && minEl.value); fmax = parseFloat(maxEl && maxEl.value);
    if (!(fmin > 0)) fmin = null;
    if (!(fmax > 0)) fmax = null;
    if (fmin == null && fmax == null) err = 'Custom filter: enter at least one corner frequency.';
    else if (fmin != null && fmax != null && fmin >= fmax) err = 'Custom filter: the low corner must be below the high corner.';
    else if ((fmax != null && fmax > 50) || (fmin != null && fmin > 50)) err = 'Custom filter: corners must be 50 Hz or less.';
  }
  var q = '';
  if (!err && fmin != null) q += '&freqmin=' + fmin;
  if (!err && fmax != null) q += '&freqmax=' + fmax;
  return { id: f.id, fmin: fmin, fmax: fmax, query: q, error: err };
}
function wfFilterState(sel, minEl, maxEl) {
  return { id: sel ? sel.value : 'raw', fmin: minEl ? minEl.value : '', fmax: maxEl ? maxEl.value : '' };
}
function wfFilterRestore(sel, minEl, maxEl, wrap, saved) {
  if (!sel) return;
  if (saved && saved.id && wfFilterGet(saved.id).id === saved.id) sel.value = saved.id;
  if (minEl && saved) minEl.value = saved.fmin || '';
  if (maxEl && saved) maxEl.value = saved.fmax || '';
  wfFilterSyncCustom(sel, wrap);
}

function _noDataRow(tr, cls) {
  var div = document.createElement('div');
  div.className = cls + ' no-data';
  var label = document.createElement('div');
  label.className = cls + '-label';
  label.innerHTML = esc(tr.network + '.' + tr.station + (tr.channel ? '.' + tr.channel : '')) +
    ' <span class="no-data-badge">' + esc(tr.error || 'No data') + '</span>';
  div.appendChild(label);
  return div;
}

// ── Event waveform popup (Catalog › W, map popup) ───────────────
var currentWaveformEventId = null;
var wfView = null;

function _wfTraceSummary(tr) {
  if (!tr.picks || !tr.picks.length) return '';
  var p = tr.picks.filter(function(x) { return x.phase === 'P'; }).length;
  var s = tr.picks.filter(function(x) { return x.phase === 'S'; }).length;
  return ' <span class="wf-pickinfo">' + (p ? p + 'P' : '') + (p && s ? ' + ' : '') + (s ? s + 'S' : '') + '</span>';
}

function _renderWfTrace(tr, eventTime, container) {
  if (!tr.data || !tr.data.length) { container.appendChild(_noDataRow(tr, 'waveform-trace')); return; }
  var div = document.createElement('div');
  div.className = 'waveform-trace';
  var label = document.createElement('div');
  label.className = 'waveform-trace-label';
  label.innerHTML = esc(tr.network + '.' + tr.station + '.' + tr.channel) + _wfTraceSummary(tr);
  div.appendChild(label);
  var canvas = document.createElement('canvas');
  div.appendChild(canvas);
  var specCanvas = null;
  if (tr.spectrogram_b64) {
    specCanvas = document.createElement('canvas');
    specCanvas.className = 'spectrogram-canvas';
    div.appendChild(specCanvas);
    tr._specCanvas = specCanvas;
  }
  container.appendChild(div);
  wfView.add(canvas, specCanvas, tr);
}

function _wfEnsureView() {
  if (wfView) return;
  wfView = createWaveView({
    body: document.getElementById('wf-body'),
    readout: document.getElementById('wf-zoom'),
    fitBtn: document.getElementById('wf-zoom-reset'),
    scaleBtn: document.getElementById('wf-scale'),
    gainEl: document.getElementById('wf-gain'),
    isActive: function() {
      return document.getElementById('waveform-overlay').classList.contains('visible') &&
        !document.getElementById('review-overlay').classList.contains('visible');
    },
  });
}

function showEventWaveforms(eventId) {
  _wfEnsureView();
  currentWaveformEventId = eventId;
  var overlay = document.getElementById('waveform-overlay');
  var body = document.getElementById('wf-body');
  var title = document.getElementById('wf-title');
  title.textContent = 'Waveforms — ' + eventId;
  body.innerHTML = '<div class="empty-state">Loading waveforms...</div>';
  overlay.classList.add('visible');
  wfView.clear(null);

  var channel = document.getElementById('wf-channel').value;
  var before = document.getElementById('wf-before').value;
  var after = document.getElementById('wf-after').value;
  var showSpec = document.getElementById('wf-spectrogram').checked;
  var flt = wfFilterRead(document.getElementById('wf-filter'));

  if (channel === '3C') {
    // Fetch all 3 components and group by station
    var channels3 = ['EHZ', 'EHN', 'EHE'];
    var baseUrl = '/api/event/' + encodeURIComponent(eventId) + '/waveforms?window_before=' + before + '&window_after=' + after + '&spectrogram=' + showSpec + flt.query;
    Promise.all(channels3.map(function(ch) {
      return fetchJSON(baseUrl + '&channel=' + ch);
    })).then(function(results) {
      if (currentWaveformEventId !== eventId) return;
      body.innerHTML = '';
      var eventTime = results[0].event_time;
      wfView.clear(eventTime);
      var stationOrder = (results[0].traces || []).map(function(t) { return t.network + '.' + t.station; });
      var traceMap = {};
      results.forEach(function(data, ci) {
        (data.traces || []).forEach(function(tr) {
          var key = tr.network + '.' + tr.station;
          if (!traceMap[key]) traceMap[key] = {};
          traceMap[key][channels3[ci]] = tr;
          if (stationOrder.indexOf(key) === -1) stationOrder.push(key);
        });
      });
      if (stationOrder.length === 0) {
        body.innerHTML = '<div class="empty-state">No waveform data available.</div>';
        return;
      }
      stationOrder.forEach(function(staKey) {
        var group = document.createElement('div');
        group.className = 'review-trace-group';
        var groupLabel = document.createElement('div');
        groupLabel.className = 'group-label';
        groupLabel.textContent = staKey;
        group.appendChild(groupLabel);
        channels3.forEach(function(ch) {
          var tr = traceMap[staKey] && traceMap[staKey][ch];
          if (tr) _renderWfTrace(tr, eventTime, group);
        });
        body.appendChild(group);
      });
    }).catch(function() {
      body.innerHTML = '<div class="empty-state">Failed to load waveforms.</div>';
    });
  } else {
    fetchJSON('/api/event/' + encodeURIComponent(eventId) + '/waveforms?channel=' + channel + '&window_before=' + before + '&window_after=' + after + '&spectrogram=' + showSpec + flt.query)
      .then(function(data) {
        if (currentWaveformEventId !== eventId) return;
        if (!data.traces || data.traces.length === 0) {
          body.innerHTML = '<div class="empty-state">No waveform data available.</div>';
          return;
        }
        body.innerHTML = '';
        wfView.clear(data.event_time);
        data.traces.forEach(function(tr) { _renderWfTrace(tr, data.event_time, body); });
      })
      .catch(function() {
        body.innerHTML = '<div class="empty-state">Failed to load waveforms.</div>';
      });
  }
}

document.getElementById('wf-close').addEventListener('click', function() {
  document.getElementById('waveform-overlay').classList.remove('visible');
});
// Popup controls apply at once.
['wf-channel', 'wf-before', 'wf-after', 'wf-spectrogram'].forEach(function(id) {
  document.getElementById(id).addEventListener('change', function() {
    if (currentWaveformEventId) showEventWaveforms(currentWaveformEventId);
  });
});
// Filter preset: remembered, reloads the open event.
(function() {
  var sel = document.getElementById('wf-filter');
  if (!sel) return;
  wfFilterFill(sel);
  wfFilterRestore(sel, null, null, null, { id: prefGet('wf.filter', 'raw') });
  sel.addEventListener('change', function() {
    wfFilterSyncCustom(sel, null);
    prefSet('wf.filter', sel.value);
    if (currentWaveformEventId) showEventWaveforms(currentWaveformEventId);
  });
})();
document.getElementById('wf-review').addEventListener('click', function() {
  if (!currentWaveformEventId) return;
  document.getElementById('waveform-overlay').classList.remove('visible');
  openReviewMode(currentWaveformEventId);
});
