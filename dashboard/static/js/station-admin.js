/* El Paso Seismic Monitor — station-admin.js
 * Add / retire stations from the Stations tab, wrapping the backend routes
 * around scripts/add_station.py:
 *   POST /api/stations                      (dry_run defaults to true)
 *   POST /api/stations/{station}/retire     (dry_run defaults to true)
 *   GET  /api/stations/jobs                 (NLLoc grid rebuilds)
 *
 * Every change is two steps: a dry-run preview that shows the entry the
 * server would write plus its warnings, then an explicit confirm that
 * re-sends the same payload with dry_run:false. The confirm button is only
 * enabled while the form matches the previewed payload. 423 means the
 * pipeline is running (or the nightly run is imminent) and is explained
 * as such rather than as an error.
 *
 * Classic script sharing one global scope with its siblings; no build step.
 * Load order is fixed in index.html (definitions first, boot.js last).
 */

// ── Shared helpers ──────────────────────────────────────────────
function showNotice(text, kind) {
  // kind: 'ok' | 'warn' | 'bad' | undefined
  var stack = document.getElementById('toast-stack');
  if (!stack) { stack = document.createElement('div'); stack.id = 'toast-stack'; document.body.appendChild(stack); }
  var t = document.createElement('div');
  t.className = 'toast toast-' + (kind || 'info');
  t.innerHTML = '<span>' + text + '</span><button class="toast-x" aria-label="Dismiss">&times;</button>';
  t.addEventListener('click', function() { t.remove(); });
  stack.appendChild(t);
  setTimeout(function() { if (t.parentNode) t.remove(); }, kind === 'bad' ? 20000 : 9000);
}

// POST JSON and normalise errors into {status, detail}.
function postJSON(url, body) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(function(r) {
      return r.text().then(function(txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = { detail: txt }; }
        if (!r.ok) {
          var detail = data && data.detail;
          if (Array.isArray(detail)) detail = detail.map(function(d) { return (d.loc ? d.loc.slice(-1)[0] + ': ' : '') + d.msg; }).join('; ');
          var err = new Error(detail || ('HTTP ' + r.status));
          err.status = r.status;
          throw err;
        }
        return data;
      });
    });
}

function _saExplain(err) {
  if (err.status === 423) return 'The pipeline is running or the nightly run starts within 15 minutes. Changing stations mid-run could split a day, so this is refused until the pipeline is waiting.';
  if (err.status === 409) return 'That station already exists.';
  if (err.status === 404) return 'Unknown station.';
  if (err.status === 415 || err.status === 422) return 'Invalid input: ' + err.message;
  if (err.status === 400) return err.message;
  if (err.status === 404 && /stations/.test(err.message)) return err.message;
  return err.message || 'Request failed.';
}

function _saEntryTable(entry) {
  if (!entry) return '';
  var keys = ['network', 'station', 'latitude', 'longitude', 'elevation_m', 'model', 'channels', 'location', 'sample_rate_hz', 'start_date', 'end_date', 'deployment', 'fdsnws_url'];
  var rows = keys.filter(function(k) { return entry[k] !== undefined && entry[k] !== '' && entry[k] !== null; }).map(function(k) {
    var v = entry[k];
    if (typeof v === 'object') v = JSON.stringify(v);
    return '<div class="detail-row"><span class="detail-label">' + esc(k) + '</span><span class="detail-value mono">' + esc(String(v)) + '</span></div>';
  });
  var extra = Object.keys(entry).filter(function(k) { return keys.indexOf(k) < 0 && k !== 'instrument' && k !== 'channel_codes'; });
  if (extra.length) rows.push('<div class="detail-row"><span class="detail-label">other</span><span class="detail-value mono">' + esc(extra.join(', ')) + '</span></div>');
  return '<div class="sa-entry">' + rows.join('') + '</div>';
}

function _saWarnings(list) {
  if (!list || !list.length) return '<div class="sa-ok">No warnings.</div>';
  return '<ul class="sa-warn">' + list.map(function(w) { return '<li>' + esc(w) + '</li>'; }).join('') + '</ul>';
}

// ── Add station ─────────────────────────────────────────────────
var _saAddPreviewKey = null;   // JSON of the payload the last successful preview used

function _saAddPayload() {
  var g = function(id) { return document.getElementById(id).value.trim(); };
  var p = {
    network: g('sa-network').toUpperCase(),
    station: g('sa-station').toUpperCase(),
    lat: parseFloat(g('sa-lat')),
    lon: parseFloat(g('sa-lon')),
    elev_m: parseFloat(g('sa-elev')),
    model: g('sa-model'),
    start_date: g('sa-start'),
    location: g('sa-location') || '00',
    sample_rate: parseFloat(g('sa-rate')) || 100,
  };
  if (g('sa-channels')) p.channels = g('sa-channels');
  if (g('sa-fdsn')) p.fdsnws_url = g('sa-fdsn');
  return p;
}

function _saAddValidate(p) {
  if (!/^[A-Z0-9]{1,2}$/.test(p.network)) return 'Network must be 1–2 letters or digits.';
  if (!/^[A-Z0-9]{1,5}$/.test(p.station)) return 'Station code must be 1–5 letters or digits.';
  if (isNaN(p.lat) || p.lat < -90 || p.lat > 90) return 'Latitude is required (decimal degrees).';
  if (isNaN(p.lon) || p.lon < -180 || p.lon > 180) return 'Longitude is required (decimal degrees).';
  if (isNaN(p.elev_m)) return 'Elevation in metres is required.';
  if (!p.model) return 'Pick an instrument model.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.start_date)) return 'Start date is required.';
  return null;
}

function _saAddSetBusy(busy, label) {
  document.getElementById('sa-add-preview').disabled = busy;
  document.getElementById('sa-add-confirm').disabled = busy || !_saAddPreviewKey || _saAddPreviewKey !== JSON.stringify(_saAddPayload());
  document.getElementById('sa-add-busy').hidden = !busy;
  document.getElementById('sa-add-busy-text').textContent = label || '';
}

function _saAddResult(html, kind) {
  var el = document.getElementById('sa-add-result');
  el.innerHTML = html;
  el.className = 'sa-result' + (kind ? ' sa-result-' + kind : '');
  el.hidden = !html;
}

function openAddStationModal() {
  var m = document.getElementById('station-add-modal');
  _saAddPreviewKey = null;
  _saAddResult('', null);
  if (!document.getElementById('sa-start').value) {
    document.getElementById('sa-start').value = new Date().toISOString().slice(0, 10);
  }
  m.classList.add('open');
  _saAddSetBusy(false);
  document.getElementById('sa-station').focus();
}

function _saAddSubmit(dryRun) {
  var p = _saAddPayload();
  var bad = _saAddValidate(p);
  if (bad) { _saAddResult('<div class="sa-err">' + esc(bad) + '</div>', 'bad'); return; }
  p.dry_run = dryRun;
  _saAddSetBusy(true, dryRun ? 'Validating and checking the FDSN server (up to a minute)…' : 'Writing stations.json and starting the grid build…');
  postJSON('/api/stations', p).then(function(d) {
    if (dryRun) {
      _saAddPreviewKey = JSON.stringify(_saAddPayload());
      _saAddResult('<div class="sa-head">Preview — nothing written</div>' + _saEntryTable(d.station) + _saWarnings(d.warnings) +
        '<div class="sa-note">If this is right, press <b>Add station</b>. The travel-time grids rebuild in the background and relocation picks the station up when they finish.</div>', 'ok');
    } else {
      _saAddPreviewKey = null;
      var chans = d.fdsn_channels && d.fdsn_channels.length ? ' FDSN channels: ' + d.fdsn_channels.join(', ') + '.' : '';
      showNotice('<b>Station added</b> ' + esc(p.network + '.' + p.station) + '. Grid build ' + esc(d.grids || 'started') + '.' + esc(chans), 'ok');
      document.getElementById('station-add-modal').classList.remove('open');
      loadStationsTab(true);
      loadStationJobs(true);
    }
  }).catch(function(err) {
    _saAddPreviewKey = null;
    _saAddResult('<div class="sa-err">' + esc(_saExplain(err)) + '</div>', err.status === 423 ? 'warn' : 'bad');
  }).then(function() { _saAddSetBusy(false); });
}

// ── Retire station ──────────────────────────────────────────────
var _saRetireKey = null;

function openRetireModal(station, network) {
  var m = document.getElementById('station-retire-modal');
  document.getElementById('sa-ret-name').textContent = (network ? network + '.' : '') + station;
  m.setAttribute('data-station', station);
  m.setAttribute('data-network', network || '');
  var y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  document.getElementById('sa-ret-end').value = y;
  _saRetireKey = null;
  var r = document.getElementById('sa-ret-result'); r.innerHTML = ''; r.hidden = true; r.className = 'sa-result';
  m.classList.add('open');
  _saRetireSetBusy(false);
}

function _saRetirePayload() {
  var m = document.getElementById('station-retire-modal');
  var p = { end_date: document.getElementById('sa-ret-end').value };
  if (m.getAttribute('data-network')) p.network = m.getAttribute('data-network');
  return p;
}

function _saRetireSetBusy(busy) {
  document.getElementById('sa-ret-preview').disabled = busy;
  document.getElementById('sa-ret-confirm').disabled = busy || !_saRetireKey || _saRetireKey !== JSON.stringify(_saRetirePayload());
  document.getElementById('sa-ret-busy').hidden = !busy;
}

function _saRetireSubmit(dryRun) {
  var m = document.getElementById('station-retire-modal');
  var sta = m.getAttribute('data-station');
  var p = _saRetirePayload();
  var r = document.getElementById('sa-ret-result');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.end_date)) { r.innerHTML = '<div class="sa-err">Pick the last day with data.</div>'; r.hidden = false; r.className = 'sa-result sa-result-bad'; return; }
  p.dry_run = dryRun;
  _saRetireSetBusy(true);
  postJSON('/api/stations/' + encodeURIComponent(sta) + '/retire', p).then(function(d) {
    if (dryRun) {
      _saRetireKey = JSON.stringify(_saRetirePayload());
      r.innerHTML = '<div class="sa-head">Preview — nothing written</div>' + _saEntryTable(d.station) +
        '<div class="sa-note">The station’s history stays usable; it just stops being ingested after ' + esc(p.end_date) + '.</div>';
      r.className = 'sa-result sa-result-ok'; r.hidden = false;
    } else {
      _saRetireKey = null;
      showNotice('<b>Retired</b> ' + esc(sta) + ' as of ' + esc(p.end_date) + '.', 'ok');
      m.classList.remove('open');
      loadStationsTab(true);
    }
  }).catch(function(err) {
    _saRetireKey = null;
    r.innerHTML = '<div class="sa-err">' + esc(_saExplain(err)) + '</div>';
    r.className = 'sa-result ' + (err.status === 423 ? 'sa-result-warn' : 'sa-result-bad'); r.hidden = false;
  }).then(function() { _saRetireSetBusy(false); });
}

// ── Grid jobs strip ─────────────────────────────────────────────
var _saJobsTimer = null;
var _saJobsSupported = true;

function loadStationJobs(startPolling) {
  if (!_saJobsSupported) return;
  fetchJSON('/api/stations/jobs').then(function(d) {
    var jobs = (d && d.jobs) || [];
    renderStationJobs(jobs);
    var running = jobs.some(function(j) { return j.state === 'running'; });
    clearTimeout(_saJobsTimer);
    if (running || startPolling) _saJobsTimer = setTimeout(function() { loadStationJobs(false); }, running ? 5000 : 15000);
  }).catch(function(err) {
    if (err && /404/.test(err.message || '')) { _saJobsSupported = false; }   // older backend
    renderStationJobs([]);
  });
}

function renderStationJobs(jobs) {
  var el = document.getElementById('st-jobs');
  if (!el) return;
  if (!jobs.length) { el.hidden = true; el.innerHTML = ''; return; }
  var last = jobs[jobs.length - 1];
  var running = jobs.filter(function(j) { return j.state === 'running'; });
  var show = running.length ? running : [last];
  // Only surface a finished job for a day, so the strip isn't permanent.
  if (!running.length && last.finished_at && Date.now() - new Date(last.finished_at).getTime() > 86400000) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = show.map(function(j) {
    var stas = (j.stations || []).join(', ');
    var when = j.state === 'running' ? 'started ' + fmtAgo(j.started_at) : (j.state + ' ' + fmtAgo(j.finished_at || j.started_at));
    var tail = j.log_tail ? '<details class="sa-log"><summary>log</summary><pre>' + esc(Array.isArray(j.log_tail) ? j.log_tail.join('\n') : j.log_tail) + '</pre></details>' : '';
    return '<div class="st-job st-job-' + esc(j.state) + '">' +
      '<span class="pill pill-' + (j.state === 'running' ? 'neutral' : j.state === 'done' ? 'ok' : 'bad') + '">' + esc(j.state) + '</span>' +
      '<span>Travel-time grids' + (stas ? ' for <b class="mono">' + esc(stas) + '</b>' : '') + ' · ' + esc(when) + '</span>' +
      (j.state === 'running' ? '<span class="spinner"></span>' : '') + tail + '</div>';
  }).join('');
}

// ── Wiring ──────────────────────────────────────────────────────
(function wireStationAdmin() {
  var addBtn = document.getElementById('st-add');
  if (!addBtn) return;
  addBtn.addEventListener('click', openAddStationModal);
  document.getElementById('sa-add-cancel').addEventListener('click', function() { document.getElementById('station-add-modal').classList.remove('open'); });
  document.getElementById('sa-add-preview').addEventListener('click', function() { _saAddSubmit(true); });
  document.getElementById('sa-add-confirm').addEventListener('click', function() { _saAddSubmit(false); });
  // Any edit after a preview disarms the confirm button until re-previewed.
  document.getElementById('station-add-modal').addEventListener('input', function() { _saAddSetBusy(false); });
  document.getElementById('sa-network').addEventListener('input', function() {
    document.getElementById('sa-fdsn-row').hidden = document.getElementById('sa-network').value.trim().toUpperCase() === 'AM';
  });
  document.getElementById('sa-ret-cancel').addEventListener('click', function() { document.getElementById('station-retire-modal').classList.remove('open'); });
  document.getElementById('sa-ret-preview').addEventListener('click', function() { _saRetireSubmit(true); });
  document.getElementById('sa-ret-confirm').addEventListener('click', function() { _saRetireSubmit(false); });
  document.getElementById('station-retire-modal').addEventListener('input', function() { _saRetireSetBusy(false); });
  ['station-add-modal', 'station-retire-modal'].forEach(function(id) {
    var m = document.getElementById(id);
    m.addEventListener('click', function(e) { if (e.target === m) m.classList.remove('open'); });
  });
  document.addEventListener('keydown', function(e) {
    if (e.key !== 'Escape') return;
    ['station-add-modal', 'station-retire-modal'].forEach(function(id) { document.getElementById(id).classList.remove('open'); });
  });
})();
