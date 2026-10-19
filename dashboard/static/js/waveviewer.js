/* El Paso Seismic Monitor — waveviewer.js
 * Waveviewer tab: an arbitrary UTC window across every station, drawn by
 * the shared zoomable viewer (createWaveView in waveforms.js).
 *
 * Classic script sharing one global scope with its siblings; no build step.
 * Load order is fixed in index.html (definitions first, boot.js last):
 *   theme-chrome.js → map.js → util.js → monitor.js → pipeline-panels.js → filters-polling.js → tabs.js → helicorder.js → catalog.js → waveforms.js → review.js → waveviewer.js → pipeline-control.js → boot.js
 */

// ── Waveviewer Tab ──────────────────────────────────────────────
var wvView = null;
var _wvReqSeq = 0;
var _wvLastWindow = null;    // {start: Date, end: Date} of the loaded window

function _wvEl(id) { return document.getElementById(id); }
function _wvPad2(v) { var s = String(parseInt(v, 10)); return s.length < 2 ? '0' + s : s; }

// Read the toolbar into a UTC start Date, or null with a notice.
function _wvReadStart(quiet) {
  var dateVal = _wvEl('wv-date').value, hh = _wvEl('wv-hh').value, mm = _wvEl('wv-mm').value;
  if (!dateVal || hh === '' || mm === '') {
    if (!quiet) showNotice('Enter a date, hour and minute (UTC) first.', 'warn');
    return null;
  }
  var ss = _wvEl('wv-ss').value || '0';
  var d = new Date(dateVal + 'T' + _wvPad2(hh) + ':' + _wvPad2(mm) + ':' + _wvPad2(ss) + 'Z');
  return isNaN(d.getTime()) ? null : d;
}

function _wvWriteStart(d) {
  _wvEl('wv-date').value = d.toISOString().slice(0, 10);
  _wvEl('wv-hh').value = d.getUTCHours();
  _wvEl('wv-mm').value = d.getUTCMinutes();
  _wvEl('wv-ss').value = d.getUTCSeconds();
}

function _wvWindowSec() { return parseInt(_wvEl('wv-window').value, 10) || 60; }

function _wvSavePrefs() {
  prefSet('wv.last', {
    date: _wvEl('wv-date').value, hh: _wvEl('wv-hh').value, mm: _wvEl('wv-mm').value, ss: _wvEl('wv-ss').value,
    window: _wvEl('wv-window').value, channel: _wvEl('wv-channel').value,
    filter: wfFilterState(_wvEl('wv-filter'), _wvEl('wv-fmin'), _wvEl('wv-fmax')), spec: _wvEl('wv-spectrogram').checked,
  });
}

function _wvRestorePrefs() {
  var p = prefGet('wv.last', null);
  if (p && p.date) {
    _wvEl('wv-date').value = p.date; _wvEl('wv-hh').value = p.hh; _wvEl('wv-mm').value = p.mm; _wvEl('wv-ss').value = p.ss || '0';
    if (p.window) _wvEl('wv-window').value = p.window;
    if (p.channel) _wvEl('wv-channel').value = p.channel;
    // Older prefs stored bare corners; carry them over as a custom filter.
    var flt = p.filter || ((p.fmin || p.fmax) ? { id: 'custom', fmin: p.fmin, fmax: p.fmax } : null);
    wfFilterRestore(_wvEl('wv-filter'), _wvEl('wv-fmin'), _wvEl('wv-fmax'), _wvEl('wv-filter-custom'), flt);
    _wvEl('wv-spectrogram').checked = !!p.spec;
  } else {
    _wvLatest(false);
  }
  wfFilterSyncCustom(_wvEl('wv-filter'), _wvEl('wv-filter-custom'));
}

// Point the window at the most recent data: now minus one window, on a
// whole minute.
function _wvLatest(load) {
  var d = new Date(Date.now() - _wvWindowSec() * 1000);
  d.setUTCSeconds(0, 0);
  _wvWriteStart(d);
  if (load) loadWaveviewerTraces();
}

function _wvStep(dir) {
  var d = _wvReadStart(); if (!d) return;
  _wvWriteStart(new Date(d.getTime() + dir * _wvWindowSec() * 1000));
  loadWaveviewerTraces();
}

function _wvEnsureView() {
  if (wvView) return;
  wvView = createWaveView({
    body: _wvEl('wv-trace-body'),
    readout: _wvEl('wv-zoom'),
    fitBtn: _wvEl('wv-zoom-reset'),
    scaleBtn: _wvEl('wv-scale'),
    gainEl: _wvEl('wv-gain'),
    isActive: function() {
      return activeTab === 'waveviewer' &&
        !document.getElementById('review-overlay').classList.contains('visible') &&
        !document.getElementById('waveform-overlay').classList.contains('visible');
    },
  });
}

function loadWaveviewerTraces() {
  _wvEnsureView();
  var startD = _wvReadStart(); if (!startD) return;
  var windowSec = _wvWindowSec();
  var endD = new Date(startD.getTime() + windowSec * 1000);
  var startISO = startD.toISOString(), endISO = endD.toISOString();
  var flt = wfFilterRead(_wvEl('wv-filter'), _wvEl('wv-fmin'), _wvEl('wv-fmax'));
  if (flt.error) { showNotice(flt.error, 'warn'); return; }
  _wvSavePrefs();

  var channel = _wvEl('wv-channel').value;
  var showSpec = _wvEl('wv-spectrogram').checked;

  var body = _wvEl('wv-trace-body');
  body.classList.add('loading');
  var summary = _wvEl('wv-summary');
  summary.textContent = 'Loading…';
  if (!body.querySelector('canvas')) body.innerHTML = '<div class="empty-state">Loading waveforms...</div>';

  // Ask for every sample when the window is short enough to afford it: the
  // server decimates by plain striding, which aliases, so a 1-minute window
  // at 100 Hz (6000 samples) should arrive intact. Long 3C windows fall
  // back to the server's decimation.
  var nTraces = channel === '3C' ? 3 : 1;
  var wantSamples = windowSec * 100;
  var maxSamples = (wantSamples * nTraces <= 100000) ? Math.min(100000, Math.max(10000, wantSamples)) : 10000;

  var url = '/api/waveforms/all?start=' + encodeURIComponent(startISO) +
    '&end=' + encodeURIComponent(endISO) +
    '&channel=' + encodeURIComponent(channel) +
    '&max_samples=' + maxSamples + '&spectrogram=' + showSpec + flt.query;

  var seq = ++_wvReqSeq;
  fetchJSON(url).then(function(data) {
    if (seq !== _wvReqSeq) return;
    body.classList.remove('loading');
    wvView.clear(null);
    if (!data.traces || data.traces.length === 0) {
      body.innerHTML = '<div class="empty-state">No waveform data available for this time window.</div>';
      summary.textContent = '';
      return;
    }
    _wvLastWindow = { start: startD, end: endD };
    var withData = data.traces.filter(function(t) { return t.has_data; });
    var totalPicks = 0;
    data.traces.forEach(function(t) { totalPicks += (t.picks ? t.picks.length : 0); });
    summary.innerHTML = '<span class="mono">' + esc(startISO.slice(0, 19).replace('T', ' ')) + '</span> → <span class="mono">' + esc(endISO.slice(11, 19)) + '</span> UTC · ' +
      withData.length + ' / ' + data.traces.length + ' traces · ' + totalPicks + ' pick' + (totalPicks === 1 ? '' : 's') +
      (maxSamples === 10000 && wantSamples > 10000 ? ' · <span title="Long window: the server returned every ' + Math.floor(wantSamples / 10000) + 'th sample">decimated</span>' : '');

    body.innerHTML = '';
    // Time axis zero = window start (no event here).
    wvView.refT = startD.getTime() / 1000;
    data.traces.forEach(function(tr) {
      if (!tr.data || tr.data.length === 0) { body.appendChild(_noDataRow(tr, 'waveform-trace')); return; }
      var div = document.createElement('div');
      div.className = 'waveform-trace';
      var label = document.createElement('div');
      label.className = 'waveform-trace-label';
      label.innerHTML = '<span>' + esc(tr.network + '.' + tr.station + '.' + tr.channel) + _wfTraceSummary(tr) + '</span>' +
        '<button class="link-btn wv-heli" data-sta="' + esc(tr.station) + '" title="Open this station’s helicorder for the day">helicorder</button>';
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
      body.appendChild(div);
      wvView.add(canvas, specCanvas, tr);
    });
  }).catch(function(err) {
    if (seq !== _wvReqSeq) return;
    body.classList.remove('loading');
    summary.textContent = '';
    body.innerHTML = '<div class="empty-state" style="color:var(--red)">Failed to load waveforms: ' + esc(err.message || 'unknown error') + '</div>';
  });
}

(function initWaveviewer() {
  wfFilterFill(_wvEl('wv-filter'));
  _wvRestorePrefs();
  _wvEl('wv-load').addEventListener('click', loadWaveviewerTraces);
  _wvEl('wv-prev').addEventListener('click', function() { _wvStep(-1); });
  _wvEl('wv-next').addEventListener('click', function() { _wvStep(1); });
  _wvEl('wv-latest').addEventListener('click', function() { _wvLatest(true); });
  ['wv-date', 'wv-hh', 'wv-mm', 'wv-ss', 'wv-fmin', 'wv-fmax'].forEach(function(id) {
    _wvEl(id).addEventListener('keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); loadWaveviewerTraces(); } });
  });
  ['wv-fmin', 'wv-fmax'].forEach(function(id) {
    _wvEl(id).addEventListener('change', function() { if (_wvEl('wv-trace-body').querySelector('canvas')) loadWaveviewerTraces(); else _wvSavePrefs(); });
  });
  // Changing the window, channel or spectrogram reloads when something is shown.
  ['wv-window', 'wv-channel', 'wv-spectrogram'].forEach(function(id) {
    _wvEl(id).addEventListener('change', function() { if (_wvEl('wv-trace-body').querySelector('canvas')) loadWaveviewerTraces(); else _wvSavePrefs(); });
  });
  // Filter preset: reloads at once; Custom just reveals the corner inputs
  // (Enter or Load applies them).
  _wvEl('wv-filter').addEventListener('change', function() {
    wfFilterSyncCustom(_wvEl('wv-filter'), _wvEl('wv-filter-custom'));
    if (_wvEl('wv-filter').value === 'custom') { _wvEl('wv-fmin').focus(); _wvSavePrefs(); return; }
    if (_wvEl('wv-trace-body').querySelector('canvas')) loadWaveviewerTraces(); else _wvSavePrefs();
  });
  _wvEl('wv-trace-body').addEventListener('click', function(ev) {
    var b = ev.target.closest('.wv-heli'); if (!b) return;
    openHelicorderFor(b.getAttribute('data-sta'), _wvEl('wv-date').value || null);
  });
})();
