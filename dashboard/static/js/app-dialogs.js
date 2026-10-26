/* El Paso Seismic Monitor — app-dialogs.js
 * Application dialogs: About (with release notes), Keyboard shortcuts,
 * Settings (UI preferences + read-only system facts), and the Logs viewer
 * over GET /api/logs/{step}. All are real modals; no window.alert().
 *
 * Classic script sharing one global scope with its siblings; no build step.
 * Load order is fixed in index.html (definitions first, boot.js last).
 */

var APP_VERSION = '1.3.11';

// Newest first. Keep entries short; this is what Help > About shows.
var RELEASE_NOTES = [
  { version: '1.3.11', date: '2026-10-26', items: [
    'Amplitude scale buttons renamed to the standard terms: Normalized (each trace to its own peak) and True amplitude (one scale for all traces). Same behaviour, T still toggles.',
  ]},
  { version: '1.3.10', date: '2026-10-20', items: [
    'Basemaps: Topo (Esri World Topographic, relief and contours) on the Monitor and review maps.',
  ]},
  { version: '1.3.9', date: '2026-10-20', items: [
    'Monitor map: quicker zoom (less scroll per level, shorter settle, a whole level per + / \u2212 click, half-level snap so tiles stay sharp) and tiles are no longer re-requested mid-animation.',
  ]},
  { version: '1.3.8', date: '2026-10-20', items: [
    'Review mode: larger map (wider side panel, more of its height to the map).',
  ]},
  { version: '1.3.7', date: '2026-10-20', items: [
    'Stations: wider detail drawer and taller noise plots; the Retired column is hidden while only active stations are listed.',
  ]},
  { version: '1.3.6', date: '2026-10-20', items: [
    'Stations: noise measured per station as a probabilistic power spectral density (McNamara & Buland). Table gains a Noise column (0.2\u20131 s median against the Peterson models, weekly trend, channel status); the drawer shows the PPSD with NLNM / NHNM, median and 10\u201390 % band for 1, 7 or 30 days, and a period-by-day heat map.',
  ]},
  { version: '1.3.5', date: '2026-10-20', items: [
    'Review picking without mode switches: hover a trace and press P or S to drop a pick at the cursor, D or Delete to remove the one under it. Left click adds P, right-click adds S, Shift+click deletes, pressing on a pick drags it. Mode buttons stay as a fallback.',
  ]},
  { version: '1.3.4', date: '2026-10-20', items: [
    'Monitor: event tally beside the Layers button (confirmed, to review, detected) for the selected range; hover for the confirmed breakdown by type, click to open the catalog filtered the same way.',
  ]},
  { version: '1.3.3', date: '2026-10-20', items: [
    'Filter preset 0.5\u20132 Hz \u00b7 Rg / blast: isolates the short-period Rayleigh wave that shallow quarry blasts excite, for the blast-versus-earthquake call.',
  ]},
  { version: '1.3.2', date: '2026-10-19', items: [
    'Palette tuned: white surfaces on cool grey for contrast, clearer semantic colours and a livelier accent; selected controls carry an accent tint; 4 px corners and hairline card shadows.',
  ]},
  { version: '1.3.1', date: '2026-10-19', items: [
    'Typeface: IBM Plex Sans and Plex Mono, bundled with the app (no font CDN), with tabular figures everywhere numbers line up.',
    'Map and plot colours (event dots, station triangles, picks, pipeline steps) now come from the stylesheet, so they match the palette in both themes.',
  ]},
  { version: '1.3.0', date: '2026-10-19', items: [
    'New look: neutral greys instead of the stock web palette, calmer semantic colours, one small corner radius, no pills, flat chrome.',
    'Labels are sentence case at a readable size; the tracked uppercase captions are gone.',
    'Tabs are plain text on a rule with the active one underlined; selected segments are a tint, not an orange fill. Pipeline state badges are tinted, Start / Stop are outlined.',
    'Catalog: status reads as plain text with a small dot; detector and triage tags are quiet mono labels.',
  ]},
  { version: '1.2.1', date: '2026-10-19', items: [
    'Review map: Layers panel with the same basemaps and overlays as the Monitor map (faults, quarries, study area), plus distance rings and the other catalog events in range; choices remembered.',
    'Waveform filtering: one preset list everywhere (HP 1 Hz, 0.5\u20135 regional, 1\u201310 local, 2\u201320 small local, 5\u201330 onsets, custom corners); the last choice is remembered. Event popup gains the filter.',
    'Review controls tidied: window as \u2212before / +after, one Filter select, Scale as a two-way switch, icon undo / redo, shortcuts behind a ? button; decision buttons grouped in the header.',
    'No more Reload buttons: review and popup controls apply the moment they change. Scripts are versioned so a reload never mixes a new page with cached code.',
  ]},
  { version: '1.2.0', date: '2026-10-16', items: [
    'Review mode: align traces on origin time or on each station\u2019s P; per-trace or common amplitude scale with gain; cursor readout shows offset, UTC clock and amplitude.',
    'Review mode: pick table with residuals under the map (click to jump, hover to highlight, delete); trace labels list picks; stations without picks called out.',
    'Review mode: predicted P / S guides from the current location; relocation shows RMS, error ellipse and the change versus the catalog; ellipse and catalog position drawn on the map.',
    'Review mode: state-aware Relocate / Save / Confirm; "Confirm as-is" keeps the catalog location; dialogs and toasts replace browser alerts.',
    'Waveviewer and event waveforms: drag-to-zoom, Ctrl+wheel, pan, gain and common scale; previous / next / latest window; last query remembered; full-resolution samples for short windows.',
    'Waveforms draw a min/max envelope when denser than the pixels, so narrow spikes never vanish; canvases redraw on resize.',
  ]},
  { version: '1.1.0', date: '2026-10-16', items: [
    'Monitor: tabs and range tools on one row, one state-aware pipeline control, compact zoom with Fit network, collapsible legend, basemap and layer choices remembered.',
    'Stations tab: sortable asset grid with latency, coverage and detections; detail drawer; add / retire with dry-run preview.',
    'Review mode: shared zoom and pan across traces (Zoom mode, Ctrl+wheel, keys), spectrograms stay aligned; band-pass presets.',
    'Catalog grid: dense rows, mono numerics, UTC/Local toggle, rows per page, keyboard navigation (Enter, R, W).',
    'One status vocabulary everywhere: Confirmed, Rejected, Unreviewed, Auto-rejected; EQ / QB type pills.',
    'Waveform canvases: reserved time-axis band, unit on the top tick, nice tick intervals.',
    'Data completeness drawn on a canvas (25k cells in under a millisecond), retired stations collapsed.',
    'Settings, Logs viewer, About and Shortcuts as proper dialogs.',
  ]},
  { version: '1.0', date: '2026-07', items: [
    'Monitor map, Pipeline panels, Catalog, Waveviewer, Helicorder, Review mode with relocation; desktop app packaging.',
  ]},
];

function _dlgOpen(id) { var m = document.getElementById(id); if (m) m.classList.add('open'); }
function _dlgClose(id) { var m = document.getElementById(id); if (m) m.classList.remove('open'); }

// ── About ───────────────────────────────────────────────────────
function openAboutDialog(scrollToNotes) {
  var body = document.getElementById('about-body');
  var notes = RELEASE_NOTES.map(function(r) {
    return '<div class="rn-entry"><div class="rn-head"><b>v' + esc(r.version) + '</b><span class="ov-dim">' + esc(r.date) + '</span></div><ul>' +
      r.items.map(function(i) { return '<li>' + esc(i) + '</li>'; }).join('') + '</ul></div>';
  }).join('');
  body.innerHTML =
    '<div class="about-hero">' +
      '<svg class="about-mark" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="1 13 5 13 7 11 9 15 11 5 13 19 15 9 17 13 19 13 23 13"/></svg>' +
      '<div><div class="about-name">El Paso Seismic Monitor</div><div class="about-ver mono">v' + esc(APP_VERSION) + '</div>' +
      '<div class="ov-dim">Local seismic detection, association and cataloguing for the El Paso / southern Rio Grande Rift area. By Marc Garcia.</div></div>' +
    '</div>' +
    '<div class="about-cols">' +
      '<div><div class="st-section-title">Components</div>' +
        '<div class="detail-row"><span class="detail-label">Detection</span><span class="detail-value">PhaseNet (SeisBench) + PhaseNO</span></div>' +
        '<div class="detail-row"><span class="detail-label">Association</span><span class="detail-value">GaMMA (BGMM)</span></div>' +
        '<div class="detail-row"><span class="detail-label">Bulk location</span><span class="detail-value">GaMMA</span></div>' +
        '<div class="detail-row"><span class="detail-label">Review relocation</span><span class="detail-value">NonLinLoc</span></div>' +
        '<div class="detail-row"><span class="detail-label">Basemaps</span><span class="detail-value">OpenFreeMap · CARTO · OSM</span></div>' +
      '</div>' +
      '<div><div class="st-section-title">This instance</div><div id="about-sys"><div class="ov-empty">Loading…</div></div></div>' +
    '</div>' +
    '<div class="st-section-title" id="about-notes-title">Release notes</div><div class="rn-list">' + notes + '</div>';
  _dlgOpen('about-modal');
  _fillSystemFacts(document.getElementById('about-sys'));
  if (scrollToNotes) setTimeout(function() { document.getElementById('about-notes-title').scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 50);
}

function _fillSystemFacts(el) {
  function row(k, v) { return '<div class="detail-row"><span class="detail-label">' + k + '</span><span class="detail-value">' + v + '</span></div>'; }
  Promise.all([fetchJSON('/api/health').catch(function() { return null; }), fetchJSON('/api/disk').catch(function() { return null; })]).then(function(r) {
    var h = r[0], d = r[1];
    if (!h) { el.innerHTML = '<div class="ov-empty">Health endpoint unavailable.</div>'; return; }
    var up = h.uptime_seconds != null ? fmtDur(h.uptime_seconds) : '—';
    var al = h.alerting || {};
    el.innerHTML =
      row('Status', '<span class="pill pill-' + (h.status === 'healthy' ? 'ok' : 'warn') + '">' + esc(h.status || '?') + '</span>') +
      row('Pipeline', esc(h.pipeline_status || '—')) +
      row('Dashboard uptime', esc(up)) +
      row('Catalog', (h.catalog_size != null ? h.catalog_size + ' events' : '—')) +
      row('Alerts', 'email ' + (al.email ? '✓' : '—') + ' · webhook ' + (al.webhook ? '✓' : '—')) +
      row('NLLoc grids', (h.nlloc_missing_grids && h.nlloc_missing_grids.length) ? '<span class="sd-warn">' + h.nlloc_missing_grids.length + ' missing</span>' : 'complete') +
      (d ? row('Disk', d.usage_percent + '% used · ' + d.free_gb + ' GB free') : '') +
      row('Served from', '<span class="mono">' + esc(location.host) + '</span>');
  });
}

// ── Shortcuts ───────────────────────────────────────────────────
var SHORTCUTS = [
  ['Catalog', [['↑ ↓  Home End', 'Move between rows'], ['PgUp PgDn', 'Previous / next page'], ['Enter', 'Open on the map'], ['R', 'Open in review mode'], ['W', 'Open waveforms']]],
  ['Stations', [['↑ ↓', 'Move between rows'], ['Enter', 'Select station'], ['H', 'Open its helicorder']]],
  ['Waveviewer / Waveforms', [['drag', 'Zoom to a span (shows Δt)'], ['Ctrl + wheel / pinch', 'Zoom about the cursor'], ['Shift + wheel', 'Pan'], ['double-click / 0', 'Fit the whole window'], ['+ / −  ← →', 'Zoom / pan'], ['↑ ↓', 'Gain up / down'], ['T', 'Normalized / true amplitude']]],
  ['Review — picking', [['P / S (over a trace)', 'Add a P or S pick at the cursor'], ['D / Delete (over a pick)', 'Delete the pick under the cursor'], ['click / right-click', 'Add P / add S'], ['Shift + click', 'Delete the pick under the cursor'], ['press on a pick', 'Drag it'], ['P S D G Z (off the traces)', 'Switch mode'], ['Ctrl+Z / Ctrl+Y', 'Undo / redo'], ['Delete (pick table)', 'Delete the focused pick']]],
  ['Review — view', [['Z', 'Zoom mode: drag a span, click = 2×, double-click fits'], ['Ctrl + wheel / pinch', 'Zoom about the cursor'], ['Shift + wheel', 'Pan'], ['+ / −', 'Zoom in / out'], ['← →', 'Pan 20 %'], ['0', 'Fit the whole window'], ['A', 'Align on origin time / on P'], ['T', 'Normalized / true amplitude'], ['↑ ↓', 'Gain up / down']]],
  ['Review — decisions', [['R', 'Relocate'], ['c', 'Confirm (as-is when not relocated) and open next'], ['x', 'Reject and open next'], ['n', 'Next unreviewed'], ['Esc', 'Fit, then close']]],
];

// ── Confirm dialog ──────────────────────────────────────────────
// confirmDialog({title, message, okLabel, cancelLabel, danger}) → Promise<boolean>.
// Replaces window.confirm(): styled, theme-aware, Esc / backdrop = cancel.
var _confirmResolve = null;
function confirmDialog(opts) {
  opts = opts || {};
  var m = document.getElementById('confirm-modal');
  if (!m) return Promise.resolve(window.confirm(opts.message || opts.title || 'Continue?'));
  if (_confirmResolve) _confirmResolve(false);
  document.getElementById('confirm-title').textContent = opts.title || 'Confirm';
  document.getElementById('confirm-message').textContent = opts.message || '';
  var ok = document.getElementById('confirm-ok'), cancel = document.getElementById('confirm-cancel');
  ok.textContent = opts.okLabel || 'OK';
  cancel.textContent = opts.cancelLabel || 'Cancel';
  ok.classList.toggle('sa-danger', !!opts.danger);
  // Open on the next tick: the keypress that asked for the dialog (Esc in
  // review mode) must not also be the keypress that cancels it.
  var p = new Promise(function(resolve) { _confirmResolve = resolve; });
  setTimeout(function() {
    if (_confirmResolve) { m.classList.add('open'); (opts.danger ? cancel : ok).focus(); }
  }, 0);
  return p;
}
function _confirmFinish(val) {
  var m = document.getElementById('confirm-modal');
  if (m) m.classList.remove('open');
  var r = _confirmResolve; _confirmResolve = null;
  if (r) r(val);
}

function openShortcutsDialog() {
  var body = document.getElementById('shortcuts-body');
  body.innerHTML = '<div class="sc-grid">' + SHORTCUTS.map(function(g) {
    return '<div class="sc-group"><div class="st-section-title">' + esc(g[0]) + '</div>' +
      g[1].map(function(k) { return '<div class="sc-row"><kbd>' + esc(k[0]) + '</kbd><span>' + esc(k[1]) + '</span></div>'; }).join('') + '</div>';
  }).join('') + '</div>';
  _dlgOpen('shortcuts-modal');
}

// ── Settings ────────────────────────────────────────────────────
function openSettingsDialog() {
  var m = document.getElementById('settings-modal');
  var theme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  m.querySelectorAll('[data-theme-opt]').forEach(function(b) { b.classList.toggle('active', b.getAttribute('data-theme-opt') === theme); });
  m.querySelectorAll('[data-tz-opt]').forEach(function(b) { b.classList.toggle('active', b.getAttribute('data-tz-opt') === (typeof catTimeMode !== 'undefined' ? catTimeMode : 'utc')); });
  var pp = document.getElementById('set-per-page'); if (pp && typeof catPerPage !== 'undefined') pp.value = String(catPerPage);
  document.getElementById('set-notify').checked = prefGet('notify.newEvents', true);
  document.getElementById('set-auto-rejected').checked = prefGet('map.showAutoRejected', false);
  _fillSystemFacts(document.getElementById('settings-sys'));
  _dlgOpen('settings-modal');
}

// ── Logs viewer ─────────────────────────────────────────────────
var LOG_STEPS = ['ingest', 'process', 'detect', 'associate', 'catalog'];
var _logState = { step: 'ingest', lines: 200, follow: false, timer: null, text: '' };

function openLogsDialog(step) {
  if (step && LOG_STEPS.indexOf(step) >= 0) _logState.step = step;
  var tabs = document.getElementById('logs-tabs');
  tabs.innerHTML = LOG_STEPS.map(function(s) {
    return '<button class="seg-btn' + (s === _logState.step ? ' active' : '') + '" data-step="' + s + '">' + (STEP_SHORT[s] || s) + '</button>';
  }).join('');
  document.getElementById('logs-lines').value = String(_logState.lines);
  document.getElementById('logs-follow').checked = _logState.follow;
  _dlgOpen('logs-modal');
  loadLogTail();
}

function loadLogTail() {
  var pre = document.getElementById('logs-body');
  var atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
  fetch('/api/logs/' + encodeURIComponent(_logState.step) + '?lines=' + _logState.lines)
    .then(function(r) { return r.text().then(function(t) { if (!r.ok) throw new Error(t || ('HTTP ' + r.status)); return t; }); })
    .then(function(text) {
      _logState.text = text;
      _renderLog();
      if (atBottom || _logState.follow) pre.scrollTop = pre.scrollHeight;
      document.getElementById('logs-meta').textContent = _logState.step + '.log · last ' + _logState.lines + ' lines · ' + new Date().toLocaleTimeString();
    })
    .catch(function(err) { pre.textContent = 'Failed to load log: ' + (err.message || err); });
  clearTimeout(_logState.timer);
  if (_logState.follow && document.getElementById('logs-modal').classList.contains('open')) {
    _logState.timer = setTimeout(loadLogTail, 5000);
  }
}

function _renderLog() {
  var pre = document.getElementById('logs-body');
  var q = document.getElementById('logs-filter').value.trim().toLowerCase();
  var lines = _logState.text.split('\n');
  if (q) lines = lines.filter(function(l) { return l.toLowerCase().indexOf(q) >= 0; });
  // Light severity colouring without parsing the format: WARN/ERROR tokens.
  pre.innerHTML = lines.map(function(l) {
    var cls = /\b(ERROR|CRITICAL|Traceback)\b/.test(l) ? 'lg-err' : /\bWARN(ING)?\b/.test(l) ? 'lg-warn' : '';
    return cls ? '<span class="' + cls + '">' + esc(l) + '</span>' : esc(l);
  }).join('\n');
  document.getElementById('logs-count').textContent = q ? lines.length + ' matching' : '';
}

// ── Wiring ──────────────────────────────────────────────────────
(function wireAppDialogs() {
  // version badge in the topbar
  var ver = document.getElementById('brand-ver'); if (ver) ver.textContent = 'v' + APP_VERSION;

  ['about-modal', 'shortcuts-modal', 'settings-modal', 'logs-modal'].forEach(function(id) {
    var m = document.getElementById(id); if (!m) return;
    m.addEventListener('click', function(e) { if (e.target === m) m.classList.remove('open'); });
    m.querySelectorAll('[data-close]').forEach(function(b) { b.addEventListener('click', function() { m.classList.remove('open'); }); });
  });
  document.addEventListener('keydown', function(e) {
    if (e.key !== 'Escape') return;
    ['about-modal', 'shortcuts-modal', 'settings-modal', 'logs-modal'].forEach(_dlgClose);
    var cmEl = document.getElementById('confirm-modal');
    if (_confirmResolve && cmEl && cmEl.classList.contains('open')) _confirmFinish(false);
  });
  var cm = document.getElementById('confirm-modal');
  if (cm) {
    cm.addEventListener('click', function(e) { if (e.target === cm) _confirmFinish(false); });
    document.getElementById('confirm-ok').addEventListener('click', function() { _confirmFinish(true); });
    document.getElementById('confirm-cancel').addEventListener('click', function() { _confirmFinish(false); });
  }

  // Settings controls
  var sm = document.getElementById('settings-modal');
  if (sm) {
    sm.addEventListener('click', function(e) {
      var t = e.target.closest('[data-theme-opt]');
      if (t) { switchAppTheme(t.getAttribute('data-theme-opt')); sm.querySelectorAll('[data-theme-opt]').forEach(function(b) { b.classList.toggle('active', b === t); }); return; }
      var z = e.target.closest('[data-tz-opt]');
      if (z) { var b = document.querySelector('#cat-time-mode [data-tz="' + z.getAttribute('data-tz-opt') + '"]'); if (b) b.click(); sm.querySelectorAll('[data-tz-opt]').forEach(function(x) { x.classList.toggle('active', x === z); }); return; }
    });
    document.getElementById('set-per-page').addEventListener('change', function() {
      var pp = document.getElementById('cat-per-page'); if (pp) { pp.value = this.value; pp.dispatchEvent(new Event('change')); }
    });
    document.getElementById('set-notify').addEventListener('change', function() { prefSet('notify.newEvents', this.checked); });
    document.getElementById('set-auto-rejected').addEventListener('change', function() {
      prefSet('map.showAutoRejected', this.checked);
      if (typeof showAutoRejected !== 'undefined' && showAutoRejected !== this.checked) document.getElementById('toggle-auto-rejected').click();
    });
    document.getElementById('set-reset').addEventListener('click', function() {
      ['theme', 'cat.timeMode', 'cat.perPage', 'notify.newEvents', 'map.showAutoRejected'].forEach(function(k) { try { localStorage.removeItem(k); } catch (e) {} });
      location.reload();
    });
  }

  // Logs controls
  var lm = document.getElementById('logs-modal');
  if (lm) {
    document.getElementById('logs-tabs').addEventListener('click', function(e) {
      var b = e.target.closest('[data-step]'); if (!b) return;
      _logState.step = b.getAttribute('data-step');
      lm.querySelectorAll('#logs-tabs .seg-btn').forEach(function(x) { x.classList.toggle('active', x === b); });
      loadLogTail();
    });
    document.getElementById('logs-lines').addEventListener('change', function() { _logState.lines = parseInt(this.value, 10) || 200; loadLogTail(); });
    document.getElementById('logs-follow').addEventListener('change', function() { _logState.follow = this.checked; loadLogTail(); });
    document.getElementById('logs-refresh').addEventListener('click', loadLogTail);
    var ft = null;
    document.getElementById('logs-filter').addEventListener('input', function() { clearTimeout(ft); ft = setTimeout(_renderLog, 120); });
    lm.querySelectorAll('[data-close]').forEach(function(b) { b.addEventListener('click', function() { clearTimeout(_logState.timer); }); });
  }
})();
