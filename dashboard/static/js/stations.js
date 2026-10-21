/* El Paso Seismic Monitor — stations.js
 * Stations tab: the network as a managed asset list. A sortable grid of
 * every station (active first, retired behind a filter) with health,
 * data latency, 14-day coverage and recent pick counts, plus a detail
 * drawer for the selected station with actions (map, helicorder).
 *
 * Data: /api/stations (metadata), /api/station_health (3-day status),
 * /api/station_picks (picks per station per day), and
 * /api/station/{sta}/detail (latency + 14-day coverage) fetched for the
 * active stations with a small concurrency cap and cached for a minute.
 * Add / retire actions will mount in #st-actions once the backend exposes
 * routes for scripts/add_station.py.
 *
 * Classic script sharing one global scope with its siblings; no build step.
 * Load order is fixed in index.html (definitions first, boot.js last).
 */

var stState = {
  stations: [],          // /api/stations
  health: {},            // station -> {status, files_recent, end_date}
  picks: null,           // {stations, days, matrix}
  detail: {},            // station -> detail payload
  detailAt: 0,           // ms timestamp of the last detail sweep
  loading: false,
  filter: 'active',      // active | retired | all
  search: '',
  sortBy: 'status',
  sortDir: 1,
  selected: null,
  noise: {},             // station -> /api/noise/summary row (vertical channel)
  noiseAt: 0,            // ms timestamp of the last summary fetch
  noiseAvailable: true,  // false once the API says the feature is not there
  noiseRange: prefGet('st.noiseRange', '7d'),
  noiseCache: {},        // 'sta|cha|range' -> {at, ppsd, daily}
};
var ST_DETAIL_TTL = 60000;
var ST_NOISE_TTL = 300000;
var ST_NOISE_RANGES = { '1d': 1, '7d': 7, '30d': 30 };
var ST_RANK = { error: 0, unknown: 1, warning: 2, ok: 3, retired: 4 };
var ST_LABEL = { ok: 'Online', warning: 'Intermittent', error: 'Offline', unknown: 'Unknown', retired: 'Retired' };
var ST_PILL = { ok: 'h-ok', warning: 'h-warn', error: 'h-bad', unknown: 'h-bad', retired: 'retired' };

function _stStatus(s) {
  if (s.end_date) return 'retired';
  var h = stState.health[s.station];
  return h ? h.status : 'unknown';
}

// Sum of picks over the last n days for a station (0 when unknown).
function _stPicks(station, nDays) {
  var p = stState.picks;
  if (!p) return null;
  var i = p.stations.indexOf(station);
  if (i < 0) return 0;
  var row = p.matrix[i], sum = 0;
  for (var k = Math.max(0, row.length - nDays); k < row.length; k++) sum += row[k] || 0;
  return sum;
}

function _stLatency(station) {
  var d = stState.detail[station];
  return d ? d.latency_hours : null;
}

// Fetch station detail for a list of stations, at most `limit` in flight.
function _stFetchDetails(stations, limit) {
  var queue = stations.slice(), active = 0, done = 0;
  return new Promise(function(resolve) {
    if (!queue.length) { resolve(); return; }
    function next() {
      while (active < limit && queue.length) {
        var sta = queue.shift();
        active++;
        (function(name) {
          fetchJSON('/api/station/' + encodeURIComponent(name) + '/detail')
            .then(function(d) { stState.detail[name] = d; })
            .catch(function() {})
            .then(function() {
              active--; done++;
              if (done % 3 === 0) renderStationsTable();   // progressive fill
              if (!queue.length && active === 0) resolve(); else next();
            });
        })(sta);
      }
    }
    next();
  });
}

// Network noise summary (one row per station, vertical channel), cached
// for five minutes. A 404 means the backend has no noise step yet: the
// column and drawer section then say so instead of erroring.
function _stFetchNoiseSummary(force) {
  if (!stState.noiseAvailable && !force) return Promise.resolve(null);
  if (!force && Date.now() - stState.noiseAt < ST_NOISE_TTL) return Promise.resolve(null);
  return fetchJSON('/api/noise/summary?days=7').then(function(d) {
    stState.noise = {};
    ((d && d.stations) || []).forEach(function(r) {
      var cur = stState.noise[r.sta];
      if (cur && r.sensor_type === 'accelerometer' && cur.sensor_type !== 'accelerometer') return;
      stState.noise[r.sta] = r;
    });
    stState.noiseAt = Date.now();
    stState.noiseAvailable = true;
    return d;
  }).catch(function(err) {
    if (/404/.test(err && err.message || '')) stState.noiseAvailable = false;
    return null;
  });
}

function loadStationsTab(force) {
  if (typeof loadStationJobs === 'function') loadStationJobs(false);
  if (stState.loading) return;
  stState.loading = true;
  var sweepDue = force || (Date.now() - stState.detailAt > ST_DETAIL_TTL);
  Promise.all([
    fetchJSON('/api/stations'),
    fetchJSON('/api/station_health'),
    sweepDue ? fetchJSON('/api/station_picks').catch(function() { return null; }) : Promise.resolve(stState.picks),
    _stFetchNoiseSummary(force),
  ]).then(function(r) {
    stState.stations = r[0] || [];
    stState.health = {};
    (r[1] || []).forEach(function(h) { stState.health[h.station] = h; });
    if (r[2]) stState.picks = r[2];
    renderStationsTable();
    if (stState.selected) renderStationDrawer(stState.selected);
    if (sweepDue) {
      stState.detailAt = Date.now();
      var active = stState.stations.filter(function(s) { return !s.end_date; }).map(function(s) { return s.station; });
      return _stFetchDetails(active, 4);
    }
  }).catch(function(err) {
    document.getElementById('st-tbody').innerHTML = '<tr><td colspan="11" class="ov-empty" style="color:var(--red)">Failed to load stations: ' + esc(err.message || err) + '</td></tr>';
  }).then(function() {
    stState.loading = false;
    renderStationsTable();
    if (stState.selected) renderStationDrawer(stState.selected);
  });
}

var ST_COLUMNS = [
  { key: 'station',  label: 'Station',    cls: 'mono' },
  { key: 'model',    label: 'Model',      cls: 'dim' },
  { key: 'channels', label: 'Chan',       cls: 'dim mono' },
  { key: 'status',   label: 'Status' },
  { key: 'cov3',     label: 'Last 3 d',   num: true },
  { key: 'latency',  label: 'Latency',    num: true },
  { key: 'cov14',    label: 'Cover 14 d', num: true },
  { key: 'picks7',   label: 'Picks 7 d',  num: true },
  { key: 'noise',    label: 'Noise 0.2\u20131 s', num: true },
  { key: 'start',    label: 'Since',      cls: 'mono dim' },
  { key: 'end',      label: 'Retired',    cls: 'mono dim' },
];

function _stRows() {
  var q = stState.search.toLowerCase();
  return stState.stations.filter(function(s) {
    var retired = !!s.end_date;
    if (stState.filter === 'active' && retired) return false;
    if (stState.filter === 'retired' && !retired) return false;
    if (q && (s.network + '.' + s.station + ' ' + (s.model || '') + ' ' + (s.deployment || '')).toLowerCase().indexOf(q) < 0) return false;
    return true;
  }).map(function(s) {
    var h = stState.health[s.station] || {};
    var d = stState.detail[s.station];
    return {
      s: s,
      status: _stStatus(s),
      cov3: h.files_recent || 0,
      latency: d ? d.latency_hours : null,
      cov14: d ? d.days_covered : null,
      picks7: _stPicks(s.station, 7),
      noise: stState.noise[s.station] ? stState.noise[s.station].med_db_mid : null,
    };
  }).sort(function(a, b) {
    var k = stState.sortBy, dir = stState.sortDir, va, vb;
    if (k === 'status') { va = ST_RANK[a.status]; vb = ST_RANK[b.status]; }
    else if (k === 'station') { va = a.s.network + a.s.station; vb = b.s.network + b.s.station; }
    else if (k === 'model' || k === 'channels') { va = a.s[k] || ''; vb = b.s[k] || ''; }
    else if (k === 'start') { va = a.s.start_date || ''; vb = b.s.start_date || ''; }
    else if (k === 'end') { va = a.s.end_date || ''; vb = b.s.end_date || ''; }
    else { va = a[k]; vb = b[k]; }
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    if (va < vb) return -dir;
    if (va > vb) return dir;
    return (a.s.station < b.s.station) ? -1 : 1;
  });
}

// Table cell: mid-band median with its bar, a trend arrow, and the status
// word when the channel is not simply OK.
function _stNoiseCell(s) {
  if (s.end_date) return '<span class="ov-dim">\u2014</span>';
  var n = stState.noise[s.station];
  if (!n) return stState.noiseAvailable ? '<span class="ov-dim" title="No noise data yet">\u2014</span>' : '<span class="ov-dim">\u2014</span>';
  var html = noiseBandCell(n.med_db_mid, 'mid', true);
  if (n.trend_db != null) html += ' ' + noiseTrendCell(n.trend_db);
  if (n.status && n.status !== 'ok') html += ' <span class="pill pill-' + NOISE_STATUS_PILL[n.status] + '" title="' + esc(n.status_reason || '') + '">' + NOISE_STATUS_LABEL[n.status] + '</span>';
  return html;
}

var _stHeaderBuilt = false;
function renderStationsTable() {
  var thead = document.getElementById('st-thead');
  var tbody = document.getElementById('st-tbody');
  if (!thead || !tbody) return;
  if (!_stHeaderBuilt) {
    thead.innerHTML = '<tr>' + ST_COLUMNS.map(function(c) {
      return '<th class="sortable' + (c.num ? ' num' : '') + '" data-sort="' + c.key + '" title="Sort by ' + esc(c.label) + '">' + esc(c.label) + '<span class="sort-arrow">▼</span></th>';
    }).join('') + '</tr>';
    thead.addEventListener('click', function(ev) {
      var th = ev.target.closest('th[data-sort]');
      if (!th) return;
      var k = th.getAttribute('data-sort');
      if (stState.sortBy === k) stState.sortDir = -stState.sortDir; else { stState.sortBy = k; stState.sortDir = 1; }
      renderStationsTable();
    });
    _stHeaderBuilt = true;
  }
  thead.querySelectorAll('th[data-sort]').forEach(function(th) {
    var on = th.getAttribute('data-sort') === stState.sortBy;
    th.classList.toggle('sorted', on);
    th.querySelector('.sort-arrow').textContent = (on && stState.sortDir < 0) ? '▲' : '▼';
  });

  var rows = _stRows();
  thead.parentNode.classList.toggle('hide-retired-col', stState.filter === 'active');
  var nActive = stState.stations.filter(function(s) { return !s.end_date; }).length;
  var nRetired = stState.stations.length - nActive;
  document.getElementById('st-summary').textContent =
    rows.length + ' shown · ' + nActive + ' active · ' + nRetired + ' retired';

  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="' + ST_COLUMNS.length + '" class="ov-empty">' + (stState.stations.length ? 'No stations match.' : 'Loading…') + '</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map(function(r) {
    var s = r.s;
    var sq = '';
    for (var i = 0; i < 3; i++) sq += '<i class="' + (i < r.cov3 ? 'on' : '') + '"></i>';
    var lat = r.latency == null ? (s.end_date ? '—' : '<span class="st-pending">…</span>')
      : '<span class="' + _latencyClass(r.latency).cls + '">' + r.latency.toFixed(0) + ' h</span>';
    var cov = r.cov14 == null ? (s.end_date ? '—' : '<span class="st-pending">…</span>') : r.cov14 + '<span class="ov-dim">/' + (stState.detail[s.station].days_window || 14) + '</span>';
    return '<tr tabindex="0" data-sta="' + esc(s.station) + '" class="' + (s.end_date ? 'is-retired' : '') + (stState.selected === s.station ? ' is-selected' : '') + '">' +
      '<td class="mono"><span class="ov-dim">' + esc(s.network) + '.</span>' + esc(s.station) + '</td>' +
      '<td class="dim">' + esc(s.model || '—') + '</td>' +
      '<td class="dim mono">' + esc(s.channels || '—') + '</td>' +
      '<td><span class="pill pill-' + ST_PILL[r.status] + '">' + ST_LABEL[r.status] + '</span></td>' +
      '<td class="num">' + (s.end_date ? '—' : '<span class="cov3" title="' + r.cov3 + ' of the last 3 days have data">' + sq + '</span>') + '</td>' +
      '<td class="num">' + lat + '</td>' +
      '<td class="num">' + cov + '</td>' +
      '<td class="num">' + (r.picks7 == null ? '—' : r.picks7.toLocaleString()) + '</td>' +
      '<td class="num">' + _stNoiseCell(s) + '</td>' +
      '<td class="mono dim">' + esc(s.start_date || '—') + '</td>' +
      '<td class="mono dim">' + esc(s.end_date || '—') + '</td>' +
      '</tr>';
  }).join('');
}

// ── Detail drawer ───────────────────────────────────────────────
function selectStation(station) {
  stState.selected = station;
  renderStationsTable();
  renderStationDrawer(station);
  if (!stState.detail[station]) {
    fetchJSON('/api/station/' + encodeURIComponent(station) + '/detail')
      .then(function(d) { stState.detail[station] = d; if (stState.selected === station) { renderStationDrawer(station); renderStationsTable(); } })
      .catch(function() {});
  }
}

function _stDaysBars(days) {
  var max = Math.max.apply(null, days.map(function(x) { return x.files; }).concat([1]));
  return '<div class="sd-days st-days">' + days.map(function(x) {
    var hpx = x.files > 0 ? Math.max(4, Math.round(28 * x.files / max)) : 2;
    return '<span class="sd-bar' + (x.files === 0 ? ' sd-bar-empty' : '') + '" style="height:' + hpx + 'px" title="' + esc(x.date) + ': ' + x.files + ' file(s)"></span>';
  }).join('') + '</div>';
}

function _stPicksSpark(station) {
  var p = stState.picks;
  if (!p) return '';
  var i = p.stations.indexOf(station);
  if (i < 0) return '<div class="ov-empty">No picks recorded.</div>';
  var N = 30, row = p.matrix[i];
  var tail = row.slice(Math.max(0, row.length - N));
  var days = p.days.slice(Math.max(0, p.days.length - N));
  var max = Math.max.apply(null, tail.concat([1]));
  var total = tail.reduce(function(a, b) { return a + (b || 0); }, 0);
  return '<div class="sd-days st-days st-picks">' + tail.map(function(v, k) {
    var hpx = v > 0 ? Math.max(3, Math.round(28 * v / max)) : 2;
    return '<span class="sd-bar' + (v ? '' : ' sd-bar-empty') + '" style="height:' + hpx + 'px" title="' + esc(days[k]) + ': ' + v + ' picks"></span>';
  }).join('') + '</div>' +
  '<div class="sd-days-label">picks per day · last ' + tail.length + ' processed days · ' + total.toLocaleString() + ' total</div>';
}

function renderStationDrawer(station) {
  var el = document.getElementById('st-drawer');
  if (!el) return;
  var s = null;
  for (var i = 0; i < stState.stations.length; i++) if (stState.stations[i].station === station) { s = stState.stations[i]; break; }
  if (!s) { el.innerHTML = '<div class="ov-empty">Select a station.</div>'; return; }
  var status = _stStatus(s);
  var d = stState.detail[station];
  var lat = d ? _latencyClass(d.latency_hours) : null;
  function row(k, v) { return '<div class="detail-row"><span class="detail-label">' + k + '</span><span class="detail-value">' + v + '</span></div>'; }
  var html = '';
  html += '<div class="st-drawer-head">' +
    '<div><div class="st-drawer-title mono">' + esc(s.network) + '.' + esc(s.station) + '</div>' +
    '<div class="st-drawer-sub">' + esc(s.model || '') + (s.deployment ? ' · ' + esc(s.deployment) : '') + '</div></div>' +
    '<span class="pill pill-' + ST_PILL[status] + '">' + ST_LABEL[status] + '</span>' +
    '</div>';
  html += '<div class="st-actions" id="st-actions">' +
    '<button class="btn-sm" data-act="map">Show on map</button>' +
    '<button class="btn-sm" data-act="heli">Helicorder</button>' +
    (s.end_date ? '' : '<button class="btn-sm st-retire" data-act="retire" title="Set an end date (dry run first)">Retire…</button>') +
    '</div>';
  html += row('Coordinates', '<span class="mono">' + s.latitude.toFixed(5) + ', ' + s.longitude.toFixed(5) + '</span>');
  html += row('Elevation', s.elevation_m != null ? s.elevation_m + ' m' : '—');
  html += row('Channels', '<span class="mono">' + esc((s.channel_codes || []).join(' ') || s.channels || '—') + '</span>');
  html += row('Deployed', '<span class="mono">' + esc(s.start_date || '—') + '</span>' + (s.end_date ? ' <span class="ov-dim">→</span> <span class="mono">' + esc(s.end_date) + '</span>' : ''));
  if (!s.end_date) {
    html += row('Data latency', d ? '<b class="' + lat.cls + '">' + (d.latency_hours != null ? d.latency_hours + ' h (' + lat.label + ')' : lat.label) + '</b>' : '<span class="st-pending">…</span>');
    html += row('Newest data', d && d.last_data_utc ? '<span class="mono">' + esc(d.last_data_utc.slice(0, 19).replace('T', ' ')) + ' UTC</span>' : '—');
  }
  if (d) {
    html += '<div class="st-section"><div class="st-section-title">Raw files per day · ' + d.days_covered + '/' + d.days_window + ' days</div>' + _stDaysBars(d.days) + '</div>';
  }
  html += '<div class="st-section"><div class="st-section-title">Detections</div>' + _stPicksSpark(station) + '</div>';
  html += _stNoiseSection(s);
  el.innerHTML = html;
  _stNoiseLoad(s);
}

// ── Noise (PPSD) section ────────────────────────────────────────
function _stNoiseSection(s) {
  if (s.end_date || !stState.noiseAvailable) return '';
  var n = stState.noise[s.station];
  var html = '<div class="st-section st-noise" id="st-noise">' +
    '<div class="st-section-head"><div class="st-section-title">Noise \u00b7 PPSD</div>' +
    '<div class="seg st-seg" id="st-noise-range" role="group" aria-label="Noise range">' +
    Object.keys(ST_NOISE_RANGES).map(function(k) { return '<button class="seg-btn' + (k === stState.noiseRange ? ' active' : '') + '" data-range="' + k + '">' + k.replace('d', ' d') + '</button>'; }).join('') +
    '</div></div>';
  if (!n) return html + '<div class="ov-empty">No noise data for this station yet.</div></div>';
  var st = n.status || 'ok';
  html += '<div class="st-noise-status"><span class="pill pill-' + NOISE_STATUS_PILL[st] + '">' + NOISE_STATUS_LABEL[st] + '</span>' +
    (n.status_reason ? ' <span class="ov-dim">' + esc(n.status_reason) + '</span>' : '') +
    '<span class="st-noise-meta mono">' + esc(n.cha || '') + ' \u00b7 ' + (n.days_with_data || 0) + ' d \u00b7 to ' + esc(n.last_day || '\u2014') + '</span></div>';
  html += '<div class="st-noise-bands">' +
    _stBand('Short', 'short', n.med_db_short, true) + _stBand('Mid', 'mid', n.med_db_mid, true) + _stBand('Microseism', 'micro', n.med_db_micro, n.sensor_long_period_valid !== false) +
    '<div class="st-noise-band"><span class="st-noise-band-k">Above NHNM</span><span class="mono">' + (n.pct_above_nhnm != null ? Math.round(n.pct_above_nhnm * 100) + ' %' : '\u2014') + '</span></div>' +
    '</div>';
  html += '<canvas class="st-noise-ppsd" id="st-noise-ppsd" aria-label="Probabilistic power spectral density"></canvas>' +
    '<div class="st-noise-legend"><span><i class="lg-dash"></i>NLNM / NHNM</span><span><i class="lg-line"></i>median</span><span><i class="lg-thin"></i>10\u201390 %</span><span class="st-noise-note" id="st-noise-note"></span></div>' +
    '<div class="st-section-title st-noise-sub">Median by day \u00b7 last 30 days</div>' +
    '<canvas class="st-noise-daily" id="st-noise-daily" aria-label="Median noise per day"></canvas>' +
    '</div>';
  return html;
}
function _stBand(label, band, db, valid) {
  return '<div class="st-noise-band' + (valid ? '' : ' is-invalid') + '" title="' + esc(NOISE_BANDS[band].label) + (valid ? '' : ' \u00b7 below this sensor\u2019s corner: self-noise, not ground motion') + '">' +
    '<span class="st-noise-band-k">' + label + ' <span class="ov-dim">' + esc(NOISE_BANDS[band].label) + '</span></span>' + noiseBandCell(db, band, valid) + '</div>';
}

// Fetch the PPSD for the selected range and the 30-day medians, then draw.
// Results are cached per station / range; a stale selection is ignored.
function _stNoiseLoad(s) {
  var n = stState.noise[s.station];
  var ppsdEl = document.getElementById('st-noise-ppsd'), dailyEl = document.getElementById('st-noise-daily');
  if (!n || !ppsdEl || !dailyEl) return;
  var days = ST_NOISE_RANGES[stState.noiseRange] || 7;
  var end = n.last_day, start = _stDayOffset(end, -(days - 1));
  var key = s.station + '|' + n.cha + '|' + stState.noiseRange;
  var hit = stState.noiseCache[key];
  var base = '/api/noise/' + encodeURIComponent(n.net + '.' + n.sta) + '/' + encodeURIComponent(n.cha) + (n.loc ? '?loc=' + encodeURIComponent(n.loc) + '&' : '?');
  var p = (hit && Date.now() - hit.at < ST_NOISE_TTL) ? Promise.resolve(hit) : Promise.all([
    fetchJSON(base + 'start=' + start + '&end=' + end),
    fetchJSON(base.replace('?', '/daily?') + 'days=30'),
  ]).then(function(r) { var v = { at: Date.now(), ppsd: r[0], daily: r[1] }; stState.noiseCache[key] = v; return v; });
  ppsdEl.classList.add('loading');
  p.then(function(v) {
    if (stState.selected !== s.station || !document.body.contains(ppsdEl)) return;
    ppsdEl.classList.remove('loading');
    noiseRenderPpsd(ppsdEl, v.ppsd);
    noiseRenderDaily(dailyEl, v.daily);
    var note = document.getElementById('st-noise-note');
    if (note) note.textContent = (v.ppsd.nseg || 0).toLocaleString() + ' segments \u00b7 ' + ((v.ppsd.days_used || []).length || days) + ' d';
  }).catch(function(err) {
    if (stState.selected !== s.station) return;
    ppsdEl.classList.remove('loading');
    var note = document.getElementById('st-noise-note');
    if (note) { note.textContent = 'Noise data unavailable: ' + (err.message || err); note.style.color = 'var(--red)'; }
  });
}
function _stDayOffset(day, n) {
  var d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Jump to a station's helicorder; `date` (YYYY-MM-DD, UTC) optional. The
// first visit initialises the tab asynchronously, so both are also left in
// _heliPreselect* for initHelicorderTab to honour.
function openHelicorderFor(station, date) {
  _heliPreselect = station;
  _heliPreselectDate = date || null;
  switchTab('helicorder');
  if (date) document.getElementById('heli-date').value = date;
  if (document.getElementById('heli-station').options.length) {
    document.getElementById('heli-station').value = station;
    loadHelicorder();
  }
}
var _heliPreselect = null;
var _heliPreselectDate = null;

// ── Wiring ──────────────────────────────────────────────────────
(function wireStationsTab() {
  var root = document.getElementById('tab-stations');
  if (!root) return;
  var tbody = document.getElementById('st-tbody');
  tbody.addEventListener('click', function(ev) {
    var tr = ev.target.closest('tr[data-sta]');
    if (tr) selectStation(tr.getAttribute('data-sta'));
  });
  tbody.addEventListener('keydown', function(ev) {
    var tr = ev.target.closest('tr[data-sta]'); if (!tr) return;
    var k = ev.key, next = null;
    if (k === 'ArrowDown') next = tr.nextElementSibling;
    else if (k === 'ArrowUp') next = tr.previousElementSibling;
    else if (k === 'Enter' || k === ' ') { selectStation(tr.getAttribute('data-sta')); ev.preventDefault(); return; }
    else if (k === 'h' || k === 'H') { ev.preventDefault(); ev.stopPropagation(); openHelicorderFor(tr.getAttribute('data-sta')); return; }
    if (next && next.hasAttribute('data-sta')) { next.focus(); next.scrollIntoView({ block: 'nearest' }); ev.preventDefault(); }
  });
  document.getElementById('st-drawer').addEventListener('click', function(ev) {
    var rb = ev.target.closest('#st-noise-range .seg-btn');
    if (rb && stState.selected) {
      stState.noiseRange = rb.getAttribute('data-range');
      prefSet('st.noiseRange', stState.noiseRange);
      renderStationDrawer(stState.selected);
      return;
    }
    var b = ev.target.closest('button[data-act]');
    if (!b || !stState.selected) return;
    var sta = stState.selected;
    if (b.getAttribute('data-act') === 'map') {
      switchTab('monitor');
      var entry = null;
      Object.keys(stationMarkers).forEach(function(k) { if (k.split('.')[1] === sta) entry = stationMarkers[k]; });
      if (entry) {
        if (entry.data.end_date && !retiredVisible) document.getElementById('toggle-retired').click();
        map.flyTo([entry.data.latitude, entry.data.longitude], 12);
      }
      openStationDetail(sta);
    } else if (b.getAttribute('data-act') === 'heli') {
      openHelicorderFor(sta);
    } else if (b.getAttribute('data-act') === 'retire') {
      var meta = null;
      for (var i = 0; i < stState.stations.length; i++) if (stState.stations[i].station === sta) meta = stState.stations[i];
      openRetireModal(sta, meta ? meta.network : '');
    }
  });
  var search = document.getElementById('st-search'), t = null;
  search.addEventListener('input', function() {
    clearTimeout(t);
    t = setTimeout(function() { stState.search = search.value.trim(); renderStationsTable(); }, 150);
  });
  document.getElementById('st-filter').addEventListener('click', function(ev) {
    var b = ev.target.closest('.seg-btn'); if (!b) return;
    stState.filter = b.getAttribute('data-filter');
    document.querySelectorAll('#st-filter .seg-btn').forEach(function(x) { x.classList.toggle('active', x === b); });
    renderStationsTable();
  });
  document.getElementById('st-refresh').addEventListener('click', function() { loadStationsTab(true); });
})();
