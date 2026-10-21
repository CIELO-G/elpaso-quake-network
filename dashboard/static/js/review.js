/* El Paso Seismic Monitor — review.js
 * Review mode: traces, picking, undo/redo, relocation, review map, pick
 * table, queue. Draws with the shared primitives in waveforms.js.
 *
 * Time model: every canvas shows the same RELATIVE window
 * (reviewState.view = {start, end} seconds, null = everything) measured
 * from a per-trace reference time. Align = OT puts the reference at the
 * catalog origin time for every trace, so the window is one absolute
 * span. Align = P puts it at each station's P pick (or its predicted P),
 * which lines the onsets up vertically like a record section.
 *
 * Classic script sharing one global scope with its siblings; no build step.
 * Load order is fixed in index.html (definitions first, boot.js last):
 *   theme-chrome.js → map.js → util.js → monitor.js → pipeline-panels.js → filters-polling.js → tabs.js → helicorder.js → catalog.js → waveforms.js → review.js → waveviewer.js → pipeline-control.js → boot.js
 */

// ── State ───────────────────────────────────────────────────────
var reviewState = {
  eventId: null,
  eventTime: null,
  eventLat: null,
  eventLon: null,
  eventInfo: null,       // catalog row from /api/event (depth, ML, status…)
  traces: [],
  picks: [],
  relocated: false,
  locationResult: null,
  magnitudeResult: null,
  residuals: [],         // from the last relocation: [{station, phase, residual_s, …}]
  dirty: true,           // picks changed since the last relocation
  pickMode: 'addP',
  picksModified: false,  // unsaved edits
  dragPick: null,
  dragCanvas: null,
  undoStack: [],
  redoStack: [],
  view: null,            // relative window {start, end} in s; null = full
  align: prefGet('rv.align', 'ot'),   // 'ot' | 'p'
  scale: prefGet('rv.scale', 'auto'), // 'auto' (per trace) | 'common'
  gain: 1,
  zoomDrag: null,        // {canvas, x0, x1} while dragging a zoom span
  _hiPick: null,         // pick object under the cursor / hovered row
  _commonMax: null,
};

var RV_MIN_WINDOW = 0.25;   // seconds; ~2.5 ms per pixel on a 1000 px canvas
// Display-only velocities for the Tp / Ts guide lines (the locator uses
// NonLinLoc's travel-time grids; these just place a hint on the canvas).
var RV_VP = 5.0, RV_VS = 2.89;

function _rvEl(id) { return document.getElementById(id); }

// ── Location + prediction helpers ───────────────────────────────
function _rvBestLoc() {
  var r = reviewState.locationResult;
  if (r && r.latitude != null && r.longitude != null) {
    return { lat: r.latitude, lon: r.longitude, depth: r.depth_km || 0, time: r.time || reviewState.eventTime };
  }
  if (reviewState.eventLat != null && reviewState.eventLon != null) {
    var info = reviewState.eventInfo;
    return { lat: reviewState.eventLat, lon: reviewState.eventLon, depth: (info && info.depth_km != null) ? info.depth_km : 0, time: reviewState.eventTime };
  }
  return null;
}

function _rvDistKm(tr) {
  var loc = _rvBestLoc();
  if (!loc || tr.latitude == null || tr.longitude == null) return null;
  return haversine_km(loc.lat, loc.lon, tr.latitude, tr.longitude);
}

// Predicted P / S arrival (epoch s) at a trace's station from the best
// location, or null without coordinates.
function _rvPredicted(tr) {
  var loc = _rvBestLoc();
  if (!loc || tr.latitude == null || tr.longitude == null || !loc.time) return null;
  var h = haversine_km(loc.lat, loc.lon, tr.latitude, tr.longitude);
  var r = Math.sqrt(h * h + loc.depth * loc.depth);
  var t0 = parseTimeStr(loc.time);
  return { tp: t0 + r / RV_VP, ts: t0 + r / RV_VS, dist: h };
}

function _rvStationPicks(net, sta) {
  return reviewState.picks.filter(function(p) { return p.station === sta && p.network === net; });
}

// Reference time (epoch s) a trace's window is measured from.
function _rvRef(tr) {
  var ot = reviewState.eventTime ? parseTimeStr(reviewState.eventTime) : parseTimeStr(tr.starttime);
  if (reviewState.align !== 'p') return ot;
  var best = null;
  _rvStationPicks(tr.network, tr.station).forEach(function(p) {
    if (p.phase !== 'P') return;
    var t = parseTimeStr(p.time);
    if (best === null || t < best) best = t;
  });
  if (best !== null) return best;
  var pred = _rvPredicted(tr);
  return pred ? pred.tp : ot;
}

// Union of every trace's extent, relative to its reference.
function _rvFullExtent() {
  var s = Infinity, e = -Infinity;
  reviewState.traces.forEach(function(tr) {
    if (!tr.data || !tr.data.length || !tr.starttime) return;
    var ref = _rvRef(tr);
    var a = parseTimeStr(tr.starttime) - ref, b = a + tr.data.length / (tr.sampling_rate || 100);
    if (a < s) s = a;
    if (b > e) e = b;
  });
  return (s < e) ? { start: s, end: e } : null;
}

function _rvCurrentView() { return reviewState.view || _rvFullExtent(); }

// Absolute window for one trace (what its canvas shows).
function _getTraceView(tr) {
  var tStart = parseTimeStr(tr.starttime);
  var sr = tr.sampling_rate || 100;
  var tEnd = tStart + (tr.data ? tr.data.length / sr : 0);
  var ref = _rvRef(tr);
  var v = _rvCurrentView() || { start: tStart - ref, end: tEnd - ref };
  return { start: ref + v.start, end: ref + v.end, dur: v.end - v.start, fullStart: tStart, fullEnd: tEnd, ref: ref };
}

// ── Zoom / pan / scale ──────────────────────────────────────────
function rvSetView(start, end) {
  var full = _rvFullExtent();
  if (!full) return;
  var dur = Math.max(RV_MIN_WINDOW, Math.min(end - start, full.end - full.start));
  if (start < full.start) start = full.start;
  if (start + dur > full.end) start = full.end - dur;
  if (dur >= (full.end - full.start) - 1e-6) reviewState.view = null;
  else reviewState.view = { start: start, end: start + dur };
  _rvScheduleRedraw();
}

// Zoom by `factor` (<1 in, >1 out) keeping relative time `tRel` under the cursor.
function rvZoomAt(tRel, factor) {
  var v = _rvCurrentView();
  if (!v) return;
  var dur = v.end - v.start;
  var frac = (tRel - v.start) / dur;
  var nd = dur * factor;
  rvSetView(tRel - frac * nd, tRel - frac * nd + nd);
}

function rvPan(fracOfWindow) {
  var v = _rvCurrentView();
  if (!v || !reviewState.view) return;
  var d = (v.end - v.start) * fracOfWindow;
  rvSetView(v.start + d, v.end + d);
}

function rvResetView() {
  reviewState.view = null;
  _rvScheduleRedraw();
}

function rvSetAlign(mode) {
  if (mode !== 'ot' && mode !== 'p') return;
  reviewState.align = mode;
  prefSet('rv.align', mode);
  reviewState.view = null;        // the relative frame changed; refit
  _rvSyncViewControls();
  _rvScheduleRedraw();
}

function rvSetScale(mode) {
  reviewState.scale = mode === 'common' ? 'common' : 'auto';
  prefSet('rv.scale', reviewState.scale);
  _rvSyncViewControls();
  _rvScheduleRedraw();
}

function rvSetGain(g) {
  reviewState.gain = Math.max(1 / 8, Math.min(64, g));
  _rvSyncViewControls();
  _rvScheduleRedraw();
}

function _rvCommonMax() {
  var m = 0;
  reviewState.traces.forEach(function(tr) {
    if (!tr.data || !tr.data.length) return;
    var v = _getTraceView(tr), sr = tr.sampling_rate || 100;
    var p = _peakAbs(tr.data, Math.floor((v.start - v.fullStart) * sr), Math.ceil((v.end - v.fullStart) * sr));
    if (p > m) m = p;
  });
  return m || null;
}

var _rvRedrawPending = false;
function _rvScheduleRedraw() {
  if (_rvRedrawPending) return;
  _rvRedrawPending = true;
  requestAnimationFrame(function() {
    _rvRedrawPending = false;
    _rvRedrawAll();
  });
}

function _rvRedrawAll() {
  reviewState._commonMax = reviewState.scale === 'common' ? _rvCommonMax() : null;
  redrawAllReviewCanvases();
  reviewState.traces.forEach(function(tr) {
    if (!tr._specCanvas) return;
    var v = _getTraceView(tr);
    drawSpectrogramCanvas(tr._specCanvas, tr, reviewState.eventTime, _rvStationPicks(tr.network, tr.station), { start: v.start, end: v.end });
  });
  _rvUpdateZoomReadout();
}

function _rvUpdateZoomReadout() {
  var el = _rvEl('rv-zoom');
  var btn = _rvEl('rv-zoom-reset');
  if (!el) return;
  var v = reviewState.view;
  if (!v) { el.textContent = 'full window'; if (btn) btn.disabled = true; }
  else {
    var d = v.end - v.start;
    el.textContent = (d >= 10 ? d.toFixed(0) : d >= 1 ? d.toFixed(1) : d.toFixed(2)) + ' s window';
    if (btn) btn.disabled = false;
  }
}

function _rvSyncViewControls() {
  document.querySelectorAll('#rv-align .seg-btn').forEach(function(b) { b.classList.toggle('active', b.getAttribute('data-align') === reviewState.align); });
  document.querySelectorAll('#rv-scale .seg-btn').forEach(function(b) { b.classList.toggle('active', b.getAttribute('data-scale') === reviewState.scale); });
  var g = _rvEl('rv-gain');
  if (g) {
    var gv = reviewState.gain;
    g.textContent = gv === 1 ? '×1' : '×' + (gv >= 1 ? gv.toFixed(gv % 1 ? 1 : 0) : gv.toFixed(2));
    g.classList.toggle('is-default', gv === 1);
  }
  var body = _rvEl('rv-body');
  if (body) body.classList.toggle('mode-zoom', reviewState.pickMode === 'zoom');
}

// ── Cursor crosshair + live readout ─────────────────────────────
// One throttled redraw per animation frame.
var _activeCrosshair = null;  // { canvas, trace, clientX }
var _crosshairPending = false;

function _scheduleCrosshair(canvas, trace, clientX) {
  // Spectrogram canvases are painted from a decoded PNG; the crosshair only
  // lives on waveform canvases. Picking still works on both.
  if (canvas.classList && canvas.classList.contains('spectrogram-canvas')) return;
  _activeCrosshair = { canvas: canvas, trace: trace, clientX: clientX };
  if (_crosshairPending) return;
  _crosshairPending = true;
  requestAnimationFrame(function() {
    _crosshairPending = false;
    if (!_activeCrosshair) return;
    var a = _activeCrosshair;
    var near = findNearestPick(a.canvas, a.clientX, a.trace);
    var hi = near ? near.pick : null;
    if (hi !== reviewState._hiPick) { reviewState._hiPick = hi; }
    if (!reviewState.dragPick) a.canvas.style.cursor = (hi && _rvIsAddMode()) ? 'grab' : '';
    drawReviewCanvas(a.canvas, a.trace);
    _drawCursorCrosshair(a.canvas, a.trace, a.clientX, hi);
  });
}

function _drawCursorCrosshair(canvas, trace, clientX, hiPick) {
  var g = canvas._rvGeom;
  if (!g) return;
  var ctx = canvas.getContext('2d');
  var c = _waveColors();
  var rect = canvas.getBoundingClientRect();
  var pxX = clientX - rect.left;
  if (pxX < 0 || pxX > rect.width) return;
  var cx = (pxX / rect.width) * g.W;
  var tCursor = g.vs + (pxX / rect.width) * g.dur;

  ctx.strokeStyle = c.accent;
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 3]);
  ctx.beginPath(); ctx.moveTo(cx, g.geom.top); ctx.lineTo(cx, g.geom.bottom); ctx.stroke();
  ctx.setLineDash([]);

  var prefix = reviewState.align === 'p' ? 'P' : '';
  var text, color;
  if (hiPick) {
    var pt = parseTimeStr(hiPick.time);
    text = hiPick.phase + (hiPick.manual || hiPick.probability == null ? '' : ' ' + Math.round(hiPick.probability * 100) + '%') +
      '  ' + prefix + _formatTimeOffset(pt - g.ref, 0.001) + '  ' + fmtClockMs(pt);
    color = hiPick.phase === 'P' ? c.pickP : c.pickS;
  } else {
    var i = Math.round((tCursor - g.tStart) * g.sr);
    var amp = (trace.data && i >= 0 && i < trace.data.length) ? _formatSI(trace.data[i]) + ' m/s' : '';
    text = prefix + _formatTimeOffset(tCursor - g.ref, 0.001) + '  ' + fmtClockMs(tCursor) + (amp ? '  ' + amp : '');
    color = c.accent;
  }
  _drawCursorInfo(ctx, g.W, cx, text, color, c.mono);
}

// ── Open / load ─────────────────────────────────────────────────
function openReviewMode(eventId) {
  updateReviewQueueCount();
  reviewState.eventId = eventId;
  reviewState.eventInfo = null;
  reviewState.picks = [];
  reviewState.relocated = false;
  reviewState.locationResult = null;
  reviewState.magnitudeResult = null;
  reviewState.residuals = [];
  reviewState.dirty = true;
  reviewState.picksModified = false;
  reviewState.undoStack = [];
  reviewState.redoStack = [];
  reviewState.view = null;
  reviewState.gain = 1;
  reviewState._hiPick = null;
  _rvEl('rv-results').hidden = true;
  _rvEl('rv-unsaved-dot').classList.remove('active');
  _rvEl('rv-title').innerHTML = 'Review — ' + esc(eventId);
  _rvEl('rv-meta').innerHTML = '';
  _rvEl('review-overlay').classList.add('visible');
  updateUndoButtons();
  _rvSyncViewControls();
  _rvSyncButtons();
  // Reset map state on open and initialize
  if (reviewMapLayers) reviewMapLayers.clearLayers();
  if (!reviewMap) initReviewMap();
  setTimeout(function() { if (reviewMap) reviewMap.invalidateSize(); }, 100);
  _rvEl('rv-event-type').value = 'undetermined';
  _rvLoadEventInfo();
  loadReviewWaveforms();
}

// Catalog facts for the header: status pill, time, ML, depth, picks, chips.
function _rvLoadEventInfo() {
  var id = reviewState.eventId;
  fetchJSON('/api/event/' + encodeURIComponent(id)).then(function(data) {
    if (!data || !data.event || reviewState.eventId !== id) return;
    var e = data.event;
    reviewState.eventInfo = e;
    _rvEl('rv-event-type').value = e.event_type || 'undetermined';
    _rvEl('rv-title').innerHTML = 'Review — ' + esc(id) + ' ' + statusPill(e);
    var parts = [];
    if (e.time) parts.push('<span class="mono">' + esc(String(e.time).slice(0, 19).replace('T', ' ')) + ' UTC</span>');
    if (e.magnitude != null) parts.push('ML ' + Number(e.magnitude).toFixed(2) + (e.ml_err != null ? ' ±' + Number(e.ml_err).toFixed(2) : ''));
    if (e.depth_km != null) parts.push(Number(e.depth_km).toFixed(1) + ' km');
    if (e.num_picks != null) parts.push(e.num_picks + ' picks');
    if (e.legacy_id) parts.push('<span title="Former ID">was ' + esc(e.legacy_id) + '</span>');
    var chips = (e.event_type ? typePill(e.event_type) : '') + detectorChip(e) + triageChip(e);
    _rvEl('rv-meta').innerHTML = parts.join(' <span class="rv-sep">·</span> ') + (chips ? ' ' + chips : '');
    _rvRenderResults();     // deltas depend on the catalog row
  }).catch(function() {});
}

function loadReviewWaveforms() {
  var flt = wfFilterRead(_rvEl('rv-filter'), _rvEl('rv-fmin'), _rvEl('rv-fmax'));
  if (flt.error) { showNotice(flt.error, 'warn'); return; }
  prefSet('rv.filter', wfFilterState(_rvEl('rv-filter'), _rvEl('rv-fmin'), _rvEl('rv-fmax')));
  var body = _rvEl('rv-body');
  body.innerHTML = '<div class="empty-state">Loading all station waveforms...</div>';
  reviewState.view = null;     // a new before/after window invalidates the zoom
  _rvUpdateZoomReadout();

  var channel = _rvEl('rv-channel').value;
  var before = _rvEl('rv-before').value || 10;
  var after = _rvEl('rv-after').value || 60;
  var showSpec = _rvEl('rv-spectrogram').checked;
  var url = '/api/event/' + encodeURIComponent(reviewState.eventId) + '/waveforms/all?channel=' + channel + '&window_before=' + before + '&window_after=' + after + '&max_samples=100000&spectrogram=' + showSpec + flt.query;

  var id = reviewState.eventId;
  fetchJSON(url).then(function(data) {
    if (reviewState.eventId !== id) return;
    reviewState.eventTime = data.event_time;
    reviewState.eventLat = data.event_latitude;
    reviewState.eventLon = data.event_longitude;
    reviewState.traces = data.traces || [];

    // Sort traces by distance from the best location (closest first)
    var loc = _rvBestLoc();
    if (loc) {
      reviewState.traces.sort(function(a, b) {
        var dA = (a.latitude != null && a.longitude != null) ? haversine_km(loc.lat, loc.lon, a.latitude, a.longitude) : 99999;
        var dB = (b.latitude != null && b.longitude != null) ? haversine_km(loc.lat, loc.lon, b.latitude, b.longitude) : 99999;
        return dA - dB;
      });
    }

    // Import existing picks if we haven't edited yet
    if (reviewState.picks.length === 0) {
      var seenPicks = {};
      data.traces.forEach(function(tr) {
        (tr.picks || []).forEach(function(p) {
          if (!p.time) return;
          var dedupKey = tr.network + '.' + tr.station + '.' + p.phase + '.' + p.time;
          if (seenPicks[dedupKey]) return;
          seenPicks[dedupKey] = true;
          reviewState.picks.push({
            network: tr.network,
            station: tr.station,
            channel: p.channel || tr.channel,
            phase: p.phase,
            time: p.time,
            probability: p.probability || 0.8,
            amplitude: p.amplitude || 0,
          });
        });
      });
    }

    renderReviewTraces();
    _rvAfterPicksChanged(false);
    if (reviewMap) reviewMap.invalidateSize();
    updateReviewMap();
  }).catch(function(err) {
    body.innerHTML = '<div class="empty-state">Failed to load waveforms: ' + esc(err.message || err) + '</div>';
  });
}

// ── Trace list ──────────────────────────────────────────────────
function _rvDistLabel(tr) {
  var d = _rvDistKm(tr);
  return d == null ? '' : '<span class="rv-dist">' + d.toFixed(1) + ' km</span>';
}

// Pick summary for a station: "P +3.27  S +4.84" with residual chips after
// a relocation. Filled into every .rv-picksum[data-sum="NET.STA"].
function _rvStationSummaryHTML(net, sta) {
  var picks = _rvStationPicks(net, sta).slice().sort(function(a, b) { return parseTimeStr(a.time) - parseTimeStr(b.time); });
  if (!picks.length) return '<span class="rv-nopick">no picks</span>';
  var ot = reviewState.eventTime ? parseTimeStr(reviewState.eventTime) : null;
  var res = _rvResidualMap();
  return picks.map(function(p) {
    var off = ot != null ? (parseTimeStr(p.time) - ot) : null;
    var r = (!reviewState.dirty && res[sta + '|' + p.phase] != null) ? res[sta + '|' + p.phase] : null;
    var cls = 'rv-pk rv-pk-' + (p.phase === 'P' ? 'p' : 's');
    var html = '<span class="' + cls + '">' + esc(p.phase) + (off != null ? ' ' + (off >= 0 ? '+' : '') + off.toFixed(2) : '') + '</span>';
    if (r != null) html += '<span class="rv-res ' + _residClass(r) + '" title="Residual after relocation">' + (r >= 0 ? '+' : '') + r.toFixed(2) + '</span>';
    return html;
  }).join(' ');
}

function _residClass(r) { var a = Math.abs(r); return a < 0.5 ? 'residual-good' : a < 1.0 ? 'residual-warn' : 'residual-bad'; }

function _rvResidualMap() {
  var m = {};
  (reviewState.residuals || []).forEach(function(r) { m[r.station + '|' + r.phase] = r.residual_s; });
  return m;
}

function _rvRefreshLabels() {
  document.querySelectorAll('#rv-body .rv-picksum[data-sum]').forEach(function(el) {
    var k = el.getAttribute('data-sum').split('.');
    el.innerHTML = _rvStationSummaryHTML(k[0], k[1]);
  });
  document.querySelectorAll('#rv-body .rv-dist-for[data-dist]').forEach(function(el) {
    var k = el.getAttribute('data-dist').split('.');
    var tr = reviewState.traces.find(function(t) { return t.network === k[0] && t.station === k[1]; });
    el.innerHTML = tr ? _rvDistLabel(tr) : '';
  });
}

function _rvLabelHTML(tr, text) {
  var key = tr.network + '.' + tr.station;
  return '<span class="rv-sta">' + esc(text) + '</span>' +
    '<span class="rv-dist-for" data-dist="' + esc(key) + '">' + _rvDistLabel(tr) + '</span>' +
    '<span class="rv-picksum" data-sum="' + esc(key) + '"></span>' +
    '<button class="link-btn rv-heli" data-sta="' + esc(tr.station) + '" title="Open this station’s helicorder for the day">helicorder</button>';
}

function _rvMakeCanvas(tr, cls) {
  var canvas = document.createElement('canvas');
  if (cls) canvas.className = cls;
  canvas.dataset.network = tr.network;
  canvas.dataset.station = tr.station;
  canvas.dataset.channel = tr.channel;
  return canvas;
}

function renderReviewTraces() {
  var body = _rvEl('rv-body');
  body.innerHTML = '';
  var is3C = _rvEl('rv-channel').value === '3C';
  var frag = document.createDocumentFragment();
  var drawQueue = [];   // draw after insertion so clientWidth is known

  function traceBlock(tr, labelText, compactLabel) {
    var div = document.createElement('div');
    div.className = 'review-trace';
    var label = document.createElement('div');
    label.className = 'review-trace-label';
    label.innerHTML = compactLabel ? esc(labelText) : _rvLabelHTML(tr, labelText);
    div.appendChild(label);
    if (!tr.data || !tr.data.length) {
      div.classList.add('no-data');
      label.innerHTML += ' <span class="no-data-badge">' + esc(tr.error || 'No data') + '</span>';
      return div;
    }
    var canvas = _rvMakeCanvas(tr, '');
    div.appendChild(canvas);
    drawQueue.push({ canvas: canvas, tr: tr });
    return div;
  }

  function specBlock(tr, host) {
    var specCanvas = _rvMakeCanvas(tr, 'spectrogram-canvas');
    specCanvas.dataset.role = 'spectrogram';
    host.appendChild(specCanvas);
    tr._specCanvas = specCanvas;
    drawQueue.push({ spec: specCanvas, tr: tr });
  }

  if (is3C) {
    var groups = {}, order = [];
    reviewState.traces.forEach(function(tr) {
      var key = tr.network + '.' + tr.station;
      if (!groups[key]) { groups[key] = []; order.push(key); }
      groups[key].push(tr);
    });
    order.forEach(function(key) {
      var trList = groups[key];
      var groupDiv = document.createElement('div');
      groupDiv.className = 'review-trace-group';
      var groupLabel = document.createElement('div');
      groupLabel.className = 'group-label';
      groupLabel.innerHTML = _rvLabelHTML(trList[0], key);
      groupDiv.appendChild(groupLabel);
      var zTrace = null, lastDiv = null;
      trList.forEach(function(tr) {
        var div = traceBlock(tr, tr.channel ? tr.channel.slice(-1) : '?', true);
        groupDiv.appendChild(div);
        if (tr.data && tr.data.length) {
          lastDiv = div;
          if (tr.channel && tr.channel.slice(-1) === 'Z' && tr.spectrogram_b64) zTrace = tr;
        }
      });
      if (zTrace && lastDiv) specBlock(zTrace, lastDiv);
      frag.appendChild(groupDiv);
    });
  } else {
    reviewState.traces.forEach(function(tr) {
      var div = traceBlock(tr, tr.network + '.' + tr.station + '.' + tr.channel, false);
      if (tr.data && tr.data.length && tr.spectrogram_b64) specBlock(tr, div);
      frag.appendChild(div);
    });
  }
  body.appendChild(frag);

  reviewState._commonMax = reviewState.scale === 'common' ? _rvCommonMax() : null;
  drawQueue.forEach(function(q) {
    if (q.canvas) { drawReviewCanvas(q.canvas, q.tr); attachCanvasEvents(q.canvas, q.tr); }
    else {
      var v = _getTraceView(q.tr);
      drawSpectrogramCanvas(q.spec, q.tr, reviewState.eventTime, _rvStationPicks(q.tr.network, q.tr.station), { start: v.start, end: v.end });
      attachCanvasEvents(q.spec, q.tr);
    }
  });
  _rvRefreshLabels();
}

function drawReviewCanvas(canvas, trace) {
  var sz = _sizeCanvas(canvas, 120);
  var ctx = canvas.getContext('2d');
  ctx.setTransform(sz.dpr, 0, 0, sz.dpr, 0, 0);
  var W = sz.w, H = sz.h;
  var c = _waveColors();
  ctx.fillStyle = c.bg;
  ctx.fillRect(0, 0, W, H);
  var data = trace.data || [];
  var n = data.length;
  if (!n) return;

  var view = _getTraceView(trace);
  var sr = trace.sampling_rate || 100;
  var vs = view.start, ve = view.end, dur = view.dur;
  if (dur <= 0) return;
  var geom = _plotGeom(H);

  // Visible samples, clamped to the trace (panning past an edge shows blank).
  var i0 = Math.max(0, Math.floor((vs - view.fullStart) * sr));
  var i1 = Math.min(n - 1, Math.ceil((ve - view.fullStart) * sr));

  // Scale: this trace's visible peak (zooming into a quiet patch reveals
  // detail) or the common peak across every trace, times the gain.
  var maxAbs = (reviewState.scale === 'common' && reviewState._commonMax) ? reviewState._commonMax : (_peakAbs(data, i0, i1) || 1);
  var gain = reviewState.gain || 1;
  function tx(t) { return ((t - vs) / dur) * W; }
  function yOf(v) { return geom.mid - (v / maxAbs) * geom.amp * gain; }

  if (i1 >= i0) {
    ctx.save();
    ctx.beginPath(); ctx.rect(0, geom.top, W, geom.bottom - geom.top); ctx.clip();
    ctx.strokeStyle = c.trace;
    ctx.lineWidth = 1;
    _strokeWave(ctx, data, i0, i1, tx(view.fullStart + i0 / sr), W / (dur * sr), yOf);
    ctx.restore();
  }

  // Origin time
  if (reviewState.eventTime) {
    var ot = parseTimeStr(reviewState.eventTime);
    if (ot >= vs && ot <= ve) _drawMarker(ctx, tx(ot), geom, c.ot, 1.5, [6, 4], 'OT', geom.bottom - 4, 'bold 12px ' + c.mono);
  }

  // Predicted arrivals from the best location (relocated, else catalog)
  var pred = _rvPredicted(trace);
  if (pred) {
    if (pred.tp >= vs && pred.tp <= ve) _drawMarker(ctx, tx(pred.tp), geom, c.predP, 1, [2, 3], 'Tp', geom.bottom - 16, '10px ' + c.mono);
    if (pred.ts >= vs && pred.ts <= ve) _drawMarker(ctx, tx(pred.ts), geom, c.predS, 1, [2, 3], 'Ts', geom.bottom - 16, '10px ' + c.mono);
  }

  // Picks for this station. Labels take a second row when they would
  // overprint the previous one (a P and S 1 s apart at full window).
  var lastLabelEnd = -Infinity, lastRow = 0;
  ctx.font = 'bold 13px ' + c.mono;
  _rvStationPicks(trace.network, trace.station)
    .map(function(p) { return { p: p, t: parseTimeStr(p.time) }; })
    .filter(function(x) { return x.t >= vs && x.t <= ve; })
    .sort(function(a, b) { return a.t - b.t; })
    .forEach(function(x) {
      var pick = x.p;
      var color = pick.phase === 'P' ? c.pickP : c.pickS;
      var hi = pick === reviewState._hiPick;
      var label = pick.phase + (pick.manual || pick.probability == null ? '' : ' ' + Math.round(pick.probability * 100) + '%');
      var x0 = tx(x.t);
      var row = 0;
      if (x0 + 3 < lastLabelEnd + 6) row = lastRow === 0 ? 1 : 0;
      lastLabelEnd = x0 + 3 + ctx.measureText(label).width;
      lastRow = row;
      _drawMarker(ctx, x0, geom, color, hi ? 3.5 : 2.5, [5, 3], label, 14 + row * 14, 'bold 13px ' + c.mono);
    });

  _drawTimeBand(ctx, c, vs, dur, view.ref, W, H, geom);
  _drawYAxis(ctx, c, maxAbs / gain, geom.mid, geom.amp, W, H);
  canvas._rvGeom = { W: W, H: H, geom: geom, vs: vs, ve: ve, dur: dur, ref: view.ref, tStart: view.fullStart, sr: sr };
}

function haversine_km(lat1, lon1, lat2, lon2) {
  var R = 6371.0;
  var rlat1 = lat1 * Math.PI / 180, rlat2 = lat2 * Math.PI / 180;
  var dlat = (lat2 - lat1) * Math.PI / 180, dlon = (lon2 - lon1) * Math.PI / 180;
  var a = Math.sin(dlat/2)**2 + Math.cos(rlat1)*Math.cos(rlat2)*Math.sin(dlon/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function redrawAllReviewCanvases() {
  var body = _rvEl('rv-body');
  if (!body) return;
  body.querySelectorAll('canvas:not(.spectrogram-canvas)').forEach(function(canvas) {
    var tr = _rvTraceForCanvas(canvas);
    if (tr && tr.data && tr.data.length > 0) drawReviewCanvas(canvas, tr);
  });
}

function _rvTraceForCanvas(canvas) {
  var net = canvas.dataset.network, sta = canvas.dataset.station, chan = canvas.dataset.channel;
  return reviewState.traces.find(function(t) { return t.network === net && t.station === sta && t.channel === chan; });
}

// Redraw every canvas of one station (all components + spectrogram).
function redrawStationCanvases(net, sta) {
  var body = _rvEl('rv-body');
  body.querySelectorAll('canvas:not(.spectrogram-canvas)[data-station="' + sta + '"][data-network="' + net + '"]').forEach(function(cv) {
    var tr = _rvTraceForCanvas(cv);
    if (tr && tr.data && tr.data.length) drawReviewCanvas(cv, tr);
  });
  reviewState.traces.forEach(function(t) {
    if (t.network !== net || t.station !== sta || !t._specCanvas) return;
    var v = _getTraceView(t);
    drawSpectrogramCanvas(t._specCanvas, t, reviewState.eventTime, _rvStationPicks(net, sta), { start: v.start, end: v.end });
  });
}

function redrawTraceCanvases(canvas, trace) { redrawStationCanvases(trace.network, trace.station); }

function canvasToTime(canvas, clientX, trace) {
  // Uses the (possibly-zoomed) visible window so pixel-to-time conversion
  // gives sub-pixel accuracy when zoomed in.
  var rect = canvas.getBoundingClientRect();
  var frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  var view = _getTraceView(trace);
  return view.start + frac * view.dur;
}

function canvasToRel(canvas, clientX, trace) {
  return canvasToTime(canvas, clientX, trace) - _rvRef(trace);
}

function findNearestPick(canvas, clientX, trace) {
  var rect = canvas.getBoundingClientRect();
  var clickFrac = (clientX - rect.left) / rect.width;
  var view = _getTraceView(trace);
  var tolerance = 8 / rect.width;
  var best = null, bestDist = Infinity;
  reviewState.picks.forEach(function(p, idx) {
    if (p.station !== trace.station || p.network !== trace.network) return;
    var pickFrac = (parseTimeStr(p.time) - view.start) / view.dur;
    if (pickFrac < 0 || pickFrac > 1) return;
    var dist = Math.abs(pickFrac - clickFrac);
    if (dist < tolerance && dist < bestDist) { bestDist = dist; best = { pick: p, index: idx }; }
  });
  return best;
}

// Measure peak absolute amplitude (m/s velocity) from waveform data
// between P and S picks (or P + 5s window if no S).
function measureAmplitude(trace, network, station) {
  if (!trace || !trace.data || trace.data.length === 0) return 0;
  var sr = trace.sampling_rate || 100;
  var tStart = parseTimeStr(trace.starttime);
  var pTime = null, sTime = null;
  reviewState.picks.forEach(function(pk) {
    if (pk.station !== station || pk.network !== network) return;
    var t = parseTimeStr(pk.time);
    if (pk.phase === 'P' && (pTime === null || t < pTime)) pTime = t;
    if (pk.phase === 'S' && (sTime === null || t > (pTime || 0))) sTime = t;
  });
  if (pTime === null) return 0;
  var winStart = pTime;
  var winEnd = sTime ? sTime : pTime + 5.0;
  if (winEnd - winStart < 0.5) winEnd = winStart + 0.5;
  var i0 = Math.max(0, Math.round((winStart - tStart) * sr));
  var i1 = Math.min(trace.data.length - 1, Math.round((winEnd - tStart) * sr));
  if (i1 <= i0) return 0;
  return _peakAbs(trace.data, i0, i1);
}

// Update amplitude on all picks for a given station using available trace data
function updateStationAmplitudes(network, station) {
  var bestTrace = null;
  reviewState.traces.forEach(function(tr) {
    if (tr.network !== network || tr.station !== station) return;
    if (!tr.data || tr.data.length === 0) return;
    if (!bestTrace || tr.channel.slice(-1) === 'Z') bestTrace = tr;
  });
  if (!bestTrace) return;
  var amp = measureAmplitude(bestTrace, network, station);
  reviewState.picks.forEach(function(pk) {
    if (pk.station === station && pk.network === network) pk.amplitude = amp;
  });
}

// Everything that follows a change to the pick set. `edited` = a human
// edit (marks unsaved, invalidates the relocation); false after a load.
function _rvAfterPicksChanged(edited, net, sta) {
  if (edited) {
    reviewState.dirty = true;
    reviewState.picksModified = true;
    _rvEl('rv-unsaved-dot').classList.add('active');
    if (net) updateStationAmplitudes(net, sta);
  }
  updatePickStatus();
  _rvRefreshLabels();
  _rvRenderPickTable();
  _rvRenderResults();
  _rvSyncButtons();
  // In P-aligned view a pick edit moves that station's frame, and the
  // common scale depends on every trace: redraw everything.
  if (edited && reviewState.align !== 'p' && reviewState.scale !== 'common' && net) redrawStationCanvases(net, sta);
  else _rvScheduleRedraw();
}

// ── Pick actions ────────────────────────────────────────────────
// Shared by the mouse (click, right-click, drag) and the keyboard (P / S /
// D over a trace), so neither path needs a mode switch first.
var _rvHover = null;   // { canvas, trace, clientX } for the canvas under the cursor

function _rvAddPickAt(canvas, trace, clientX, phase) {
  pushUndo();
  reviewState.picks.push({
    network: trace.network, station: trace.station, channel: trace.channel,
    phase: phase, time: timeToIso(canvasToTime(canvas, clientX, trace)),
    probability: 0.8, amplitude: 0, manual: true,
  });
  _rvAfterPicksChanged(true, trace.network, trace.station);
}
// Removes the pick within reach of the cursor; false when there is none.
function _rvDeletePickNear(canvas, trace, clientX) {
  var found = findNearestPick(canvas, clientX, trace);
  if (!found) return false;
  pushUndo();
  reviewState.picks.splice(found.index, 1);
  reviewState._hiPick = null;
  _rvAfterPicksChanged(true, trace.network, trace.station);
  return true;
}
function _rvBeginDrag(canvas, found) {
  pushUndo();
  reviewState.dragPick = found;
  reviewState.dragCanvas = canvas;
  canvas.style.cursor = 'grabbing';
}
function _rvIsAddMode() { return reviewState.pickMode === 'addP' || reviewState.pickMode === 'addS'; }

function attachCanvasEvents(canvas, trace) {
  canvas.addEventListener('mousedown', function(e) {
    if (e.button !== 0) return;
    var mode = reviewState.pickMode;
    if (_rvIsAddMode()) {
      // In the add modes the mouse does everything: Shift+click deletes the
      // pick under the cursor, pressing on a pick drags it, anywhere else
      // adds the mode's phase (right-click adds S, see contextmenu).
      var near = findNearestPick(canvas, e.clientX, trace);
      if (e.shiftKey) { if (near) _rvDeletePickNear(canvas, trace, e.clientX); e.preventDefault(); return; }
      if (near) { _rvBeginDrag(canvas, near); e.preventDefault(); return; }
      _rvAddPickAt(canvas, trace, e.clientX, mode === 'addP' ? 'P' : 'S');
    } else if (mode === 'delete') {
      _rvDeletePickNear(canvas, trace, e.clientX);
    } else if (mode === 'drag') {
      var found2 = findNearestPick(canvas, e.clientX, trace);
      if (found2) _rvBeginDrag(canvas, found2);
    } else if (mode === 'zoom') {
      reviewState.zoomDrag = { canvas: canvas, x0: e.clientX, x1: e.clientX };
      e.preventDefault();
    }
  });

  // Right-click adds an S pick in the add modes; elsewhere the browser menu
  // is of no use over a trace either, so it is always suppressed.
  canvas.addEventListener('contextmenu', function(e) {
    e.preventDefault();
    if (_rvIsAddMode() && !reviewState.dragPick) _rvAddPickAt(canvas, trace, e.clientX, 'S');
  });

  // Ctrl/Cmd + wheel (also trackpad pinch) zooms about the cursor;
  // Shift + wheel or a horizontal wheel pans. A plain wheel still scrolls
  // the trace list, which is what most of the body is.
  canvas.addEventListener('wheel', function(e) {
    var horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY);
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      rvZoomAt(canvasToRel(canvas, e.clientX, trace), e.deltaY > 0 ? 1.25 : 0.8);
    } else if (e.shiftKey || horizontal) {
      if (!reviewState.view) return;
      e.preventDefault();
      var d = horizontal ? e.deltaX : e.deltaY;
      rvPan(Math.max(-0.5, Math.min(0.5, d / 600)));
    }
  }, { passive: false });

  canvas.addEventListener('dblclick', function(e) {
    if (reviewState.pickMode === 'zoom') { e.preventDefault(); rvResetView(); }
  });

  canvas.addEventListener('mousemove', function(e) {
    _rvHover = { canvas: canvas, trace: trace, clientX: e.clientX };
    if (reviewState.zoomDrag && reviewState.zoomDrag.canvas === canvas) {
      reviewState.zoomDrag.x1 = e.clientX;
      if (canvas.classList.contains('spectrogram-canvas')) return;
      drawReviewCanvas(canvas, trace);
      var g = canvas._rvGeom; if (!g) return;
      var rect = canvas.getBoundingClientRect();
      var a = ((reviewState.zoomDrag.x0 - rect.left) / rect.width) * g.W;
      var b = ((e.clientX - rect.left) / rect.width) * g.W;
      var ctx = canvas.getContext('2d'), c = _waveColors();
      ctx.fillStyle = 'rgba(37, 99, 235, 0.15)';
      ctx.fillRect(Math.min(a, b), g.geom.top, Math.abs(b - a), g.geom.bottom - g.geom.top);
      var dt = Math.abs(canvasToTime(canvas, e.clientX, trace) - canvasToTime(canvas, reviewState.zoomDrag.x0, trace));
      _drawCursorInfo(ctx, g.W, Math.max(a, b), 'Δ ' + dt.toFixed(3) + ' s', c.trace, c.mono);
      return;
    }
    if (reviewState.dragPick && reviewState.dragCanvas === canvas) {
      reviewState.dragPick.pick.time = timeToIso(canvasToTime(canvas, e.clientX, trace));
      redrawStationCanvases(trace.network, trace.station);
      return;
    }
    _scheduleCrosshair(canvas, trace, e.clientX);
  });

  canvas.addEventListener('mouseleave', function() {
    _activeCrosshair = null;
    _rvHover = null;
    canvas.style.cursor = '';
    if (reviewState.zoomDrag && reviewState.zoomDrag.canvas === canvas) reviewState.zoomDrag = null;
    var wasDragging = reviewState.dragPick && reviewState.dragCanvas === canvas;
    if (wasDragging) {
      // The drop point is unknown once the cursor leaves: commit where it was.
      reviewState.dragPick = null;
      reviewState.dragCanvas = null;
      canvas.style.cursor = '';
      _rvAfterPicksChanged(true, trace.network, trace.station);
    }
    var hadHi = reviewState._hiPick;
    reviewState._hiPick = null;
    if (canvas.classList && canvas.classList.contains('spectrogram-canvas')) return;
    if (hadHi) redrawStationCanvases(trace.network, trace.station);
    else drawReviewCanvas(canvas, trace);
  });

  canvas.addEventListener('mouseup', function(e) {
    if (reviewState.zoomDrag && reviewState.zoomDrag.canvas === canvas) {
      var z = reviewState.zoomDrag;
      reviewState.zoomDrag = null;
      if (Math.abs(e.clientX - z.x0) < 4) {
        rvZoomAt(canvasToRel(canvas, e.clientX, trace), 0.5);     // click: 2x in
      } else {
        var r0 = canvasToRel(canvas, z.x0, trace), r1 = canvasToRel(canvas, e.clientX, trace);
        rvSetView(Math.min(r0, r1), Math.max(r0, r1));
      }
      return;
    }
    if (reviewState.dragPick && reviewState.dragCanvas === canvas) {
      reviewState.dragPick.pick.time = timeToIso(canvasToTime(canvas, e.clientX, trace));
      reviewState.dragPick = null;
      reviewState.dragCanvas = null;
      canvas.style.cursor = '';
      _rvAfterPicksChanged(true, trace.network, trace.station);
    }
  });
}

function updatePickStatus() {
  var pCount = reviewState.picks.filter(function(p) { return p.phase === 'P'; }).length;
  var sCount = reviewState.picks.filter(function(p) { return p.phase === 'S'; }).length;
  var stations = {};
  reviewState.picks.forEach(function(p) { stations[p.network + '.' + p.station] = 1; });
  _rvEl('rv-pick-status').textContent = pCount + 'P + ' + sCount + 'S · ' + Object.keys(stations).length + ' sta';
}

// ── Pick table (right panel, under the map) ─────────────────────
function _rvRenderPickTable() {
  var tbody = _rvEl('rv-picks-body');
  var head = _rvEl('rv-picks-title');
  if (!tbody) return;
  var ot = reviewState.eventTime ? parseTimeStr(reviewState.eventTime) : null;
  var res = _rvResidualMap();
  var showRes = !reviewState.dirty && reviewState.residuals && reviewState.residuals.length > 0;
  var picks = reviewState.picks.map(function(p, i) { return { p: p, i: i, t: parseTimeStr(p.time) }; })
    .sort(function(a, b) { return a.t - b.t; });
  var rows = picks.map(function(x) {
    var p = x.p;
    var off = ot != null ? x.t - ot : null;
    var r = showRes ? res[p.station + '|' + p.phase] : null;
    return '<tr data-i="' + x.i + '" data-net="' + esc(p.network) + '" data-sta="' + esc(p.station) + '" tabindex="0">' +
      '<td class="mono">' + esc(p.station) + '</td>' +
      '<td><span class="rv-pk rv-pk-' + (p.phase === 'P' ? 'p' : 's') + '">' + esc(p.phase) + '</span></td>' +
      '<td class="mono num">' + (off != null ? (off >= 0 ? '+' : '') + off.toFixed(3) : '—') + '</td>' +
      '<td class="mono num">' + (p.manual ? '<span class="rv-manual" title="Manual pick">man</span>' : p.probability != null ? Math.round(p.probability * 100) + '%' : '—') + '</td>' +
      '<td class="mono num ' + (r != null ? _residClass(r) : '') + '">' + (r != null ? (r >= 0 ? '+' : '') + r.toFixed(3) : '—') + '</td>' +
      '<td class="rv-pk-x"><button class="link-btn" data-del="' + x.i + '" title="Delete this pick">×</button></td></tr>';
  });
  // Stations present in the window with no pick at all: where to look next.
  var withPicks = {};
  reviewState.picks.forEach(function(p) { withPicks[p.network + '.' + p.station] = 1; });
  var seen = {}, missing = [];
  reviewState.traces.forEach(function(tr) {
    var k = tr.network + '.' + tr.station;
    if (seen[k] || withPicks[k] || !tr.data || !tr.data.length) return;
    seen[k] = 1;
    missing.push(tr);
  });
  missing.forEach(function(tr) {
    var d = _rvDistKm(tr);
    rows.push('<tr class="rv-nopick-row" data-net="' + esc(tr.network) + '" data-sta="' + esc(tr.station) + '" tabindex="0">' +
      '<td class="mono">' + esc(tr.station) + '</td><td colspan="5" class="rv-nopick">no picks' + (d != null ? ' · ' + d.toFixed(1) + ' km' : '') + '</td></tr>');
  });
  tbody.innerHTML = rows.join('');
  if (head) head.textContent = 'Picks · ' + reviewState.picks.length + (missing.length ? ' · ' + missing.length + ' station' + (missing.length === 1 ? '' : 's') + ' unpicked' : '');
  var resHead = _rvEl('rv-picks-res-head');
  if (resHead) resHead.title = showRes ? 'Observed minus predicted, from the last relocation' : (reviewState.residuals.length ? 'Picks changed since the last relocation' : 'Relocate to see residuals');
}

// Scroll a station's traces into view and flash them.
function _rvFocusStation(net, sta) {
  var cv = _rvEl('rv-body').querySelector('canvas[data-network="' + net + '"][data-station="' + sta + '"]');
  if (!cv) return;
  var block = cv.closest('.review-trace-group') || cv.closest('.review-trace');
  block.scrollIntoView({ block: 'center', behavior: 'smooth' });
  block.classList.add('rv-flash');
  setTimeout(function() { block.classList.remove('rv-flash'); }, 1200);
}

// ── Undo / Redo ─────────────────────────────────────────────────
function pushUndo() {
  reviewState.undoStack.push(JSON.stringify(reviewState.picks));
  reviewState.redoStack = [];
  if (reviewState.undoStack.length > 50) reviewState.undoStack.shift();
  updateUndoButtons();
}

function undo() {
  if (reviewState.undoStack.length === 0) return;
  reviewState.redoStack.push(JSON.stringify(reviewState.picks));
  reviewState.picks = JSON.parse(reviewState.undoStack.pop());
  reviewState._hiPick = null;
  _rvAfterPicksChanged(true);
  updateUndoButtons();
}

function redo() {
  if (reviewState.redoStack.length === 0) return;
  reviewState.undoStack.push(JSON.stringify(reviewState.picks));
  reviewState.picks = JSON.parse(reviewState.redoStack.pop());
  reviewState._hiPick = null;
  _rvAfterPicksChanged(true);
  updateUndoButtons();
}

function updateUndoButtons() {
  var undoBtn = _rvEl('rv-undo');
  var redoBtn = _rvEl('rv-redo');
  if (undoBtn) undoBtn.disabled = reviewState.undoStack.length === 0;
  if (redoBtn) redoBtn.disabled = reviewState.redoStack.length === 0;
}

// ── Header buttons: state-aware enable / label ──────────────────
function _rvSyncButtons() {
  var n = reviewState.picks.length;
  var reloc = _rvEl('rv-relocate');
  reloc.disabled = n < 4;
  reloc.title = n < 4 ? 'Need at least 4 picks to relocate (' + n + ' now)' : 'Relocate with NonLinLoc from the current picks (R)';
  var save = _rvEl('rv-save');
  save.disabled = !(reviewState.relocated && !reviewState.dirty);
  save.title = reviewState.relocated && !reviewState.dirty ? 'Save the relocation and picks; stay on this event' :
    reviewState.relocated ? 'Picks changed since the relocation: relocate again first' : 'Relocate first to enable Save';
  var conf = _rvEl('rv-confirm');
  var lbl = conf.querySelector('.btn-label');
  if (reviewState.relocated && !reviewState.dirty) {
    if (lbl) lbl.textContent = 'Confirm';
    conf.title = 'Save the relocation, mark confirmed and open the next unreviewed event (c)';
  } else if (reviewState.relocated) {
    if (lbl) lbl.textContent = 'Confirm';
    conf.title = 'Picks changed since the relocation: relocate again (R) or undo before confirming';
  } else {
    if (lbl) lbl.textContent = 'Confirm as-is';
    conf.title = 'Keep the catalog location and picks, mark confirmed and open the next unreviewed event (c)';
  }
}

// ── Relocate ────────────────────────────────────────────────────
function _rvRelocate() {
  var btn = _rvEl('rv-relocate');
  if (btn.disabled) { showNotice('Need at least 4 picks to relocate.', 'warn'); return; }
  btn.disabled = true;
  btn.classList.add('busy');
  var id = reviewState.eventId;
  postJSON('/api/event/' + encodeURIComponent(id) + '/relocate', { picks: reviewState.picks })
    .then(function(result) {
      if (reviewState.eventId !== id) return;
      reviewState.relocated = true;
      reviewState.locationResult = result.location;
      reviewState.magnitudeResult = result.magnitude;
      reviewState.residuals = result.residuals || [];
      reviewState.dirty = false;
      _rvRenderResults();
      _rvRefreshLabels();
      _rvRenderPickTable();
      _rvScheduleRedraw();
      updateReviewMap();
      updateMainMapEvent();
      _rvSyncButtons();
    })
    .catch(function(err) { showNotice('Relocation failed: ' + esc(err.message), 'bad'); })
    .finally(function() { btn.classList.remove('busy'); _rvSyncButtons(); });
}

function _fmtDelta(v, digits, unit) {
  if (v == null || isNaN(v)) return '—';
  var s = (v > 0 ? '+' : '') + v.toFixed(digits);
  return s + (unit || '');
}

function _rvRenderResults() {
  var panel = _rvEl('rv-results');
  if (!panel) return;
  if (!reviewState.relocated || !reviewState.locationResult) { panel.hidden = true; return; }
  panel.hidden = false;
  var loc = reviewState.locationResult, mag = reviewState.magnitudeResult || {}, cat = reviewState.eventInfo;
  var items = [
    ['Latitude', loc.latitude != null ? loc.latitude.toFixed(4) : '—'],
    ['Longitude', loc.longitude != null ? loc.longitude.toFixed(4) : '—'],
    ['Depth', loc.depth_km != null ? loc.depth_km.toFixed(2) + ' km' : '—', loc.sigma_depth_km != null ? 'σ ' + loc.sigma_depth_km.toFixed(1) + ' km' : ''],
    ['Origin time', loc.time ? String(loc.time).slice(11, 23) + ' UTC' : '—'],
    ['ML', mag.ml != null ? mag.ml.toFixed(2) + (mag.ml_err != null ? ' ±' + mag.ml_err.toFixed(2) : '') : '—', mag.num_ml_sta ? mag.num_ml_sta + ' sta' : ''],
    ['RMS', loc.sigma_time != null ? loc.sigma_time.toFixed(3) + ' s' : '—', loc.num_picks ? loc.num_picks + ' picks' : ''],
  ];
  if (loc.ellipse_major_km != null) items.push(['Error ellipse', loc.ellipse_major_km.toFixed(1) + ' × ' + (loc.ellipse_minor_km || 0).toFixed(1) + ' km', loc.ellipse_azimuth_deg != null ? 'az ' + Math.round(loc.ellipse_azimuth_deg) + '°' : '']);
  if (cat && cat.latitude != null && loc.latitude != null) {
    var moved = haversine_km(cat.latitude, cat.longitude, loc.latitude, loc.longitude);
    var dDepth = (cat.depth_km != null && loc.depth_km != null) ? loc.depth_km - cat.depth_km : null;
    var dT = (cat.time && loc.time) ? parseTimeStr(loc.time) - parseTimeStr(cat.time) : null;
    var dML = (cat.magnitude != null && mag.ml != null) ? mag.ml - cat.magnitude : null;
    items.push(['vs catalog', moved.toFixed(2) + ' km moved', 'depth ' + _fmtDelta(dDepth, 1, ' km') + ' · t ' + _fmtDelta(dT, 2, ' s') + ' · ML ' + _fmtDelta(dML, 2)]);
  }
  _rvEl('rv-results-grid').innerHTML = items.map(function(it) {
    return '<div class="rr-item"><div class="rr-value">' + it[1] + (it[2] ? ' <span class="rr-sub">' + it[2] + '</span>' : '') + '</div><div class="rr-label">' + esc(it[0]) + '</div></div>';
  }).join('');
  _rvEl('rv-results-stale').hidden = !reviewState.dirty;
}

// ── Main-map echo of the relocation ─────────────────────────────
var mainMapArcsLayer = L.layerGroup().addTo(map);

function updateMainMapEvent() {
  if (!reviewState.locationResult || !reviewState.eventId) return;
  var loc = reviewState.locationResult;
  if (loc.latitude == null || loc.longitude == null) return;
  var mag = reviewState.magnitudeResult;
  var mlVal = (mag && mag.ml != null) ? mag.ml : 0;

  var toRemove = [];
  eventLayer.eachLayer(function(layer) {
    var tip = layer.getTooltip && layer.getTooltip();
    if (tip) {
      var content = tip.getContent();
      if (content && content.indexOf(reviewState.eventId) !== -1) toRemove.push(layer);
    }
  });
  toRemove.forEach(function(layer) { eventLayer.removeLayer(layer); });

  L.circleMarker([loc.latitude, loc.longitude], {
    radius: 2 + mlVal * 1.5, fillColor: eventColor(mlVal), color: '#000', weight: 1, fillOpacity: 0.8,
  })
  .bindTooltip('<b>' + esc(reviewState.eventId) + '</b><br>' + esc(loc.time || '') + '<br>M ' + mlVal.toFixed(1) + ' · ' + (loc.depth_km != null ? loc.depth_km.toFixed(1) : '?') + ' km', { className: '' })
  .on('click', function() { showEventDetail(reviewState.eventId); })
  .addTo(eventLayer);

  mainMapArcsLayer.clearLayers();
  _rvAddDistanceRings(mainMapArcsLayer, loc.latitude, loc.longitude);
}

// Concentric distance rings out to the farthest station in the window.
function _rvAddDistanceRings(layerGroup, lat, lon, pane) {
  var maxDist = 0, seen = {};
  reviewState.traces.forEach(function(tr) {
    if (tr.latitude == null || tr.longitude == null) return;
    var dk = tr.network + '.' + tr.station;
    if (seen[dk]) return;
    seen[dk] = true;
    var d = haversine_km(lat, lon, tr.latitude, tr.longitude);
    if (d > maxDist) maxDist = d;
  });
  var ringStep = 10;
  if (maxDist > 100) ringStep = 25;
  if (maxDist > 250) ringStep = 50;
  var numRings = Math.ceil(maxDist / ringStep);
  for (var ri = 1; ri <= numRings; ri++) {
    var ringKm = ri * ringStep;
    var circleOpts = { radius: ringKm * 1000, color: cssColor('--muted'), weight: 0.8, opacity: 0.5, fill: false, dashArray: '4 4', interactive: false };
    var labelOpts = { icon: L.divIcon({ className: '', iconSize: [0, 0], html: '<span class="rv-ring-label">' + ringKm + ' km</span>' }), interactive: false };
    if (pane) { circleOpts.pane = pane; labelOpts.pane = pane; }
    layerGroup.addLayer(L.circle([lat, lon], circleOpts));
    layerGroup.addLayer(L.marker([lat + (ringKm / 111.12), lon], labelOpts));
  }
}

// ── Review Map ──────────────────────────────────────────────────
var reviewMap = null;
var reviewMapLayers = L.layerGroup();
var _reviewTileLayer = null;

// Basemap + overlays, same vocabulary as the Monitor map's Layers panel.
// Faults, quarries and the study area reuse map.js's cached data; the
// review-only overlays are distance rings from the current location and
// the other catalog events in the Monitor range, so a reviewer can tell
// whether an event sits in a known cluster or on a quarry without leaving
// the overlay. Choices persist (rv.map.style / rv.map.layers).
var RV_MAP_PANES = { rings: 330, study: 340, faults: 350, quarries: 360, events: 380 };
var _rvMap = {
  style: prefGet('rv.map.style', null),          // null = follow the app theme
  layers: prefGet('rv.map.layers', { rings: true }),
  groups: {},
};

function initReviewMap() {
  if (reviewMap) return;
  reviewMap = L.map('rv-map-container', { zoomControl: true }).setView([31.85, -106.40], 10);
  Object.keys(RV_MAP_PANES).forEach(function(k) { reviewMap.createPane('rv-' + k).style.zIndex = RV_MAP_PANES[k]; });
  _rvSetMapStyle(_rvMap.style, false);
  reviewMapLayers.addTo(reviewMap);
  Object.keys(RV_MAP_PANES).forEach(function(k) { if (_rvMap.layers[k]) _rvSetLayer(k, true, false); });
}

function _rvSetMapStyle(style, persist) {
  if (!reviewMap) return;
  if (['dark', 'light', 'satellite', 'osm'].indexOf(style) < 0) style = _currentAppTheme === 'light' ? 'light' : 'dark';
  if (_reviewTileLayer) reviewMap.removeLayer(_reviewTileLayer);
  _reviewTileLayer = makeBasemapLayer(style).addTo(reviewMap);
  _rvMap.style = style;
  document.querySelectorAll('#rv-basemaps [data-style]').forEach(function(b) { b.classList.toggle('active', b.getAttribute('data-style') === style); });
  if (persist) prefSet('rv.map.style', style);
}

// Theme switch: a theme-coloured basemap follows the theme (what you see is
// what's saved, as on the Monitor map); satellite / roads stay put.
function rvOnThemeChange(theme) {
  if (!reviewMap || _rvMap.style === 'satellite' || _rvMap.style === 'osm') return;
  _rvSetMapStyle(theme === 'light' ? 'light' : 'dark', prefGet('rv.map.style', null) != null);
}

function _rvLayerRow(key) { return document.querySelector('#rv-layer-rows [data-layer="' + key + '"]'); }

function _rvLayerGroup(key) {
  var g = _rvMap.groups[key];
  if (g) return g;
  g = L.layerGroup();
  _rvMap.groups[key] = g;
  if (key === 'study') g.addLayer(makeStudyAreaRect('rv-study'));
  else if (key === 'faults') _rvLazyFill(key, g, fetchFaultFeatures, fillFaultLayer);
  else if (key === 'quarries') _rvLazyFill(key, g, fetchQuarryFeatures, fillQuarryLayer);
  // rings and events are (re)filled by updateReviewMap for each event
  return g;
}

function _rvLazyFill(key, group, fetcher, filler) {
  var row = _rvLayerRow(key);
  if (row) row.classList.add('loading');
  fetcher().then(function(features) { filler(group, features, 'rv-' + key); })
    .catch(function() { showNotice('Could not load the ' + key + ' layer.', 'bad'); })
    .finally(function() { if (row) row.classList.remove('loading'); });
}

function _rvSetLayer(key, on, persist) {
  if (!reviewMap || !RV_MAP_PANES[key]) return;
  var g = _rvLayerGroup(key);
  if (on) { if (!reviewMap.hasLayer(g)) g.addTo(reviewMap); }
  else if (reviewMap.hasLayer(g)) reviewMap.removeLayer(g);
  _rvMap.layers[key] = !!on;
  var row = _rvLayerRow(key); if (row) row.classList.toggle('active', !!on);
  var leg = _rvEl('rv-leg-' + key); if (leg) leg.hidden = !on;
  if (on) _rvFillDynamicLayer(key);
  if (persist) prefSet('rv.map.layers', _rvMap.layers);
}

// Rings and nearby events depend on the event being reviewed.
function _rvFillDynamicLayer(key) {
  if (key !== 'rings' && key !== 'events') return;
  var g = _rvMap.groups[key];
  if (!g || !_rvMap.layers[key]) return;
  g.clearLayers();
  if (key === 'rings') {
    var loc = _rvBestLoc();
    if (loc) _rvAddDistanceRings(g, loc.lat, loc.lon, 'rv-rings');
  } else {
    var n = _rvFillNearbyEvents(g);
    var sub = document.querySelector('#rv-layer-rows [data-layer="events"] .lp-sub');
    if (sub) sub.textContent = n + ' other catalog event' + (n === 1 ? '' : 's') + ' in the Monitor range';
  }
}

function _rvFillNearbyEvents(g) {
  var n = 0;
  var evs = (typeof allEvents !== 'undefined' && allEvents) ? allEvents : [];
  evs.forEach(function(e) {
    if (e.event_id === reviewState.eventId || e.latitude == null || e.longitude == null) return;
    if (typeof shouldRenderEventOnMap === 'function' && !shouldRenderEventOnMap(e)) return;
    var st = eventMapStyle(e), m = e.magnitude || 0;
    g.addLayer(L.circleMarker([e.latitude, e.longitude], {
      pane: 'rv-events', radius: Math.max(2.5, 1.5 + m * 1.2), color: st.stroke, weight: 1, fillColor: st.fill, fillOpacity: 0.75,
    }).bindTooltip('<b>' + esc(e.event_id) + '</b><br>' + esc(String(e.time || '').slice(0, 19).replace('T', ' ')) + ' UTC<br>M ' +
      (e.magnitude != null ? Number(e.magnitude).toFixed(1) : '?') +
      (e.event_type ? ' \u00b7 ' + esc(String(e.event_type).replace('_', ' ')) : '') +
      ' \u00b7 ' + esc(e.review_status || 'unreviewed'), { className: '' }));
    n++;
  });
  return n;
}

(function wireReviewMapLayers() {
  var bm = _rvEl('rv-basemaps');
  if (bm) bm.addEventListener('click', function(ev) {
    var b = ev.target.closest('[data-style]'); if (b) _rvSetMapStyle(b.getAttribute('data-style'), true);
  });
  var rows = _rvEl('rv-layer-rows');
  if (rows) rows.addEventListener('click', function(ev) {
    var b = ev.target.closest('[data-layer]'); if (b) _rvSetLayer(b.getAttribute('data-layer'), !b.classList.contains('active'), true);
  });
})();

// Horizontal error ellipse (semi-axes in km, azimuth of the major axis
// clockwise from north) as a lat/lon polygon.
function _rvEllipsePoints(lat, lon, aKm, bKm, azDeg, n) {
  n = n || 48;
  var th = (azDeg || 0) * Math.PI / 180;
  var kmPerDegLat = 111.32, kmPerDegLon = 111.32 * Math.cos(lat * Math.PI / 180);
  var pts = [];
  for (var i = 0; i < n; i++) {
    var t = (i / n) * 2 * Math.PI;
    var along = aKm * Math.cos(t), across = bKm * Math.sin(t);
    var east = along * Math.sin(th) + across * Math.cos(th);
    var north = along * Math.cos(th) - across * Math.sin(th);
    pts.push([lat + north / kmPerDegLat, lon + east / kmPerDegLon]);
  }
  return pts;
}

function updateReviewMap() {
  if (!reviewMap) initReviewMap();
  reviewMapLayers.clearLayers();

  var loc = _rvBestLoc();
  var seenSta = {}, bounds = [];
  var withPicks = {};
  reviewState.picks.forEach(function(p) { withPicks[p.network + '.' + p.station] = 1; });
  reviewState.traces.forEach(function(tr) {
    if (tr.latitude == null || tr.longitude == null) return;
    var key = tr.network + '.' + tr.station;
    if (seenSta[key]) return;
    seenSta[key] = true;
    var marker = L.marker([tr.latitude, tr.longitude], { icon: stationIcon(withPicks[key] ? 'var(--blue)' : 'var(--gray)') });
    marker.bindTooltip(key + (withPicks[key] ? '' : ' · no picks'), { permanent: false, direction: 'top', className: 'station-tooltip' });
    marker.on('click', function() { _rvFocusStation(tr.network, tr.station); });
    reviewMapLayers.addLayer(marker);
    bounds.push([tr.latitude, tr.longitude]);
  });

  if (loc) {
    var evLatLng = [loc.lat, loc.lon];
    bounds.push(evLatLng);
    var r = reviewState.locationResult;
    if (reviewState.relocated && r && reviewState.eventLat != null) {
      // Catalog position (hollow) → relocated position, plus the error ellipse.
      var catLatLng = [reviewState.eventLat, reviewState.eventLon];
      var refColor = cssColor('--ref-loc');
      reviewMapLayers.addLayer(L.polyline([catLatLng, evLatLng], { color: refColor, weight: 1.5, dashArray: '3 4', interactive: false }));
      reviewMapLayers.addLayer(L.circleMarker(catLatLng, { radius: 6, color: refColor, weight: 1.5, fill: false, interactive: true })
        .bindTooltip('Catalog location', { direction: 'top' }));
      if (r.ellipse_major_km) {
        reviewMapLayers.addLayer(L.polygon(_rvEllipsePoints(loc.lat, loc.lon, r.ellipse_major_km, r.ellipse_minor_km || r.ellipse_major_km, r.ellipse_azimuth_deg), {
          color: refColor, weight: 1, fillColor: refColor, fillOpacity: 0.12, interactive: false,
        }));
      }
      bounds.push(catLatLng);
    }
    var evIcon = L.divIcon({
      className: '', iconSize: [18, 18], iconAnchor: [9, 9],
      html: '<svg width="18" height="18" viewBox="0 0 18 18"><polygon points="9,1 11.5,6.5 17,7.2 13,11 14,16.5 9,13.8 4,16.5 5,11 1,7.2 6.5,6.5" fill="#fbbf24" stroke="#fff" stroke-width="0.8"/></svg>',
    });
    reviewMapLayers.addLayer(L.marker(evLatLng, { icon: evIcon }).bindTooltip(reviewState.relocated ? 'Relocated' : 'Catalog location', { direction: 'top' }));
  }
  _rvFillDynamicLayer('rings');
  _rvFillDynamicLayer('events');

  if (bounds.length > 1) reviewMap.fitBounds(bounds, { padding: [20, 20] });
  else if (bounds.length === 1) reviewMap.setView(bounds[0], 10);
}

// ── Save / Confirm / Reject / Close ─────────────────────────────
function _rvSaveBody(status) {
  return {
    picks: reviewState.picks,
    location: reviewState.locationResult,
    magnitude: reviewState.magnitudeResult,
    review_status: status,
    event_type: _rvEl('rv-event-type').value,
  };
}

function _rvAfterDecision() {
  reviewState.picksModified = false;
  _rvEl('rv-unsaved-dot').classList.remove('active');
  pollData();
  if (tabDataLoaded.catalog) loadCatalogTable();
}

function _rvSave() {
  if (!reviewState.relocated || reviewState.dirty) { showNotice('Relocate first (R); Save stores the relocation.', 'warn'); return; }
  var btn = _rvEl('rv-save');
  btn.disabled = true; btn.classList.add('busy');
  var id = reviewState.eventId;
  postJSON('/api/event/' + encodeURIComponent(id) + '/save', _rvSaveBody('confirmed'))
    .then(function(data) {
      if (reviewState.eventId !== id) return;
      _rvAfterDecision();
      pollSlow();
      showNotice('Saved ' + esc(id) + (data && data.duplicate_warning ? ' — ' + esc(data.duplicate_warning) : ''), data && data.duplicate_warning ? 'warn' : 'ok');
      _rvLoadEventInfo();
    })
    .catch(function(err) { showNotice('Save failed: ' + esc(err.message), 'bad'); })
    .finally(function() { btn.classList.remove('busy'); _rvSyncButtons(); });
}

function _rvConfirm() {
  if (reviewState.relocated && reviewState.dirty) { showNotice('Picks changed since the relocation. Relocate again (R) or undo (Ctrl+Z) before confirming.', 'warn'); return; }
  var btn = _rvEl('rv-confirm');
  btn.disabled = true; btn.classList.add('busy');
  var id = reviewState.eventId;
  var req = reviewState.relocated
    ? postJSON('/api/event/' + encodeURIComponent(id) + '/save', _rvSaveBody('confirmed'))
    : postJSON('/api/event/' + encodeURIComponent(id) + '/review-status', (function() {
        var b = { status: 'confirmed' };
        var t = _rvEl('rv-event-type').value;
        if (t !== 'undetermined') b.event_type = t;
        return b;
      })());
  req.then(function(data) {
      if (reviewState.eventId !== id) return;
      _rvAfterDecision();
      showNotice('Confirmed ' + esc(id) + (reviewState.relocated ? '' : ' (catalog location kept)') + (data && data.duplicate_warning ? ' — ' + esc(data.duplicate_warning) : ''), 'ok');
      advanceToNextUnreviewed();
    })
    .catch(function(err) { showNotice('Confirm failed: ' + esc(err.message), 'bad'); })
    .finally(function() { btn.disabled = false; btn.classList.remove('busy'); });
}

function _rvReject() {
  var btn = _rvEl('rv-reject');
  btn.disabled = true; btn.classList.add('busy');
  var id = reviewState.eventId;
  var body = { status: 'rejected' };
  var evTypeVal = _rvEl('rv-event-type').value;
  if (evTypeVal !== 'undetermined') body.event_type = evTypeVal;
  postJSON('/api/event/' + encodeURIComponent(id) + '/review-status', body)
    .then(function() {
      if (reviewState.eventId !== id) return;
      _rvAfterDecision();
      showNotice('Rejected ' + esc(id), 'ok');
      advanceToNextUnreviewed();
    })
    .catch(function(err) { showNotice('Reject failed: ' + esc(err.message), 'bad'); })
    .finally(function() { btn.disabled = false; btn.classList.remove('busy'); });
}

function closeReviewMode() {
  reviewState.picksModified = false;
  _rvEl('rv-unsaved-dot').classList.remove('active');
  _rvEl('review-overlay').classList.remove('visible');
  if (reviewMapLayers) reviewMapLayers.clearLayers();
  ['rings', 'events'].forEach(function(k) { if (_rvMap.groups[k]) _rvMap.groups[k].clearLayers(); });
  if (mainMapArcsLayer) mainMapArcsLayer.clearLayers();
}

function _rvRequestClose() {
  if (!reviewState.picksModified) { closeReviewMode(); return; }
  confirmDialog({
    title: 'Discard pick changes?',
    message: 'This event has unsaved pick edits. Closing drops them; Confirm or Save keeps them.',
    okLabel: 'Discard and close', danger: true,
  }).then(function(ok) { if (ok) closeReviewMode(); });
}

// Triage chip: shown on unreviewed rows only (reviewed rows carry a human
// decision that supersedes the automatic label). Hover for the reason.
function triageChip(e) {
  if (e.review_status || !e.triage || e.triage === 'ok' || e.triage === 'auto_reject') return '';
  return '<span class="triage-chip triage-flag" title="' + esc(e.triage_reason || '') + '">flag</span>';
}

// Detector chip: the event was found by the second detector only (PhaseNO),
// which PhaseNet's picks corroborate. Shown on every row, reviewed or not.
function detectorChip(e) {
  if (!e.detector) return '';
  var why = 'Found by ' + e.detector + ' only';
  if (e.corroborating_picks != null) why += '; ' + e.corroborating_picks + ' of its picks match PhaseNet picks';
  return '<span class="triage-chip detector-chip" title="' + esc(why) + '">' + esc(e.detector) + '</span>';
}

// ── Review queue ────────────────────────────────────────────────
function updateReviewQueueCount() {
  fetchJSON('/api/catalog?review_status=queue&per_page=1')
    .then(function(data) {
      var n = (data && data.total) || 0;
      var btn = _rvEl('cat-review-next');
      if (btn) {
        btn.hidden = n === 0;
        var c = _rvEl('cat-queue-count');
        if (c) c.textContent = '(' + n + ')';
      }
      var chip = _rvEl('rv-queue');
      if (chip) {
        chip.textContent = n > 0 ? n + ' in queue' : 'queue clear';
        chip.classList.toggle('rv-queue-clear', n === 0);
      }
    })
    .catch(function() {});
}

function advanceToNextUnreviewed() {
  updateReviewQueueCount();
  fetchJSON('/api/catalog?review_status=queue&per_page=1&sort_by=time&sort_order=asc')
    .then(function(data) {
      if (data && data.events && data.events.length > 0) {
        openReviewMode(data.events[0].event_id);
      } else {
        showNotice('Queue clear: every event has been reviewed.', 'ok');
        closeReviewMode();
      }
    })
    .catch(function() {});
}

// ── Wiring ──────────────────────────────────────────────────────
function _rvSetPickMode(mode) {
  reviewState.pickMode = mode;
  document.querySelectorAll('.pick-mode-btn').forEach(function(b) { b.classList.toggle('active', b.getAttribute('data-mode') === mode); });
  _rvSyncViewControls();
}

document.querySelectorAll('.pick-mode-btn').forEach(function(btn) {
  btn.addEventListener('click', function() { _rvSetPickMode(btn.getAttribute('data-mode')); });
});
_rvEl('rv-zoom-reset').addEventListener('click', rvResetView);
_rvEl('rv-align').addEventListener('click', function(ev) {
  var b = ev.target.closest('[data-align]'); if (b) rvSetAlign(b.getAttribute('data-align'));
});
_rvEl('rv-scale').addEventListener('click', function(ev) {
  var b = ev.target.closest('[data-scale]'); if (b) rvSetScale(b.getAttribute('data-scale'));
});
_rvEl('rv-keys').addEventListener('click', function() { openShortcutsDialog(); });
_rvEl('rv-gain').addEventListener('click', function() { rvSetGain(1); });
_rvEl('rv-gain-up').addEventListener('click', function() { rvSetGain(reviewState.gain * 1.5); });
_rvEl('rv-gain-down').addEventListener('click', function() { rvSetGain(reviewState.gain / 1.5); });
// Filter preset: remembered; reloads at once, except Custom, which reveals
// the corner inputs (Enter or Reload applies them).
wfFilterFill(_rvEl('rv-filter'));
wfFilterRestore(_rvEl('rv-filter'), _rvEl('rv-fmin'), _rvEl('rv-fmax'), _rvEl('rv-filter-custom'), prefGet('rv.filter', null));
_rvEl('rv-filter').addEventListener('change', function() {
  wfFilterSyncCustom(_rvEl('rv-filter'), _rvEl('rv-filter-custom'));
  if (_rvEl('rv-filter').value === 'custom') { _rvEl('rv-fmin').focus(); return; }
  if (reviewState.eventId) loadReviewWaveforms();
  else prefSet('rv.filter', wfFilterState(_rvEl('rv-filter'), _rvEl('rv-fmin'), _rvEl('rv-fmax')));
});
// Signal controls apply at once: selects on change, typed numbers on
// change or Enter (debounced so spinner clicks coalesce into one load).
['rv-channel', 'rv-spectrogram'].forEach(function(id) {
  _rvEl(id).addEventListener('change', function() { if (reviewState.eventId) loadReviewWaveforms(); });
});
var _rvReloadTimer = null;
function _rvReloadSoon() {
  clearTimeout(_rvReloadTimer);
  _rvReloadTimer = setTimeout(function() { if (reviewState.eventId) loadReviewWaveforms(); }, 350);
}
['rv-before', 'rv-after', 'rv-fmin', 'rv-fmax'].forEach(function(id) {
  _rvEl(id).addEventListener('change', _rvReloadSoon);
  _rvEl(id).addEventListener('keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); _rvReloadSoon(); } });
});
_rvEl('rv-relocate').addEventListener('click', _rvRelocate);
_rvEl('rv-save').addEventListener('click', _rvSave);
_rvEl('rv-confirm').addEventListener('click', _rvConfirm);
_rvEl('rv-reject').addEventListener('click', _rvReject);
_rvEl('rv-close').addEventListener('click', _rvRequestClose);
_rvEl('rv-undo').addEventListener('click', undo);
_rvEl('rv-redo').addEventListener('click', redo);

// Pick table: click a row to jump to the station, hover to highlight the
// pick on its canvas, × to delete.
(function() {
  var tbody = _rvEl('rv-picks-body');
  if (!tbody) return;
  tbody.addEventListener('click', function(ev) {
    var del = ev.target.closest('[data-del]');
    if (del) {
      var i = parseInt(del.getAttribute('data-del'), 10);
      var p = reviewState.picks[i]; if (!p) return;
      pushUndo();
      reviewState.picks.splice(i, 1);
      reviewState._hiPick = null;
      _rvAfterPicksChanged(true, p.network, p.station);
      return;
    }
    var tr = ev.target.closest('tr[data-sta]');
    if (tr) _rvFocusStation(tr.getAttribute('data-net'), tr.getAttribute('data-sta'));
  });
  tbody.addEventListener('keydown', function(ev) {
    var tr = ev.target.closest('tr[data-sta]'); if (!tr) return;
    if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); _rvFocusStation(tr.getAttribute('data-net'), tr.getAttribute('data-sta')); }
    else if ((ev.key === 'Delete' || ev.key === 'Backspace') && tr.hasAttribute('data-i')) {
      ev.preventDefault(); ev.stopPropagation();
      var b = tr.querySelector('[data-del]'); if (b) b.click();
    }
  });
  var hoverRow = null;
  tbody.addEventListener('mouseover', function(ev) {
    var tr = ev.target.closest('tr[data-i]');
    if (tr === hoverRow) return;
    var prev = reviewState._hiPick;
    hoverRow = tr;
    reviewState._hiPick = tr ? reviewState.picks[parseInt(tr.getAttribute('data-i'), 10)] || null : null;
    if (prev && prev !== reviewState._hiPick) redrawStationCanvases(prev.network, prev.station);
    if (reviewState._hiPick) redrawStationCanvases(reviewState._hiPick.network, reviewState._hiPick.station);
  });
  tbody.addEventListener('mouseleave', function() {
    hoverRow = null;
    var prev = reviewState._hiPick;
    reviewState._hiPick = null;
    if (prev) redrawStationCanvases(prev.network, prev.station);
  });
})();

// Trace labels: helicorder link.
_rvEl('rv-body').addEventListener('click', function(ev) {
  var b = ev.target.closest('.rv-heli'); if (!b) return;
  var day = reviewState.eventTime ? String(reviewState.eventTime).slice(0, 10) : null;
  var sta = b.getAttribute('data-sta');
  if (reviewState.picksModified) {
    confirmDialog({ title: 'Leave review?', message: 'This event has unsaved pick edits. Opening the helicorder closes review and drops them.', okLabel: 'Discard and open', danger: true })
      .then(function(ok) { if (ok) { closeReviewMode(); openHelicorderFor(sta, day); } });
  } else {
    closeReviewMode();
    openHelicorderFor(sta, day);
  }
});

// Canvases are sized to their CSS box; redraw when the trace column resizes.
if (window.ResizeObserver) {
  new ResizeObserver(function() {
    if (_rvEl('review-overlay').classList.contains('visible') && reviewState.traces.length) _rvScheduleRedraw();
  }).observe(_rvEl('rv-body'));
}

// Keyboard shortcuts in review mode
document.addEventListener('keydown', function(e) {
  if (!_rvEl('review-overlay').classList.contains('visible')) return;
  if (document.querySelector('.modal-overlay.open')) return;
  var tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (e.target.closest && e.target.closest('#rv-picks-body')) {
    if (e.key === 'Enter' || e.key === 'Delete' || e.key === 'Backspace') return;   // handled by the table
  }

  var key = e.key.toLowerCase();

  if ((e.ctrlKey || e.metaKey) && key === 'z' && !e.shiftKey) { undo(); e.preventDefault(); return; }
  if ((e.ctrlKey || e.metaKey) && (key === 'y' || (key === 'z' && e.shiftKey))) { redo(); e.preventDefault(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  // Over a trace, P / S / D act at the cursor; elsewhere they pick a mode.
  var h = _rvHover;
  if (h && !reviewState.dragPick && !reviewState.zoomDrag) {
    if (key === 'p' || key === 's') { _rvAddPickAt(h.canvas, h.trace, h.clientX, key.toUpperCase()); e.preventDefault(); return; }
    if (key === 'd' || key === 'delete' || key === 'backspace') { _rvDeletePickNear(h.canvas, h.trace, h.clientX); e.preventDefault(); return; }
  }
  var modeMap = { p: 'addP', s: 'addS', d: 'delete', g: 'drag', z: 'zoom' };
  if (modeMap[key]) { _rvSetPickMode(modeMap[key]); e.preventDefault(); return; }
  switch (key) {
    case 'r': _rvRelocate(); break;
    case 'c': _rvConfirm(); break;
    case 'x': _rvReject(); break;
    case 'n': advanceToNextUnreviewed(); break;
    case 'a': rvSetAlign(reviewState.align === 'p' ? 'ot' : 'p'); break;
    case 't': rvSetScale(reviewState.scale === 'auto' ? 'common' : 'auto'); break;
    case '+': case '=': { var vc = _rvCurrentView(); if (vc) rvZoomAt((vc.start + vc.end) / 2, 0.5); break; }
    case '-': case '_': { var vo = _rvCurrentView(); if (vo) rvZoomAt((vo.start + vo.end) / 2, 2); break; }
    case '0': rvResetView(); break;
    case 'arrowleft': rvPan(-0.2); break;
    case 'arrowright': rvPan(0.2); break;
    case 'arrowup': rvSetGain(reviewState.gain * 1.5); break;
    case 'arrowdown': rvSetGain(reviewState.gain / 1.5); break;
    case 'escape':
      if (reviewState.view) { rvResetView(); break; }   // first Esc fits, second closes
      _rvRequestClose(); break;
    default: return;
  }
  e.preventDefault();
});
