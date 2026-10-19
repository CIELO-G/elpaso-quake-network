/* El Paso Seismic Monitor — tabs.js
 * Map zoom control, completeness resize observer, tab navigation, stat-card links, error modal, QuakeML export.
 *
 * Classic script sharing one global scope with its siblings; no build step.
 * Load order is fixed in index.html (definitions first, boot.js last):
 *   theme-chrome.js → map.js → util.js → monitor.js → pipeline-panels.js → filters-polling.js → tabs.js → helicorder.js → catalog.js → waveforms.js → review.js → waveviewer.js → pipeline-control.js → boot.js
 */

// ── Custom zoom control (top-right, replaces Leaflet's default) ─────
(function wireMapZoomControl() {
  var btnIn = document.getElementById('mz-in');
  var btnOut = document.getElementById('mz-out');
  var btnFit = document.getElementById('mz-fit');
  if (!btnIn || !btnOut || !btnFit) return;
  btnIn.addEventListener('click', function() { map.zoomIn(); });
  btnOut.addEventListener('click', function() { map.zoomOut(); });
  // Fit = the network as it is (active stations + events on the map);
  // double-click = the fixed home view.
  var clickTimer = null;
  btnFit.addEventListener('click', function() {
    clearTimeout(clickTimer);
    clickTimer = setTimeout(fitNetwork, 220);
  });
  btnFit.addEventListener('dblclick', function() {
    clearTimeout(clickTimer);
    map.flyTo(MAP_INIT_VIEW, MAP_INIT_ZOOM, { duration: 0.6 });
  });
})();

function fitNetwork() {
  var b = L.latLngBounds([]);
  [stationLayer, eventLayer].forEach(function(layer) {
    layer.eachLayer(function(m) { if (m.getLatLng) b.extend(m.getLatLng()); });
  });
  if (b.isValid()) map.flyToBounds(b, { padding: [48, 48], maxZoom: 12, duration: 0.6 });
  else map.flyTo(MAP_INIT_VIEW, MAP_INIT_ZOOM, { duration: 0.6 });
}

// A Layers button that opens a popover panel. Used by the Monitor map and
// by the review map; the badge counts the overlay rows that are on.
function wireLayersPopover(btnId, panelId, badgeId) {
  var btn = document.getElementById(btnId), panel = document.getElementById(panelId);
  var badge = document.getElementById(badgeId);
  if (!btn || !panel) return;
  function setOpen(open) {
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.classList.toggle('active', open);
  }
  btn.addEventListener('click', function(e) { e.stopPropagation(); setOpen(panel.hidden); });
  panel.addEventListener('click', function(e) { e.stopPropagation(); });
  document.addEventListener('click', function() { if (!panel.hidden) setOpen(false); });
  // Esc closes the panel and nothing else (review mode's own Esc runs later).
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && !panel.hidden) { setOpen(false); e.stopImmediatePropagation(); }
  });
  // Badge = number of overlays currently on; tracks .active changes, including
  // the lazy-loading layers that flip after their fetch.
  function updateCount() {
    var n = panel.querySelectorAll('.lp-row.active').length;
    if (!badge) return;
    badge.textContent = n ? String(n) : '';
    badge.hidden = !n;
  }
  if (typeof MutationObserver !== 'undefined') {
    new MutationObserver(updateCount).observe(panel, { subtree: true, attributes: true, attributeFilter: ['class'] });
  }
  updateCount();
}
wireLayersPopover('layers-btn', 'layers-panel', 'layers-count');
wireLayersPopover('rv-layers-btn', 'rv-layers-panel', 'rv-layers-count');

(function wireLegendToggle() {
  var lg = document.getElementById('map-legend'), t = document.getElementById('ml-toggle');
  if (!lg || !t) return;
  function set(c) {
    lg.classList.toggle('collapsed', c);
    t.title = c ? 'Expand legend' : 'Collapse legend';
    t.querySelector('span').textContent = c ? '\u25b8' : '\u25be';
  }
  set(prefGet('map.legendCollapsed', false));
  t.addEventListener('click', function() {
    var c = !lg.classList.contains('collapsed');
    set(c);
    prefSet('map.legendCollapsed', c);
  });
})();

// Re-render completeness calendar when its container resizes (window resize, tab show)
if (typeof ResizeObserver !== 'undefined') {
  var calEl = document.getElementById('completeness-calendar');
  if (calEl) {
    var lastCalW = 0;
    new ResizeObserver(function(entries) {
      var w = entries[0].contentRect.width;
      if (w && Math.abs(w - lastCalW) > 4) {
        lastCalW = w;
        renderCompleteness();
      }
    }).observe(calEl);
  }
}

// ── Tab Navigation ──────────────────────────────────────────────
var activeTab = 'monitor';
var tabDataLoaded = { monitor: true, stations: false, pipeline: true, catalog: false, waveviewer: false, helicorder: false };

function switchTab(tab) {
  if (tab === activeTab) return;
  document.querySelectorAll('.tab-btn').forEach(function(b) { b.classList.remove('active'); });
  var targetBtn = document.querySelector('.tab-btn[data-tab="' + tab + '"]');
  if (targetBtn) targetBtn.classList.add('active');
  document.getElementById('tab-' + activeTab).classList.remove('active');
  document.getElementById('tab-' + tab).classList.add('active');
  activeTab = tab;
  if (tab === 'monitor') {
    setTimeout(function() { map.invalidateSize(); }, 50);
  }
  if (tab === 'pipeline') {
    setTimeout(function() { renderCompleteness(); }, 50);
  }
  if (!tabDataLoaded[tab]) {
    tabDataLoaded[tab] = true;
    if (tab === 'catalog') loadCatalogTable();
    if (tab === 'helicorder') initHelicorderTab();
    if (tab === 'stations') loadStationsTab(true);
  } else if (tab === 'stations') {
    loadStationsTab(false);   // refresh health; re-sweeps latency once a minute
  }
}

// ── Pipeline stat-card click handlers ───────────────────────────
document.getElementById('stat-card-events').addEventListener('click', function() {
  document.getElementById('cat-review-filter').value = '';
  catPage = 1;
  switchTab('catalog');
  if (tabDataLoaded.catalog) loadCatalogTable();
});
document.getElementById('stat-card-picks').addEventListener('click', function() {
  document.getElementById('cat-review-filter').value = '';
  catPage = 1;
  switchTab('catalog');
  if (tabDataLoaded.catalog) loadCatalogTable();
});
document.getElementById('stat-card-reviewed').addEventListener('click', function() {
  document.getElementById('cat-review-filter').value = 'confirmed';
  catPage = 1;
  switchTab('catalog');
  if (tabDataLoaded.catalog) loadCatalogTable();
});

// ── Error log expand modal ──────────────────────────────────────
var errorModal = document.getElementById('error-modal');
document.getElementById('error-log-expand').addEventListener('click', function() {
  errorModal.classList.add('open');
});
document.getElementById('error-modal-close').addEventListener('click', function() {
  errorModal.classList.remove('open');
});
errorModal.addEventListener('click', function(e) {
  if (e.target === errorModal) errorModal.classList.remove('open');
});

// ── QuakeML Export ──────────────────────────────────────────────
document.getElementById('export-quakeml').addEventListener('click', function() {
  var url = '/api/catalog/export/quakeml';
  var params = [];
  if (filterStartDate) params.push('start_date=' + encodeURIComponent(filterStartDate));
  if (filterEndDate) params.push('end_date=' + encodeURIComponent(filterEndDate));
  if (params.length > 0) url += '?' + params.join('&');
  downloadFromUrl(url, 'catalog_export.xml');
});
