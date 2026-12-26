/* ── Phillies Roster App ───────────────────────────────────────────────────
   Two roster views (MLB, Minor League) built by createRosterView(), plus a
   global search panel that shows results from both. All filtering and sorting
   happens in the browser on data fetched once per view. */
'use strict';

const STATUS_CLASS = {
  "Don't Have":        'status-dont',
  'Have':              'status-have',
  'Have Signed':       'status-signed',
  'No Auto Available': 'status-no-auto',
  'In Person':         'status-in-person',
};

// ════════════════════════════════════════════════════════════════════════════
//  HELPERS
// ════════════════════════════════════════════════════════════════════════════

function esc(str) {
  return String(str ?? '')
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// Lowercase and strip accents, so "sanchez" finds "Sánchez"
function normalize(str) {
  return str.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function debounce(fn, ms) {
  let timer;
  const debounced = () => { clearTimeout(timer); timer = setTimeout(fn, ms); };
  debounced.cancel = () => clearTimeout(timer);
  return debounced;
}

function showToast(msg, error = false) {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.style.background = error ? '#991b1b' : 'var(--navy)';
  toast.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.remove('show'), 2800);
}

async function apiFetch(url, options) {
  const res = await fetch(url, options);
  if (res.status === 401) window.location.href = '/login';   // session ended
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

// Show the × only while the search box has text
function wireSearchBox(container, onInput, onClear) {
  const input = container.querySelector('.js-search');
  const btn   = container.querySelector('.search-clear');
  input.addEventListener('input', () => { btn.hidden = input.value === ''; onInput(); });
  btn.addEventListener('click', onClear);
  return {
    get text() { return input.value.trim(); },
    clear()    { input.value = ''; btn.hidden = true; },
  };
}

// ════════════════════════════════════════════════════════════════════════════
//  TABLE ROWS
// ════════════════════════════════════════════════════════════════════════════

function playerNameHTML(p) {
  if (!p.mlb_id) return esc(p.full_name);
  const slug = normalize(p.full_name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `<a class="player-link" href="https://www.mlb.com/player/${slug}-${p.mlb_id}" target="_blank" rel="noopener">${esc(p.full_name)}</a>`;
}

function avatarHTML(p) {
  const initials = p.full_name.split(' ').filter(Boolean).map(w => w[0]).slice(0, 2).join('');
  const img = p.photo_url
    ? `<img class="avatar-img" src="${esc(p.photo_url)}" alt="" loading="lazy" onerror="this.style.display='none'">`
    : '';
  return `<div class="avatar-wrap">${img}<div class="avatar-initials">${esc(initials)}</div></div>`;
}

function levelHTML(level) {
  const cls = (level || '').toLowerCase().replace(/[^a-z]/g, '-');
  return `<span class="level-badge level-${cls}">${esc(level || '—')}</span>`;
}

function statusSelectHTML(p, view) {
  const options = Object.keys(STATUS_CLASS)
    .map(s => `<option value="${s}"${s === p.collection_status ? ' selected' : ''}>${s}</option>`)
    .join('');
  const cls = STATUS_CLASS[p.collection_status] || 'status-dont';
  return `<select class="status-select ${cls}" data-id="${p.id}" data-view="${view.name}">${options}</select>`;
}

const CELLS = {
  photo:     p => `<td class="col-photo">${avatarHTML(p)}</td>`,
  name:      p => `<td class="player-name">${playerNameHTML(p)}</td>`,
  position:  p => `<td><span class="pos-badge">${esc(p.position || '—')}</span></td>`,
  level:     (p, view) => `<td>${levelHTML(view.levelOf(p))}</td>`,
  affiliate: p => `<td class="col-affiliate">${esc(p.affiliate_name || '—')}</td>`,
  years:     p => `<td>${esc(p.years_active || '—')}</td>`,
  status:    (p, view) => `<td>${statusSelectHTML(p, view)}</td>`,
};

function rowHTML(p, view, columns) {
  return `<tr>${columns.map(col => CELLS[col](p, view)).join('')}</tr>`;
}

function messageRowHTML(columns, html) {
  return `<tr class="empty-row"><td colspan="${columns.length}">${html}</td></tr>`;
}

// ════════════════════════════════════════════════════════════════════════════
//  ROSTER VIEW — one tab: its data, filters, sorting, stats, and table
// ════════════════════════════════════════════════════════════════════════════

const collator = new Intl.Collator();

function createRosterView({ name, api, columns, levelOf, showLevelInPDF, pdfTitle, emptyMessage }) {
  const panel      = document.getElementById(`panel-${name}`);
  const $          = selector => panel.querySelector(selector);
  const $$         = selector => [...panel.querySelectorAll(selector)];
  const tbody      = $('tbody');
  const selects    = $$('select[data-field]');
  const yearFrom   = $('.js-year-from');
  const yearTo     = $('.js-year-to');
  const statusBtn  = $('.status-dropdown-btn');
  const statusMenu = $('.status-dropdown-menu');
  const checkboxes = $$('.status-dropdown-menu input');
  const statSpans  = $$('.stats-bar [data-filter]');

  let sortCol = 'full_name';
  let sortAsc = true;
  let loadPromise = null;

  const view = { name, api, levelOf, state: 'idle', players: [], load, render, updateStats };

  // ── Data ──
  // Callers share one request; a failed load can be retried by calling again.
  function load() {
    loadPromise ??= fetchPlayers();
    return loadPromise;
  }

  async function fetchPlayers() {
    view.state = 'loading';
    tbody.innerHTML = messageRowHTML(columns, '<span class="spinner"></span>Loading roster…');
    try {
      view.players = await apiFetch(`/api/${api}`);
      view.state = 'ready';
      selects.filter(s => 'fill' in s.dataset).forEach(fillSelect);
      render();
      updateStats();
    } catch {
      view.state = 'failed';
      loadPromise = null;
      tbody.innerHTML = messageRowHTML(columns, 'Failed to load roster. Please refresh.');
    }
  }

  function fillSelect(select) {
    const values = new Set(view.players.map(p => p[select.dataset.field]).filter(Boolean));
    [...values].sort().forEach(value => select.add(new Option(value)));
  }

  // ── Filters ──
  const checkedStatuses = () => checkboxes.filter(cb => cb.checked).map(cb => cb.value);

  function yearRange() {
    const from = parseInt(yearFrom.value, 10) || null;
    const to   = parseInt(yearTo.value, 10)   || null;
    return from && to && from > to ? [to, from] : [from, to];
  }

  function getFiltered() {
    const text       = normalize(search.text);
    const [from, to] = yearRange();
    const statuses   = checkedStatuses();
    const active     = selects.filter(s => s.value);

    return view.players
      .filter(p =>
        (!text || normalize(p.full_name).includes(text)) &&
        active.every(s => p[s.dataset.field] === s.value) &&
        (!from || (p.year_end ?? 9999) >= from) &&          // null year_end = still active
        (!to   || p.year_start <= to) &&
        (!statuses.length || statuses.includes(p.collection_status)))
      .sort((a, b) => {
        const order = collator.compare(a[sortCol] ?? '', b[sortCol] ?? '');
        return sortAsc ? order : -order;
      });
  }

  function describeFilters() {
    const [from, to] = yearRange();
    const statuses   = checkedStatuses();
    const parts      = [];
    if (search.text)     parts.push(`Name: "${search.text}"`);
    selects.filter(s => s.value).forEach(s => parts.push(`${s.dataset.label}: ${s.value}`));
    if (from && to)      parts.push(`Years: ${from}–${to}`);
    else if (from)       parts.push(`From: ${from}`);
    else if (to)         parts.push(`To: ${to}`);
    if (statuses.length) parts.push(`Status: ${statuses.join(', ')}`);
    return parts;
  }

  function setStatuses(statuses) {
    checkboxes.forEach(cb => { cb.checked = statuses.includes(cb.value); });
    updateStatusLabel();
  }

  function updateStatusLabel() {
    const checked = checkedStatuses();
    statusBtn.classList.toggle('active', checked.length > 0);
    statusBtn.querySelector('.dd-label').textContent =
      checked.length === 0 ? 'All Statuses' :
      checked.length === 1 ? checked[0] : `Status (${checked.length})`;
  }

  // Highlight a status in the stats bar; null clears the highlight
  function highlightStat(status) {
    statSpans.forEach(s => s.classList.toggle('stat-active', s.dataset.filter === status));
  }

  // ── Rendering ──
  function render() {
    if (view.state !== 'ready') return;   // keep the loading or error message
    const players = getFiltered();
    $('.roster-count').innerHTML = `Showing <strong>${players.length.toLocaleString()}</strong> of <strong>${view.players.length.toLocaleString()}</strong> players`;
    tbody.innerHTML = players.length
      ? players.map(p => rowHTML(p, view, columns)).join('')
      : messageRowHTML(columns, view.players.length ? 'No players match your filters.' : emptyMessage);
  }

  function updateStats() {
    statSpans.forEach(span => {
      const status = span.dataset.filter;
      const count  = status
        ? view.players.filter(p => p.collection_status === status).length
        : view.players.length;
      span.querySelector('strong').textContent = count.toLocaleString();
    });
  }

  // ── Events ──
  const renderSoon = debounce(render, 250);
  const search = wireSearchBox(panel, renderSoon, () => { search.clear(); render(); });

  selects.forEach(s => s.addEventListener('change', render));
  yearFrom.addEventListener('input', renderSoon);
  yearTo.addEventListener('input', renderSoon);

  statusBtn.addEventListener('click', () => statusMenu.classList.toggle('open'));
  statusMenu.addEventListener('change', () => { updateStatusLabel(); highlightStat(null); render(); });
  document.addEventListener('click', e => {
    if (!e.target.closest('.status-dropdown')) statusMenu.classList.remove('open');
  });

  $('.stats-bar').addEventListener('click', e => {
    const span = e.target.closest('[data-filter]');
    if (!span) return;
    const status = span.dataset.filter;
    setStatuses(status ? [status] : []);
    highlightStat(status);
    render();
  });

  $('.btn-clear').addEventListener('click', () => {
    search.clear();
    [...selects, yearFrom, yearTo].forEach(el => { el.value = ''; });
    setStatuses([]);
    highlightStat(null);
    render();
  });

  $$('th.sortable').forEach(th => th.addEventListener('click', () => {
    sortAsc = sortCol === th.dataset.col ? !sortAsc : true;
    sortCol = th.dataset.col;
    $$('th.sortable').forEach(other => {
      other.classList.toggle('sort-active', other === th);
      other.querySelector('.sort-icon').className =
        other === th ? `sort-icon ${sortAsc ? 'asc' : 'desc'}` : 'sort-icon';
    });
    render();
  }));

  $('.btn-export').addEventListener('click', () => exportChecklistPDF({
    title:   pdfTitle,
    fileTag: name,
    filters: describeFilters(),
    rows:    getFiltered().map(p => ({ player: p, level: showLevelInPDF ? levelOf(p) : null })),
  }));

  return view;
}

const views = {
  mlb: createRosterView({
    name: 'mlb',
    api: 'players',
    columns: ['photo', 'name', 'position', 'years', 'status'],
    levelOf: () => 'MLB',
    showLevelInPDF: false,
    pdfTitle: 'Philadelphia Phillies — MLB Roster Checklist',
    emptyMessage: 'No MLB data yet. Run <code>python import_data.py</code> to import.',
  }),
  minors: createRosterView({
    name: 'minors',
    api: 'minors',
    columns: ['photo', 'name', 'position', 'level', 'affiliate', 'years', 'status'],
    levelOf: p => p.level || '—',
    showLevelInPDF: true,
    pdfTitle: 'Philadelphia Phillies — Minor League Checklist',
    emptyMessage: 'No minor league data yet. Run <code>python import_minors.py</code> to import.',
  }),
};

// ════════════════════════════════════════════════════════════════════════════
//  TABS AND GLOBAL SEARCH
// ════════════════════════════════════════════════════════════════════════════

const unifiedPanel   = document.getElementById('panel-unified');
const unifiedColumns = ['photo', 'name', 'position', 'level', 'years', 'status'];
let activeTab = 'mlb';

const searchSoon   = debounce(showSearchResults, 200);
const globalSearch = wireSearchBox(document.querySelector('.global-search-bar'), () => {
  if (globalSearch.text) searchSoon(); else showTab(activeTab);
}, () => showTab(activeTab));

function showPanel(name) {
  document.querySelectorAll('.tab-panel').forEach(p => { p.hidden = p.id !== `panel-${name}`; });
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
}

// Leaves global search, if active. Always re-renders, because statuses may have
// been changed from the search results while this tab was hidden.
function showTab(name) {
  searchSoon.cancel();
  globalSearch.clear();
  activeTab = name;
  showPanel(name);
  if (views[name].state === 'ready') views[name].render(); else views[name].load();
}

function getUnifiedResults() {
  const text = normalize(globalSearch.text);
  return Object.values(views)
    .flatMap(view => view.players.map(player => ({ player, view })))
    .filter(({ player }) => normalize(player.full_name).includes(text))
    .sort((a, b) => collator.compare(a.player.full_name, b.player.full_name));
}

function showSearchResults() {
  showPanel('unified');
  renderUnified();
  if (views.minors.state !== 'ready') {
    views.minors.load().then(() => { if (!unifiedPanel.hidden) renderUnified(); });
    renderUnified();   // show the "loading" note
  }
}

function renderUnified() {
  const results  = getUnifiedResults();
  const mlbCount = results.filter(r => r.view === views.mlb).length;
  const note = {
    loading: ' <em>(minor league loading…)</em>',
    failed:  ' <em>(minor league failed to load)</em>',
  }[views.minors.state] ?? '';
  unifiedPanel.querySelector('.roster-count').innerHTML =
    `<strong>${results.length.toLocaleString()}</strong> players — ${mlbCount} MLB, ${results.length - mlbCount} minor league${note}`;
  unifiedPanel.querySelector('tbody').innerHTML = results.length
    ? results.map(r => rowHTML(r.player, r.view, unifiedColumns)).join('')
    : messageRowHTML(unifiedColumns, 'No players match your search.');
}

// ════════════════════════════════════════════════════════════════════════════
//  STATUS CHANGES
// ════════════════════════════════════════════════════════════════════════════

// Updates the screen immediately, then saves; reverts if the save fails.
async function onStatusChange(e) {
  const sel = e.target;
  if (!sel.matches('.status-select')) return;

  const view     = views[sel.dataset.view];
  const player   = view.players.find(p => p.id === Number(sel.dataset.id));
  const previous = player.collection_status;
  const status   = sel.value;

  player.collection_status = status;
  sel.className = `status-select ${STATUS_CLASS[status]}`;
  sel.disabled  = true;   // one save at a time per player, so they can't land out of order
  view.updateStats();

  try {
    await apiFetch(`/api/${view.api}/${player.id}/status`, {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ status }),
    });
    showToast(`${player.full_name} → ${status}`);
  } catch {
    player.collection_status = previous;
    view.updateStats();
    if (unifiedPanel.hidden) view.render(); else renderUnified();
    showToast('Error saving — please retry', true);
  } finally {
    sel.disabled = false;
  }
}

// ════════════════════════════════════════════════════════════════════════════
//  PDF EXPORT
// ════════════════════════════════════════════════════════════════════════════

const LEVEL_ABBREV = { 'Triple-A': 'AAA', 'Double-A': 'AA', 'High-A': 'Hi-A', 'Single-A': 'A' };

// rows: [{ player, level }] — a null level is left off the printed line
function exportChecklistPDF({ title, fileTag, filters, rows }) {
  if (!window.jspdf) { showToast('PDF library not loaded — check connection', true); return; }
  if (rows.length === 0) { showToast('No players to export', true); return; }

  const { jsPDF } = window.jspdf;
  const doc      = new jsPDF({ unit: 'mm', format: 'letter' });
  const subtitle = filters.length ? filters.join(' · ') : 'All Players';
  const dateStr  = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

  // Layout
  const PW       = 215.9;
  const ML = 14, MR = 14;
  const COL_GAP  = 6;
  const COL_W    = (PW - ML - MR - COL_GAP) / 2;   // ~90.95 mm
  const COL_X    = [ML, ML + COL_W + COL_GAP];
  const ROW_H    = 6.5;
  const CHKBOX   = 3;
  const BODY_END = 270;

  let pageNum = 1;

  doc.setFontSize(9);   // splitTextToSize measures at the current font size
  const subtitleLines = doc.splitTextToSize(subtitle, PW - ML - MR);

  function drawPageHeader(isFirst) {
    let hy = 12;
    if (isFirst) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(14);
      doc.setTextColor(0, 45, 114);
      doc.text(title, ML, hy);
      hy += 7;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(90, 90, 90);
      doc.text(subtitleLines, ML, hy);
      hy += 5 + (subtitleLines.length - 1) * 4;
      doc.setFontSize(7.5);
      doc.setTextColor(160, 160, 160);
      doc.text(`${rows.length} players · Generated ${dateStr} · phillies.tashefamily.com`, ML, hy);
      hy += 4;
    } else {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(0, 45, 114);
      doc.text(title, ML, hy);
      hy += 5;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(140, 140, 140);
      doc.text(doc.splitTextToSize(subtitle, PW - ML - MR)[0], ML, hy);
      hy += 3;
    }
    doc.setDrawColor(200, 200, 200);
    doc.setLineWidth(0.3);
    doc.line(ML, hy, PW - MR, hy);
    hy += 4;
    return hy;
  }

  function drawPageFooter() {
    doc.setFontSize(7);
    doc.setTextColor(190, 190, 190);
    doc.text(`Page ${pageNum}`, PW / 2, 276, { align: 'center' });
  }

  let bodyStartY = drawPageHeader(true);
  let col = 0;
  let y   = bodyStartY;

  for (const { player: p, level } of rows) {
    if (y + ROW_H > BODY_END) {
      if (col === 0) {
        col = 1;
        y   = bodyStartY;
      } else {
        drawPageFooter();
        pageNum++;
        doc.addPage();
        bodyStartY = drawPageHeader(false);
        col = 0;
        y   = bodyStartY;
      }
    }

    const x        = COL_X[col];
    const colRight = x + COL_W;

    // Checkbox square
    doc.setDrawColor(100, 100, 100);
    doc.setLineWidth(0.35);
    doc.rect(x, y - CHKBOX + 0.8, CHKBOX, CHKBOX);

    // Meta (right-aligned): pos · [level ·] years
    const meta = [p.position || '—', LEVEL_ABBREV[level] ?? level, p.years_active || '—']
      .filter(Boolean).join(' · ');
    doc.setFontSize(7.5);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(130, 130, 130);
    const metaW = doc.getTextWidth(meta);
    doc.text(meta, colRight, y, { align: 'right' });

    // Name (truncated to avoid overlapping meta)
    const nameX    = x + CHKBOX + 1.8;
    const maxNameW = COL_W - CHKBOX - 1.8 - metaW - 3;
    doc.setFontSize(8.5);
    const name     = doc.splitTextToSize(p.full_name, maxNameW)[0];
    doc.setTextColor(20, 20, 20);
    doc.text(name, nameX, y);

    y += ROW_H;
  }

  drawPageFooter();

  const slug = filters.length
    ? filters.map(f => f.replace(/[^a-z0-9]+/gi, '-')).join('-').toLowerCase().slice(0, 40)
    : 'all';
  doc.save(`phillies-${fileTag}-${slug}.pdf`);
}

// ════════════════════════════════════════════════════════════════════════════
//  STARTUP
// ════════════════════════════════════════════════════════════════════════════

document.querySelectorAll('.tab-btn').forEach(btn =>
  btn.addEventListener('click', () => showTab(btn.dataset.tab)));

document.addEventListener('change', onStatusChange);

unifiedPanel.querySelector('.btn-export').addEventListener('click', () => {
  if (views.minors.state === 'loading') { showToast('Minor league still loading — try again in a moment', true); return; }
  exportChecklistPDF({
    title:   'Philadelphia Phillies — All Players Checklist',
    fileTag: 'all',
    filters: [`Search: "${globalSearch.text}"`],
    rows:    getUnifiedResults().map(({ player, view }) => ({ player, level: view.levelOf(player) })),
  });
});

// iOS PWA: prevent background pan/drag when touching dead space on the body.
// Scrollable containers (.table-wrapper etc.) are unaffected because their
// touch events don't bubble up with target === document.body.
document.body.addEventListener('touchmove', e => {
  if (e.target === document.body) e.preventDefault();
}, { passive: false });

// Remove service workers installed by older versions of the app
navigator.serviceWorker?.getRegistrations()
  .then(registrations => registrations.forEach(r => r.unregister()))
  .catch(err => console.warn('SW cleanup failed:', err));

views.mlb.load();
