/**
 * LEAD TRACK — app controller
 */

import {
  db,
  toDateKey,
  getLastNDaysKeys,
  isFollowUpDone,
  normalizePhoneKey,
  exportRecordsToCSV
} from './db.js?v=103';
import {
  processScreenshotsOCR,
  extractPhoneNumbersFromText
} from './ocr.js?v=103';

import { initLiquid } from './liquid.js?v=103';
import { buildPdf, csvRows, csvToBackup, CSV_HEADERS } from './backup-formats.js?v=103';

const SVG_ICONS = {
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`,
  call: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>`,
  whatsapp: `<svg aria-hidden="true"><use href="#i-whatsapp"/></svg>`,
  telegram: `<svg aria-hidden="true"><use href="#i-telegram"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`
};

const PAGE_SIZE = 100; // cards drawn per status group before "Show more"

const state = {
  currentView: 'dashboard', // 'dashboard' | 'user' | 'agent' | 'track'
  selectedDateKey: toDateKey(new Date()),
  todayKey: toDateKey(new Date()),
  last30Days: getLastNDaysKeys(30, new Date()),

  userTab: 'all',
  userSearch: '',
  userSelectedIds: new Set(),
  userLimit: PAGE_SIZE,

  agentTab: 'all',
  agentSearch: '',
  agentSelectedIds: new Set(),
  agentLimit: PAGE_SIZE,

  followDue: [],
  followExpanded: false,
  trackPeriod: 'day', // 'day' (the selected date) | 'month'
  trackType: 'all', // 'all' | 'chat' | 'call'
  trackLimit: PAGE_SIZE,
  contacts: [],
  contactCounts: new Map(),

  ocrModalModule: 'user',
  ocrLatestFiles: [],

  snapshot: null,
  thirtyDayReports: []
};

/* ==========================================================================
   MOTION (all of it is skipped when the device asks for reduced motion)
   ========================================================================== */
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const canAnimate = () => !reducedMotion.matches && !document.hidden;

/** Count from the number on screen to the new one */
function animateNumber(id, to) {
  const el = document.getElementById(id);
  if (!el) return;
  const from = Number(el.textContent) || 0;
  const run = (el._run = (el._run || 0) + 1);
  if (from === to || !canAnimate()) {
    el.textContent = to;
    return;
  }
  const start = performance.now();
  const duration = 650;
  const tick = (now) => {
    if (el._run !== run) return;
    const t = Math.max(0, Math.min(1, (now - start) / duration));
    el.textContent = Math.round(from + (to - from) * (1 - Math.pow(1 - t, 3)));
    if (t < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // Frames stop if the app goes to the background, so always land on the real value
  setTimeout(() => {
    if (el._run === run) el.textContent = to;
  }, duration + 100);
}

/** Wait for an animation, but never longer than its own duration */
function play(el, keyframes, duration, options = {}) {
  if (!el || !canAnimate()) return Promise.resolve();
  const anim = el.animate(keyframes, { duration, easing: EASE, ...options });
  return Promise.race([
    anim.finished.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, duration + 60))
  ]);
}

function readRows(container) {
  const rows = new Map();
  container.querySelectorAll('[data-number-id]').forEach((el) => {
    const rect = el.getBoundingClientRect();
    if (rect.bottom > -200 && rect.top < window.innerHeight + 200) {
      rows.set(el.dataset.numberId, { el, rect, status: el.dataset.status });
    }
  });
  return rows;
}

/** Slide rows from where they were to where they are now; removed rows slide away */
function animateRows(container, before) {
  const present = new Set();
  container.querySelectorAll('[data-number-id]').forEach((el) => {
    const id = el.dataset.numberId;
    present.add(id);
    const old = before.get(id);
    const rect = el.getBoundingClientRect();
    if (rect.top > window.innerHeight + 200 || rect.bottom < -200) return;
    if (!old) {
      play(el, [{ opacity: 0, transform: 'translateY(-8px)' }, { opacity: 1, transform: 'none' }], 300);
      return;
    }
    const changed = old.status !== el.dataset.status;
    const dy = old.rect.top - rect.top;
    if (changed) {
      el.classList.add('just-changed');
      setTimeout(() => el.classList.remove('just-changed'), 800);
    }
    if (Math.abs(dy) > 1) {
      play(el, [{ transform: `translateY(${dy}px)` }, { transform: 'none' }], changed ? 460 : 340);
    }
  });

  let ghosts = 0;
  for (const [id, { el, rect }] of before) {
    if (present.has(id) || ghosts >= 12 || rect.top > window.innerHeight || rect.bottom < 0) continue;
    ghosts++;
    el.inert = true;
    el.setAttribute('aria-hidden', 'true');
    el.classList.add('row-ghost');
    Object.assign(el.style, { top: `${rect.top}px`, left: `${rect.left}px`, width: `${rect.width}px`, height: `${rect.height}px` });
    document.body.appendChild(el);
    play(el, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(48px)' }], 260).then(() => el.remove());
  }
}

/** Status drop stretches from the old choice to the tapped one */
function flowStatus(btn) {
  const group = btn.parentElement;
  const buttons = [...group.children];
  const from = buttons.findIndex((b) => b.classList.contains('active'));
  const to = buttons.indexOf(btn);
  if (from === to || from === -1 || !canAnimate()) return Promise.resolve();
  buttons.forEach((b) => {
    b.classList.toggle('active', b === btn);
    b.setAttribute('aria-pressed', String(b === btn));
  });
  const shift = (i) => `translateX(calc(${i} * (100% + 3px)))`;
  return play(
    group,
    [
      { transform: `${shift(from)} scale(1, 1)` },
      { transform: `${shift((from + to) / 2)} scale(1.55, 0.8)`, offset: 0.4 },
      { transform: `${shift(to)} scale(0.92, 1.07)`, offset: 0.75 },
      { transform: `${shift(to)} scale(1, 1)` }
    ],
    380,
    { pseudoElement: '::before', easing: 'ease-out' }
  );
}

/** Restart a one-shot CSS animation class */
function replay(el, cls) {
  if (!el || !canAnimate()) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
  // Left on, it would replay whenever the contents are redrawn
  clearTimeout(el._replay);
  el._replay = setTimeout(() => el.classList.remove(cls), 1500);
}

async function initApp() {
  try {
    await db.init();
    // Ask the browser not to evict saved numbers when storage runs low
    navigator.storage?.persist?.().catch(() => {});
    bindEventListeners();
    initLiquid();
    await refreshAllData();
    askAfterCall();
  } catch (err) {
    console.error('Init error:', err);
    showToast('Error: ' + err.message, 'negative');
  }
}

async function refreshAllData() {
  const newToday = toDateKey(new Date());
  // App left open past midnight: keep following "today" instead of freezing on yesterday
  if (state.selectedDateKey === state.todayKey) state.selectedDateKey = newToday;
  state.todayKey = newToday;
  state.last30Days = getLastNDaysKeys(30, new Date());
  const activeDate = state.selectedDateKey || state.todayKey;

  const [snapshot, thirtyDayReports, contacts] = await Promise.all([
    db.getHistoricalSnapshotForDate(activeDate),
    db.getThirtyDayReports(new Date()),
    db.getContacts()
  ]);

  state.snapshot = snapshot;
  state.thirtyDayReports = thirtyDayReports;
  setContacts(contacts);

  updateDateStepperBar();
  document.body.classList.toggle('past-view', isPastView());
  setText('sidebar-user-count', snapshot.userNumbers.length);
  setText('sidebar-agent-count', snapshot.agentNumbers.length);

  renderDashboard();
  renderSection('user');
  renderSection('agent');
  renderTrack();
}

/** Past days are a record of what happened, so they are view-only */
function isPastView() {
  return state.selectedDateKey !== state.todayKey;
}

function updateDateStepperBar() {
  const days = state.last30Days;
  const idx = days.indexOf(state.selectedDateKey);

  const dObj = new Date(`${state.selectedDateKey}T12:00:00`);
  const formatted = dObj.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
  const dateText = document.getElementById('stepper-date-text');
  const shownKey = dateText.dataset.key;
  setText('stepper-date-text', isPastView() ? formatted : `Today, ${formatShortDate(state.selectedDateKey)}`);
  dateText.dataset.key = state.selectedDateKey;
  if (shownKey && shownKey !== state.selectedDateKey) {
    const from = shownKey < state.selectedDateKey ? 14 : -14;
    play(dateText, [{ opacity: 0, transform: `translateX(${from}px)` }, { opacity: 1, transform: 'none' }], 260);
  }

  const prev = document.getElementById('btn-prev-day');
  const next = document.getElementById('btn-next-day');
  if (prev) prev.disabled = idx <= 0;
  if (next) next.disabled = idx === days.length - 1;

  const select = document.getElementById('global-date-select');
  if (select) {
    select.innerHTML = [...days]
      .reverse()
      .map((d) => `<option value="${d}" ${d === state.selectedDateKey ? 'selected' : ''}>${d === state.todayKey ? 'Today' : formatShortDate(d)}</option>`)
      .join('');
  }
}

/* ==========================================================================
 1. HOME
   ========================================================================== */
function renderDashboard() {
  if (!state.snapshot) return;
  const { userStats, agentStats } = state.snapshot;
  const reports = state.thirtyDayReports || [];

  const user30dImports = reports.reduce((acc, r) => acc + (r.user.importedOnDay || 0), 0);
  const agent30dImports = reports.reduce((acc, r) => acc + (r.agent.importedOnDay || 0), 0);

  const total = userStats.total + agentStats.total;
  const positive = userStats.positive + agentStats.positive;
  const pending = userStats.pending + agentStats.pending;
  const addedToday = userStats.importedOnDay + agentStats.importedOnDay;
  const positivePct = total ? Math.round((positive / total) * 100) : 0;

  // Pending numbers with a follow-up on a later day wait for that day
  const waiting = { user: countWaiting('user'), agent: countWaiting('agent') };
  const toCall = pending - waiting.user - waiting.agent;
  animateNumber('dash-combined-pending', toCall);
  document.getElementById('dash-combined-pending').dataset.len = String(toCall).length;
  const ring = document.getElementById('hero-ring-fill');
  const donePct = total ? ((total - pending) / total) * 100 : 0;
  ring.style.strokeDashoffset = 100 - donePct;
  ring.style.opacity = donePct ? 1 : 0;
  setText('hero-title', total === 0 ? 'No numbers yet' : toCall === 0 ? 'All caught up' : toCall === 1 ? 'number to call' : 'numbers to call');
  setText('hero-sub', total === 0 ? 'Scan a screenshot or add numbers to begin' : `${total - pending} of ${total} done`);
  const chips = total === 0 ? [] : [`<b>${positivePct}%</b> positive`, `<b>${addedToday}</b> added ${isPastView() ? 'that day' : 'today'}`];
  if (waiting.user + waiting.agent) chips.push(`<b>${waiting.user + waiting.agent}</b> for later`);
  document.getElementById('hero-chips').innerHTML = chips.map((c) => `<span>${c}</span>`).join('');

  for (const [module, stats, imports30d] of [
    ['user', userStats, user30dImports],
    ['agent', agentStats, agent30dImports]
  ]) {
    animateNumber(`dash-${module}-total`, stats.total);
    setText(`dash-${module}-today-imports`, stats.importedOnDay);
    setText(`dash-${module}-30d-imports`, imports30d);
    const callable = stats.pending - waiting[module];
    setText(`hero-${module}-count`, callable);
    setText(`${module}-call-count`, callable);
    const canCall = callable > 0 && !isPastView();
    document.getElementById(`hero-call-${module}`)?.classList.toggle('hidden', !canCall);
    document.getElementById(`${module}-call-strip`)?.classList.toggle('hidden', !canCall);

    for (const status of ['positive', 'pending', 'negative']) {
      animateNumber(`dash-${module}-${status}`, stats[status]);
      const part = document.querySelector(`#${module}-split .${status}`);
      if (part) {
        part.style.flex = `${stats[status]} 1 0`;
        part.style.display = stats[status] ? '' : 'none';
      }
    }
  }
  const addBtn = document.getElementById('hero-btn-log-number');
  addBtn?.classList.toggle('hidden', isPastView());
  // With call buttons beside it, Add shrinks to its icon
  addBtn?.classList.toggle('compact', toCall > 0);
  renderFollowUps();
  renderTemplatesText();

  renderTrendChart();
  renderLastBackup();
}

/* 30-day "new leads per day" columns. Each column is a button: hover/focus shows
   the User/Agent split, tap jumps the whole app to that date. */
function renderTrendChart() {
  const chart = document.getElementById('trend-chart');
  if (!chart) return;
  const reports = state.thirtyDayReports || [];
  const totals = reports.map((r) => r.user.importedOnDay + r.agent.importedOnDay);
  const max = Math.max(...totals, 0);
  const sum = totals.reduce((a, b) => a + b, 0);

  setText('trend-total', `${sum} in 30d`);
  setText('trend-max', max);
  setText('trend-start', reports.length ? formatShortDate(reports[0].dateKey) : '');
  setTrendCaption(null);

  // Same days as before: update in place so bars glide and focus stays put
  const cols = [...chart.children];
  if (cols.length && cols.length === reports.length && cols.every((c, i) => c.dataset.trendDate === reports[i].dateKey)) {
    cols.forEach((col, i) => {
      const selected = reports[i].dateKey === state.selectedDateKey;
      col.classList.toggle('selected', selected);
      col.setAttribute('aria-label', trendLabel(reports[i]));
      if (selected) col.setAttribute('aria-current', 'date');
      else col.removeAttribute('aria-current');
      col.firstElementChild.style.height = `${max ? (totals[i] / max) * 100 : 0}%`;
      col.firstElementChild.classList.toggle('empty', !totals[i]);
    });
    return;
  }

  chart.innerHTML = reports
    .map((r, i) => {
      const pct = max ? (totals[i] / max) * 100 : 0;
      const label = trendLabel(r);
      const selected = r.dateKey === state.selectedDateKey;
      return `<button type="button" class="trend-col ${selected ? 'selected' : ''}" data-trend-date="${r.dateKey}" aria-label="${label}"${selected ? ' aria-current="date"' : ''}><span class="trend-bar ${totals[i] ? '' : 'empty'}" style="height:${pct}%;--i:${i}"></span></button>`;
    })
    .join('');
}

function formatShortDate(dateKey) {
  return new Date(`${dateKey}T12:00:00`).toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
}

function trendLabel(r) {
  const total = r.user.importedOnDay + r.agent.importedOnDay;
  return `${formatShortDate(r.dateKey)}: ${total} new · User ${r.user.importedOnDay} · Agent ${r.agent.importedOnDay}`;
}

function setTrendCaption(dateKey) {
  const key = dateKey || state.selectedDateKey;
  const r = (state.thirtyDayReports || []).find((x) => x.dateKey === key);
  setText('trend-caption', r ? trendLabel(r) : '');
}

/* ==========================================================================
   2 & 3. USER AND AGENT LIST SECTIONS
   ========================================================================== */
function getFilteredNumbers(module) {
  if (!state.snapshot) return { allMatching: [], tabFiltered: [] };
  const isUser = module === 'user';
  const rawList = isUser ? state.snapshot.userNumbers : state.snapshot.agentNumbers;
  const search = (isUser ? state.userSearch : state.agentSearch).trim().toLowerCase();
  const activeTab = isUser ? state.userTab : state.agentTab;

  const allMatching = rawList.filter((item) => {
    if (!search) return true;
    return `${item.phone} ${item.rawPhone} ${item.phoneKey} ${item.notes || ''}`.toLowerCase().includes(search);
  });

  allMatching.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

  const tabFiltered =
    activeTab === 'all'
      ? allMatching
      : allMatching.filter((item) => item.status === activeTab);

  return { allMatching, tabFiltered };
}

function renderSection(module) {
  if (!state.snapshot) return;
  const isUser = module === 'user';
  const { allMatching, tabFiltered } = getFilteredNumbers(module);

  const penList = allMatching.filter((n) => n.status === 'pending');
  const posList = allMatching.filter((n) => n.status === 'positive');
  const negList = allMatching.filter((n) => n.status === 'negative');

  setText(`${module}-count-all`, allMatching.length);
  setText(`${module}-count-pending`, penList.length);
  setText(`${module}-count-positive`, posList.length);
  setText(`${module}-count-negative`, negList.length);

  const selectedSet = isUser ? state.userSelectedIds : state.agentSelectedIds;
  const validIds = new Set(allMatching.map((n) => n.id));
  for (const id of selectedSet) {
    if (!validIds.has(id)) selectedSet.delete(id);
  }
  setText(`${module}-selected-count`, selectedSet.size);
  document.getElementById(`${module}-bulk-bar`)?.classList.toggle('show', selectedSet.size > 0);

  const selectAllCb = document.getElementById(`${module}-select-all`);
  if (selectAllCb) {
    selectAllCb.checked =
      tabFiltered.length > 0 && tabFiltered.every((n) => selectedSet.has(n.id));
  }

  const container = document.getElementById(`${module}-list-container`);
  if (!container) return;

  const activeTab = isUser ? state.userTab : state.agentTab;
  const view = `${activeTab}|${state.selectedDateKey}`;
  const query = `${state[`${module}Search`]}|${state[`${module}Limit`]}`;
  const visible = state.currentView === module && canAnimate() && document.getElementById('modal-call').classList.contains('hidden');
  const before = visible && container._view === view && container._query === query ? readRows(container) : null;
  const viewChanged = visible && container._view !== undefined && container._view !== view;
  container._view = view;
  container._query = query;

  if (activeTab === 'all') {
    container.innerHTML = renderGroupedSectionsHTML(module, penList, posList, negList);
  } else {
    container.innerHTML = renderNumberCardsList(
      tabFiltered,
      module,
      state[`${module}Search`].trim() ? 'No number or note matches your search.' : `No ${activeTab} numbers here.`
    );
  }
  if (before) animateRows(container, before);
  else if (viewChanged) replay(container, 'enter');
}

const COLLAPSED_KEY = 'leadtrack_collapsed';

function readCollapsed() {
  try {
    const saved = JSON.parse(localStorage.getItem(COLLAPSED_KEY));
    return new Set(Array.isArray(saved) ? saved : []);
  } catch {
    return new Set();
  }
}

const collapsed = readCollapsed();

/** A search always shows its matches */
function isCollapsed(module, status) {
  return collapsed.has(`${module}|${status}`) && !state[`${module}Search`].trim();
}

function toggleGroup(key) {
  if (collapsed.has(key)) collapsed.delete(key);
  else collapsed.add(key);
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
  } catch {
    /* storage full: works until the app closes */
  }
  const module = key.split('|')[0];
  renderSection(module);
  document.querySelector(`[data-collapse="${key}"]`)?.focus({ preventScroll: true });
}

function renderGroupedSectionsHTML(module, penList, posList, negList) {
  const total = penList.length + posList.length + negList.length;
  if (total === 0) {
    return `
      <div class="empty-state">
        ${state[`${module}Search`].trim() ? 'No number or note matches your search.' : isPastView() ? 'No numbers on this day.' : `No numbers here yet
        <div class="empty-actions">
          <button type="button" class="btn primary" data-empty-scan="${module}"><svg class="ic" aria-hidden="true"><use href="#i-scan"/></svg>Scan screenshot</button>
          <button type="button" class="btn" data-empty-add="${module}"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg>Add number</button>
        </div>`}
      </div>
    `;
  }

  const renderBlock = (title, status, list) =>
    list.length === 0
      ? ''
      : `
      <div class="group ${isCollapsed(module, status) ? 'collapsed' : ''}">
        <button type="button" class="section-group-header" data-collapse="${module}|${status}" aria-expanded="${!isCollapsed(module, status)}"><i class="dot ${status}"></i>${title} <span>${list.length}</span><svg class="ic" aria-hidden="true"><use href="#i-down"/></svg></button>
        ${isCollapsed(module, status) ? '' : `<div class="row-list">${renderCards(list, module)}</div>`}
      </div>
    `;

  return (
    renderBlock('Pending', 'pending', penList) +
    renderBlock('Positive', 'positive', posList) +
    renderBlock('Negative', 'negative', negList)
  );
}

function renderNumberCardsList(records, module, emptyMessage) {
  if (!records || records.length === 0) {
    return `<div class="empty-state">${escapeHtml(emptyMessage)}</div>`;
  }
  return `<div class="row-list">${renderCards(records, module)}</div>`;
}

function renderCards(list, module) {
  const limit = state[`${module}Limit`];
  const cards = list.slice(0, limit).map((item) => renderSingleNumberCard(item, module)).join('');
  const hidden = list.length - limit;
  return hidden > 0
    ? `${cards}<button type="button" class="btn show-more-btn" data-show-more="${module}">Show more (${hidden} left)</button>`
    : cards;
}

function renderSingleNumberCard(item, module) {
  const selectedSet = module === 'user' ? state.userSelectedIds : state.agentSelectedIds;
  const isSelected = selectedSet.has(item.id);
  const locked = isPastView();
  const label = escapeHtml(item.phone);
  const statusBtn = (status, cls, text) =>
    `<button type="button" class="status-action-btn ${cls} ${item.status === status ? 'active' : ''}" aria-pressed="${item.status === status}" data-status-btn="${status}" data-id="${item.id}" data-mod="${module}">${text}</button>`;

  return `
    <div class="number-card ${isSelected ? 'is-selected' : ''}" data-number-id="${item.id}" data-status="${item.status}">
      <input type="checkbox" class="number-select-cb" data-select-id="${item.id}" data-select-mod="${module}" aria-label="Select ${label}" ${isSelected ? 'checked' : ''} />
      <div class="number-info">
        <div class="phone-number-text">${label}</div>
        <div class="number-meta-row">${locked ? `<span class="st"><i class="dot ${item.status}"></i>${item.status}</span>` : ''}<span>${formatShortDate(item.importDateKey)}</span>${locked ? '' : contactChips(state.contactCounts.get(contactKey(module, item.phoneKey))) + followChip(item, module)}</div>
        ${item.notes ? `<div class="number-note">${escapeHtml(item.notes)}</div>` : ''}
      </div>
      <div class="card-contact">
        ${contactLinks(item.phone, module)}
      </div>
      ${locked ? '' : `<div class="number-card-actions">
        <div class="status-tri-group">
          ${statusBtn('positive', 'btn-pos', 'Positive')}${statusBtn('negative', 'btn-neg', 'Negative')}${statusBtn('pending', 'btn-pen', 'Pending')}
        </div>
        <div class="card-edit">
          <button type="button" class="icon-action-btn" data-edit-id="${item.id}" data-edit-mod="${module}" title="Edit" aria-label="Edit ${label}">${SVG_ICONS.edit}</button>
          <button type="button" class="icon-action-btn" data-delete-id="${item.id}" data-delete-mod="${module}" title="Delete" aria-label="Delete ${label}">${SVG_ICONS.trash}</button>
        </div>
      </div>`}
    </div>
  `;
}

/** Chat that opens on this number, with a message already written if one is given */
function chatLink(app, phone, text = '') {
  const digits = toWhatsAppNumber(phone);
  if (!digits) return '';
  const base = app === 'telegram' ? `https://t.me/+${digits}` : `https://wa.me/${digits}`;
  return text ? `${base}?text=${encodeURIComponent(text)}` : base;
}

/** WhatsApp, Telegram and Call buttons; data-contact makes every tap count on the Track page */
function contactLinks(phone, module) {
  const label = escapeHtml(phone);
  const dial = String(phone || '').replace(/[^\d+]/g, '');
  const data = (app) => `data-contact="${app}" data-contact-mod="${module}" data-contact-phone="${label}"`;
  const chat = (app, name) => {
    const href = chatLink(app, phone);
    return href ? `<a href="${href}" target="_blank" rel="noopener noreferrer" class="icon-action-btn ${app}-btn" ${data(app)} title="${name}" aria-label="${name} ${label}">${SVG_ICONS[app]}</a>` : '';
  };
  return `${chat('whatsapp', 'WhatsApp')}${chat('telegram', 'Telegram')}
        <a href="tel:${dial}" class="icon-action-btn call-action-btn" ${data('call')} title="Call" aria-label="Call ${label}">${SVG_ICONS.call}</a>`;
}

/* ==========================================================================
   TRACK: which numbers had Chat or Call tapped
   ========================================================================== */
const contactKey = (module, phoneKey) => `${module}|${phoneKey}`;

function setContacts(contacts) {
  state.contacts = contacts;
  state.contactCounts = new Map();
  for (const c of contacts) {
    const key = contactKey(c.module, c.phoneKey);
    const counts = state.contactCounts.get(key) || { whatsapp: 0, telegram: 0, call: 0 };
    counts[c.app]++;
    state.contactCounts.set(key, counts);
  }
}

/** Icon and count in the lists; with the app's name on the Track page */
function contactChips(counts, named = false) {
  if (!counts) return '';
  const chip = (type, icon, text) =>
    counts[type]
      ? `<span class="contact-chip" title="${text} ${counts[type]}"><svg class="ic" aria-hidden="true"><use href="#i-${icon}"/></svg>${named ? text : `<span class="sr-only">${text}</span>`} ${counts[type]}</span>`
      : '';
  return chip('whatsapp', 'whatsapp', 'WhatsApp') + chip('telegram', 'telegram', 'Telegram') + chip('call', 'call', 'Call');
}

const lastTap = { key: '', at: 0 };

/** Runs on every tap of a Chat/Call link; the link itself opens as usual */
async function recordContact(link) {
  const { contact: app, contactMod: module, contactPhone: phone } = link.dataset;
  if (!phone) return;
  // A double tap is one attempt
  const key = `${app}|${module}|${phone}`;
  const now = Date.now();
  if (lastTap.key === key && now - lastTap.at < 2000) return;
  lastTap.key = key;
  lastTap.at = now;
  try {
    const contact = await db.logContact({ app, module, phone });
    if (!contact) return;
    setContacts([contact, ...state.contacts]);
    renderSection(module);
    renderTrack();
  } catch (err) {
    console.error('Track error:', err);
    showToast('Could not save this tap in Track', 'negative');
  }
}

function formatTapTime(timestamp) {
  const d = new Date(timestamp);
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return toDateKey(d) === state.selectedDateKey && state.trackPeriod === 'day' ? time : `${formatShortDate(toDateKey(d))}, ${time}`;
}

function contactStatuses() {
  const statusOf = new Map();
  for (const module of ['user', 'agent']) {
    state.snapshot[`${module}Numbers`].forEach((n) => statusOf.set(contactKey(module, n.phoneKey), n.status));
  }
  return statusOf;
}

/** Where the contacted numbers stand; numbers deleted from the lists have no status */
function renderTrackResult(list) {
  const statusOf = contactStatuses();
  const counts = { positive: 0, pending: 0, negative: 0 };
  let known = 0;
  list.forEach((r) => {
    const status = statusOf.get(contactKey(r.module, r.phoneKey));
    if (!status) return;
    counts[status]++;
    known++;
  });
  document.getElementById('track-result').classList.toggle('hidden', known === 0);
  if (known === 0) return;
  setText('track-result-text', `Of ${known} ${known === 1 ? 'number' : 'numbers'} contacted${list.length > known ? `, ${list.length - known} not in list` : ''}`);
  setText('track-result-pct', `${Math.round((counts.positive / known) * 100)}% positive`);
  for (const status of ['positive', 'pending', 'negative']) {
    animateNumber(`track-res-${status}`, counts[status]);
    const part = document.querySelector(`#track-split .${status}`);
    part.style.flex = `${counts[status]} 1 0`;
    part.style.display = counts[status] ? '' : 'none';
  }
}

/** Unique numbers contacted on each of the last 30 days */
function contactDays() {
  const days = new Map(state.last30Days.map((key) => [key, { all: new Set(), chat: new Set(), call: new Set() }]));
  for (const c of state.contacts) {
    const day = days.get(c.dateKey);
    if (!day) continue;
    const key = contactKey(c.module, c.phoneKey);
    day.all.add(key);
    day[c.type].add(key);
  }
  return days;
}

function contactDayLabel(key, day) {
  return `${formatShortDate(key)}: ${day.all.size} contacted · Chat ${day.chat.size} · Call ${day.call.size}`;
}

function setTrackCaption(key) {
  const day = state.contactDays?.get(key || state.selectedDateKey);
  setText('track-chart-caption', day ? contactDayLabel(key || state.selectedDateKey, day) : '');
}

function renderTrackChart() {
  const days = contactDays();
  state.contactDays = days;
  const keys = [...days.keys()];
  const max = Math.max(0, ...keys.map((k) => days.get(k).all.size));
  setText('track-chart-max', max);
  setText('track-chart-start', keys.length ? formatShortDate(keys[0]) : '');
  setTrackCaption(null);
  const chart = document.getElementById('track-chart');
  const cols = [...chart.children];
  if (cols.length !== keys.length || cols.some((c, i) => c.dataset.trackDate !== keys[i])) {
    chart.innerHTML = keys.map((k, i) => `<button type="button" class="trend-col" data-track-date="${k}"><span class="trend-bar" style="--i:${i}"></span></button>`).join('');
  }
  [...chart.children].forEach((col, i) => {
    const day = days.get(keys[i]);
    const selected = keys[i] === state.selectedDateKey;
    col.classList.toggle('selected', selected);
    col.setAttribute('aria-label', contactDayLabel(keys[i], day));
    if (selected) col.setAttribute('aria-current', 'date');
    else col.removeAttribute('aria-current');
    col.firstElementChild.style.height = `${max ? (day.all.size / max) * 100 : 0}%`;
    col.firstElementChild.classList.toggle('empty', day.all.size === 0);
  });
}

const TARGET_KEY = 'leadtrack_target';
const TARGET_DONE_KEY = 'leadtrack_target_done';

function cleanTarget(value) {
  const n = Math.floor(Number(value));
  return n >= 1 && n <= 9999 ? n : 0;
}

const getTarget = () => cleanTarget(localStorage.getItem(TARGET_KEY));

function renderTarget() {
  // Only today's calls count towards the target
  document.getElementById('target-card').classList.toggle('hidden', isPastView() || state.trackPeriod !== 'day');
  const target = getTarget();
  const called = state.contactDays?.get(state.todayKey)?.call.size || 0;
  setText('target-edit', target ? 'Change' : 'Set target');
  document.getElementById('target-bar').classList.toggle('hidden', !target);
  if (!target) {
    setText('target-title', 'Daily call target');
    setText('target-text', 'Choose how many numbers to call each day');
    return;
  }
  const done = called >= target;
  setText('target-title', `${called} of ${target} called today`);
  setText('target-text', done ? 'Target complete' : `${target - called} more to go`);
  document.getElementById('target-fill').style.width = `${Math.min(100, (called / target) * 100)}%`;
  document.getElementById('target-card').classList.toggle('done', done);
  if (done && localStorage.getItem(TARGET_DONE_KEY) !== state.todayKey) {
    localStorage.setItem(TARGET_DONE_KEY, state.todayKey);
    showToast(`Target complete: ${target} numbers called`, 'positive');
  }
}

function bindTargetEvents() {
  const modal = document.getElementById('modal-target');
  const input = document.getElementById('target-input');
  document.getElementById('target-edit').addEventListener('click', () => {
    const target = getTarget();
    input.value = target || '';
    document.getElementById('target-clear').classList.toggle('hidden', !target);
    modal.classList.remove('hidden');
    input.focus();
  });
  const save = (value) => {
    if (value) localStorage.setItem(TARGET_KEY, String(value));
    else localStorage.removeItem(TARGET_KEY);
    localStorage.removeItem(TARGET_DONE_KEY);
    modal.classList.add('hidden');
    renderTarget();
  };
  document.getElementById('form-target').addEventListener('submit', (e) => {
    e.preventDefault();
    const value = cleanTarget(input.value);
    if (value) save(value);
  });
  document.getElementById('target-clear').addEventListener('click', () => save(0));

  const chart = document.getElementById('track-chart');
  const dayKey = (e) => e.target.closest('[data-track-date]')?.dataset.trackDate;
  chart.addEventListener('pointerover', (e) => setTrackCaption(dayKey(e)));
  chart.addEventListener('pointerleave', () => setTrackCaption(null));
  chart.addEventListener('focusin', (e) => setTrackCaption(dayKey(e)));
  chart.addEventListener('focusout', () => setTrackCaption(null));
  chart.addEventListener('click', async (e) => {
    const key = dayKey(e);
    if (!key) return;
    state.selectedDateKey = key;
    await refreshAllData();
    if (state.trackPeriod !== 'day') document.getElementById('track-day-tab').click();
  });
}

function renderTrack() {
  if (!state.snapshot) return;
  const isDay = state.trackPeriod === 'day';
  setText('track-day-tab', isPastView() ? formatShortDate(state.selectedDateKey) : 'Today');
  const contacts = isDay ? state.contacts.filter((c) => c.dateKey === state.selectedDateKey) : state.contacts;

  // One row per number; contacts are newest first, so the first one seen is the latest
  const rows = new Map();
  for (const c of contacts) {
    const key = contactKey(c.module, c.phoneKey);
    if (!rows.has(key)) rows.set(key, { ...c, counts: { chat: 0, call: 0 }, apps: { whatsapp: 0, telegram: 0, call: 0 }, last: { chat: '', call: '' } });
    const row = rows.get(key);
    row.counts[c.type]++;
    row.apps[c.app]++;
    row.last[c.type] ||= c.timestamp;
  }
  const list = [...rows.values()];

  for (const type of ['chat', 'call']) {
    const reached = list.filter((r) => r.counts[type]);
    animateNumber(`track-${type}-numbers`, reached.length);
    setText(`track-${type}-word`, reached.length === 1 ? 'number' : 'numbers');
    animateNumber(`track-${type}-user`, reached.filter((r) => r.module === 'user').length);
    animateNumber(`track-${type}-agent`, reached.filter((r) => r.module === 'agent').length);
    animateNumber(`track-${type}-taps`, reached.reduce((sum, r) => sum + r.counts[type], 0));
    setText(`track-count-${type}`, reached.length);
  }
  for (const app of ['whatsapp', 'telegram']) animateNumber(`track-app-${app}`, list.filter((r) => r.apps[app]).length);
  setText('track-count-all', list.length);
  renderTrackResult(list);
  renderTrackChart();
  renderTarget();

  const filter = state.trackType;
  const when = (r) => (filter === 'all' ? r.timestamp : r.last[filter]);
  const shown = (filter === 'all' ? list : list.filter((r) => r.counts[filter])).sort((a, b) => when(b).localeCompare(when(a)));

  const container = document.getElementById('track-list');
  if (shown.length === 0) {
    const what = filter === 'all' ? 'WhatsApp, Telegram or Call' : filter === 'chat' ? 'WhatsApp or Telegram' : 'Call';
    container.innerHTML = `<div class="empty-state">No ${what} taps ${isDay ? (isPastView() ? 'on this day' : 'today') : 'in 30 days'}. Tap ${what} on any number and it shows here.</div>`;
    return;
  }

  const statusOf = contactStatuses();
  const cards = shown.slice(0, state.trackLimit).map((r) => {
    const status = statusOf.get(contactKey(r.module, r.phoneKey));
    return `
      <div class="track-row">
        <div class="number-info">
          <div class="phone-number-text">${escapeHtml(r.phone)}</div>
          <div class="number-meta-row"><span>${r.module === 'user' ? 'User' : 'Agent'}</span>${status ? `<span class="st"><i class="dot ${status}"></i>${status}</span>` : '<span>Not in list</span>'}<span>${formatTapTime(when(r))}</span></div>
          <div class="number-meta-row">${contactChips(r.apps, true)}</div>
        </div>
        <div class="card-contact">${contactLinks(r.phone, r.module)}</div>
      </div>`;
  }).join('');
  const left = shown.length - state.trackLimit;
  container.innerHTML = `<div class="row-list">${cards}${left > 0 ? `<button type="button" class="btn show-more-btn" data-show-more="track">Show more (${left} left)</button>` : ''}</div>`;
}

/* ==========================================================================
   FOLLOW-UPS
   ========================================================================== */
const isFollowUpDue = (n) => Boolean(n.followUp) && n.followUp <= state.todayKey && !isFollowUpDone(n);
const isWaiting = (n) => Boolean(n.followUp) && n.followUp > state.todayKey;

function countWaiting(module) {
  if (isPastView()) return 0;
  return state.snapshot[`${module}Numbers`].filter((n) => n.status === 'pending' && isWaiting(n)).length;
}

function dayFromToday(days) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + days);
  return toDateKey(d);
}

function followLabel(key) {
  if (key === state.todayKey) return 'Today';
  if (key < state.todayKey) return `Overdue, ${formatShortDate(key)}`;
  return key === dayFromToday(1) ? 'Tomorrow' : formatShortDate(key);
}

function followChip(item, module) {
  const active = isFollowUpDue(item) || isWaiting(item);
  const cls = isFollowUpDue(item) ? 'due' : active ? 'set' : '';
  const label = active ? followLabel(item.followUp) : 'Follow-up';
  return `<button type="button" class="contact-chip follow-chip ${cls}" data-follow-id="${item.id}" data-follow-mod="${module}" aria-label="${active ? `Follow-up ${label}, change` : 'Set follow-up'} for ${escapeHtml(item.phone)}"><svg class="ic" aria-hidden="true"><use href="#i-clock"/></svg>${label}</button>`;
}

const follow = { onPick: null };

function openFollowSheet({ phone, current = null, onPick }) {
  follow.onPick = onPick;
  setText('follow-phone', phone);
  const input = document.getElementById('follow-date');
  input.min = dayFromToday(1);
  input.value = current && current > state.todayKey ? current : '';
  document.getElementById('follow-clear').classList.toggle('hidden', !current);
  document.getElementById('modal-follow').classList.remove('hidden');
}

function pickFollowDate(date) {
  document.getElementById('modal-follow').classList.add('hidden');
  const onPick = follow.onPick;
  follow.onPick = null;
  onPick?.(date);
}

function findNumber(module, id) {
  return state.snapshot[`${module}Numbers`].find((n) => n.id === id);
}

async function saveFollowUp(module, id, date) {
  const item = findNumber(module, id);
  if (!item) return;
  try {
    await db.editNumber({ module, id, phone: item.phone, followUp: date });
    await refreshAllData();
    showToast(date ? `Follow-up set: ${followLabel(date)}` : 'Follow-up removed', 'positive', {
      label: 'Undo',
      onClick: async () => {
        try {
          await db.editNumber({ module, id, phone: item.phone, followUp: item.followUp || null });
          await refreshAllData();
        } catch (err) {
          showToast(err.message, 'negative');
        }
      }
    });
  } catch (err) {
    showToast(err.message, 'negative');
  }
}

function openFollowFor(module, id) {
  if (isPastView()) return;
  const item = findNumber(module, id);
  if (!item) return;
  const open = isFollowUpDue(item) || isWaiting(item);
  openFollowSheet({ phone: item.phone, current: open ? item.followUp : null, onPick: (date) => saveFollowUp(module, id, date) });
}

const FOLLOW_ROWS = 3;

function renderFollowUps() {
  const card = document.getElementById('follow-card');
  const all = isPastView() ? [] : [...state.snapshot.userNumbers, ...state.snapshot.agentNumbers].filter((n) => isFollowUpDue(n) || isWaiting(n));
  all.sort((a, b) => a.followUp.localeCompare(b.followUp) || a.phone.localeCompare(b.phone));
  const due = all.filter(isFollowUpDue);
  state.followDue = due;
  card.classList.toggle('hidden', all.length === 0);
  if (all.length === 0) return;

  const overdue = due.filter((n) => n.followUp < state.todayKey).length;
  const parts = [];
  if (due.length - overdue) parts.push(`${due.length - overdue} today`);
  if (overdue) parts.push(`${overdue} overdue`);
  if (all.length - due.length) parts.push(`${all.length - due.length} coming up`);
  setText('follow-summary', parts.join(', '));
  document.getElementById('follow-call').classList.toggle('hidden', due.length === 0);
  setText('follow-call-text', `Call ${due.length}`);

  // Collapsed, the card only lists what needs doing now
  const shown = state.followExpanded ? all.slice(0, PAGE_SIZE) : due.slice(0, FOLLOW_ROWS);
  document.getElementById('follow-list').innerHTML = shown.map((n) => `
    <div class="track-row">
      <div class="number-info">
        <div class="phone-number-text">${escapeHtml(n.phone)}</div>
        <div class="number-meta-row"><span>${n.module === 'agent' ? 'Agent' : 'User'}</span>${followChip(n, n.module)}</div>
        ${n.notes ? `<div class="number-note">${escapeHtml(n.notes)}</div>` : ''}
      </div>
      <div class="card-contact">${contactLinks(n.phone, n.module)}</div>
    </div>`).join('');
  const more = document.getElementById('follow-more');
  more.classList.toggle('hidden', !state.followExpanded && shown.length === all.length);
  more.textContent = state.followExpanded ? 'Show less' : `Show all ${all.length}`;
}

function bindFollowEvents() {
  document.getElementById('main-content').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-follow-id]');
    if (chip) openFollowFor(chip.dataset.followMod, chip.dataset.followId);
  });
  document.querySelectorAll('[data-follow-days]').forEach((btn) => {
    btn.addEventListener('click', () => pickFollowDate(dayFromToday(Number(btn.dataset.followDays))));
  });
  document.getElementById('form-follow').addEventListener('submit', (e) => {
    e.preventDefault();
    const date = document.getElementById('follow-date').value;
    if (date > state.todayKey) pickFollowDate(date);
  });
  document.getElementById('follow-clear').addEventListener('click', () => pickFollowDate(null));
  document.getElementById('follow-call').addEventListener('click', () => {
    if (!isPastView()) startCalling(state.followDue, 'Follow-ups');
  });
  document.getElementById('follow-more').addEventListener('click', () => {
    state.followExpanded = !state.followExpanded;
    renderFollowUps();
  });
}

/* ==========================================================================
   READY MESSAGES (kept on this device, also saved in the JSON backup)
   ========================================================================== */
const TEMPLATES_KEY = 'leadtrack_templates';

function cleanTemplates(list) {
  return Array.isArray(list) ? list.filter((t) => typeof t === 'string').map((t) => t.trim().slice(0, 500)).filter(Boolean).slice(0, 3) : [];
}

const TEAM_URL = 'https://teamblackpanther.vercel.app/';
const CHAT_APPS = ['whatsapp', 'telegram'];

const SAMPLE_TEMPLATES = [
  'Namaste, kya abhi baat ho sakti hai?',
  'Aapko call kiya tha, par baat nahi ho payi. Kab call karun?',
  'Aapse baat karke achha laga. Koi sawaal ho to yahin message kar dijiye.'
];

/** Messages used to be one shared list; a list like that belongs to both apps */
function cleanTemplateSets(value) {
  return Object.fromEntries(CHAT_APPS.map((app) => [app, cleanTemplates(Array.isArray(value) ? value : value?.[app])]));
}

function getTemplateSets() {
  try {
    return cleanTemplateSets(JSON.parse(localStorage.getItem(TEMPLATES_KEY)));
  } catch {
    return cleanTemplateSets(null);
  }
}

const getTemplates = (app) => getTemplateSets()[app];
const hasTemplates = (sets) => CHAT_APPS.some((app) => sets[app].length > 0);

function renderTemplatesText() {
  const sets = getTemplateSets();
  setText('templates-text', hasTemplates(sets) ? `WhatsApp ${sets.whatsapp.length}, Telegram ${sets.telegram.length}` : 'None yet. Chats open empty.');
}

const templateEditor = { app: 'whatsapp', drafts: null };
const templateBoxes = () => [1, 2, 3].map((i) => document.getElementById(`template-${i}`));

/** Show one app's boxes; what was typed for the other app is kept until Save or Cancel */
function showTemplateApp(app) {
  templateEditor.app = app;
  templateBoxes().forEach((box, i) => {
    box.value = templateEditor.drafts[app][i] || '';
  });
  document.querySelectorAll('[data-tpl-app]').forEach((tab) => {
    const on = tab.dataset.tplApp === app;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-pressed', String(on));
  });
}

function keepTemplateDraft() {
  templateEditor.drafts[templateEditor.app] = templateBoxes().map((box) => box.value);
}

function openTemplates(app = 'whatsapp') {
  templateEditor.drafts = getTemplateSets();
  showTemplateApp(app);
  document.getElementById('modal-templates').classList.remove('hidden');
}

function openMessageSheet(app, module, phone) {
  templateEditor.app = app;
  setText('message-title', `${app === 'telegram' ? 'Telegram' : 'WhatsApp'}: choose a message`);
  const option = (text, href, cls = '') =>
    `<a class="message-option ${cls}" href="${href}" target="_blank" rel="noopener noreferrer" data-ready="1" data-contact="${app}" data-contact-mod="${module}" data-contact-phone="${escapeHtml(phone)}">${escapeHtml(text)}</a>`;
  document.getElementById('message-options').innerHTML =
    getTemplates(app).map((t) => option(t, chatLink(app, phone, t))).join('') + option('Open empty chat', chatLink(app, phone), 'empty');
  document.getElementById('modal-message').classList.remove('hidden');
}

function bindTemplateEvents() {
  document.getElementById('btn-templates').addEventListener('click', () => openTemplates());
  document.querySelectorAll('[data-tpl-app]').forEach((tab) => {
    tab.addEventListener('click', () => {
      keepTemplateDraft();
      showTemplateApp(tab.dataset.tplApp);
    });
  });
  // The link goes at the end of the box last typed in
  let lastBox = null;
  templateBoxes().forEach((box) => box.addEventListener('focus', () => { lastBox = box; }));
  document.getElementById('templates-link').addEventListener('click', () => {
    const box = lastBox || templateBoxes()[0];
    if (box.value.includes(TEAM_URL)) return;
    const text = box.value.trim();
    if (text.length + TEAM_URL.length + 1 > box.maxLength) {
      showToast('This message is too long for the link', 'pending');
      return;
    }
    box.value = text ? `${text}\n${TEAM_URL}` : TEAM_URL;
  });
  document.getElementById('btn-team-share').addEventListener('click', async () => {
    try {
      if (navigator.share) await navigator.share({ title: 'The Team Black Panther', url: TEAM_URL });
      else {
        await navigator.clipboard.writeText(TEAM_URL);
        showToast('Link copied', 'positive');
      }
    } catch (err) {
      // Closing the share sheet is not an error
      if (err.name !== 'AbortError') showToast(`Copy this link: ${TEAM_URL}`, 'pending');
    }
  });
  document.getElementById('templates-sample').addEventListener('click', () => {
    templateBoxes().forEach((box, i) => {
      if (!box.value.trim()) box.value = SAMPLE_TEMPLATES[i];
    });
  });
  document.getElementById('message-edit').addEventListener('click', () => {
    document.getElementById('modal-message').classList.add('hidden');
    openTemplates(templateEditor.app);
  });
  document.getElementById('form-templates').addEventListener('submit', (e) => {
    e.preventDefault();
    keepTemplateDraft();
    const sets = cleanTemplateSets(templateEditor.drafts);
    try {
      localStorage.setItem(TEMPLATES_KEY, JSON.stringify(sets));
    } catch {
      showToast('Could not save messages on this device', 'negative');
      return;
    }
    document.getElementById('modal-templates').classList.add('hidden');
    renderTemplatesText();
    showToast('Messages saved', 'positive');
  });
}

/* ==========================================================================
   AFTER A CALL: ask for the result when the user comes back to the app
   ========================================================================== */
const AFTER_CALL_KEY = 'leadtrack_after_call';
const AFTER_CALL_LIMIT = 60 * 60 * 1000;
const outcome = { module: '', id: '' };

function rememberCall(module, phone) {
  // Calling mode already has its own result buttons
  if (!document.getElementById('modal-call').classList.contains('hidden')) return;
  try {
    localStorage.setItem(AFTER_CALL_KEY, JSON.stringify({ module, phone, at: Date.now() }));
  } catch {
    /* storage full: just skip the question */
  }
}

function askAfterCall() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(AFTER_CALL_KEY));
  } catch {
    /* unreadable: treated as nothing to ask */
  }
  if (!saved) return;
  localStorage.removeItem(AFTER_CALL_KEY);
  if (Date.now() - saved.at > AFTER_CALL_LIMIT || isPastView() || !state.snapshot) return;
  if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
  const key = normalizePhoneKey(saved.phone);
  const item = state.snapshot[`${saved.module}Numbers`]?.find((n) => n.phoneKey === key);
  if (!item) return;
  outcome.module = saved.module;
  outcome.id = item.id;
  setText('outcome-phone', item.phone);
  document.getElementById('outcome-note').value = item.notes || '';
  document.getElementById('modal-outcome').classList.remove('hidden');
}

async function saveOutcome(result) {
  const { module, id } = outcome;
  const item = findNumber(module, id);
  document.getElementById('modal-outcome').classList.add('hidden');
  if (!item) return;
  const notes = document.getElementById('outcome-note').value.trim();
  try {
    if (result === 'later') {
      if (notes !== (item.notes || '')) {
        await db.editNumber({ module, id, phone: item.phone, notes });
        await refreshAllData();
      }
      openFollowFor(module, id);
      return;
    }
    await db.editNumber({ module, id, phone: item.phone, status: result, notes, followUp: null });
    await refreshAllData();
    showToast(`${item.phone}: ${result.toUpperCase()}`, result, {
      label: 'Undo',
      onClick: async () => {
        try {
          await db.editNumber({ module, id, phone: item.phone, status: item.status, notes: item.notes || '', followUp: item.followUp || null });
          await refreshAllData();
        } catch (err) {
          showToast(err.message, 'negative');
        }
      }
    });
  } catch (err) {
    showToast(err.message, 'negative');
  }
}

function bindOutcomeEvents() {
  document.querySelectorAll('[data-outcome]').forEach((btn) => {
    btn.addEventListener('click', () => saveOutcome(btn.dataset.outcome));
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) askAfterCall();
  });
}

/* ==========================================================================
   SWIPE A ROW: right = Positive, left = Negative (touch only)
   ========================================================================== */
const SWIPE_LIMIT = 88;
const SWIPE_TIP_KEY = 'leadtrack_swipe_tip';

function bindSwipeEvents() {
  document.body.classList.toggle('swipe-known', localStorage.getItem(SWIPE_TIP_KEY) === '1');
  const main = document.getElementById('main-content');
  let swipe = null;
  let swallowUntil = 0;

  const reset = (card, dx) => {
    card.style.transform = '';
    const clear = () => card.classList.remove('swiping', 'armed');
    play(card, [{ transform: `translateX(${dx}px)` }, { transform: 'none' }], 320).then(clear);
  };

  main.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || !e.isPrimary || isPastView() || swipe) return;
    // The screen edges belong to the phone's own back gesture
    if (e.clientX < 22 || e.clientX > window.innerWidth - 22) return;
    const card = e.target.closest('.number-card');
    if (!card || e.target.closest('input')) return;
    swipe = { card, id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, on: false };
  });

  main.addEventListener('pointermove', (e) => {
    if (!swipe || e.pointerId !== swipe.id) return;
    const dx = e.clientX - swipe.x;
    const dy = e.clientY - swipe.y;
    if (!swipe.on) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
        swipe = null;
        return;
      }
      if (Math.abs(dx) < 12 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      swipe.on = true;
      swipe.card.setPointerCapture(e.pointerId);
      swipe.card.classList.add('swiping');
    }
    // Past the limit it gets heavier, so it feels like it has caught
    const over = Math.max(0, Math.abs(dx) - SWIPE_LIMIT);
    swipe.dx = Math.sign(dx) * (Math.abs(dx) - over * 0.6);
    swipe.armed = Math.abs(dx) >= SWIPE_LIMIT;
    swipe.card.classList.toggle('armed', swipe.armed);
    swipe.card.style.transform = `translate3d(${swipe.dx}px, 0, 0)`;
  });

  const finish = async (e, cancelled) => {
    if (!swipe || e.pointerId !== swipe.id) return;
    const { card, dx, on, armed } = swipe;
    swipe = null;
    if (!on) return;
    swallowUntil = Date.now() + 80;
    const status = dx > 0 ? 'positive' : 'negative';
    if (cancelled || !armed || card.dataset.status === status) {
      reset(card, dx);
      if (armed && !cancelled) showToast(`Already ${status.toUpperCase()}`, status);
      return;
    }
    localStorage.setItem(SWIPE_TIP_KEY, '1');
    document.body.classList.add('swipe-known');
    const module = card.closest('#user-list-container') ? 'user' : 'agent';
    const away = Math.sign(dx) * window.innerWidth;
    card.style.transform = `translate3d(${away}px, 0, 0)`;
    const gone = play(card, [{ transform: `translateX(${dx}px)` }, { transform: `translateX(${away}px)` }], 220, { easing: 'ease-in' });
    try {
      await changeStatusWithUndo(module, [card.dataset.numberId], status, gone);
    } catch (err) {
      console.error('Swipe error:', err);
      reset(card, away);
      showToast(err.message, 'negative');
    }
  };
  main.addEventListener('pointerup', (e) => finish(e, false));
  main.addEventListener('pointercancel', (e) => finish(e, true));
  main.addEventListener('click', (e) => {
    if (Date.now() > swallowUntil) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
}

/* ==========================================================================
   INSTALL: one tap where the browser allows it, otherwise the steps for this phone
   ========================================================================== */
const INSTALL_LATER_KEY = 'leadtrack_install_later';
const INSTALL_LATER_DAYS = 14;

const isInstalled = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function installPlatform() {
  const ua = navigator.userAgent;
  // iPads call themselves Macs, but only they have a touch screen
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (/; wv\)|FBAN|FBAV|Instagram|Telegram/i.test(ua)) return 'in-app';
  if (ios) return 'ios';
  return /Android/.test(ua) ? 'android' : 'desktop';
}

function renderInstall() {
  const ready = Boolean(window.installPrompt);
  const offer = !isInstalled() && (ready || installPlatform() !== 'desktop');
  let later = 0;
  try {
    later = Number(localStorage.getItem(INSTALL_LATER_KEY)) || 0;
  } catch {
    /* storage blocked: show the banner */
  }
  const waiting = Date.now() - later < INSTALL_LATER_DAYS * 86400000;
  document.getElementById('install-banner').classList.toggle('hidden', !offer || waiting);
  document.getElementById('install-tool').classList.toggle('hidden', !offer || !waiting);
}

function showInstallSteps() {
  const platform = installPlatform();
  const browser = platform === 'in-app' ? 'Chrome, or Safari on iPhone' : '';
  const steps = {
    ios: ['Tap the <b>Share</b> button of the browser', 'Choose <b>Add to Home Screen</b>', 'Tap <b>Add</b>'],
    'in-app': [`Open the menu of this window and choose to open the page in ${browser}`, 'Tap <b>Install</b> there'],
    android: ['Tap the browser menu <b>⋮</b>', 'Choose <b>Install app</b> or <b>Add to Home screen</b>', 'Tap <b>Install</b>'],
    desktop: ['Open this page in Chrome or Edge', 'Click the install icon in the address bar']
  }[platform];
  document.getElementById('install-steps').innerHTML = steps.map((s) => `<li>${s}</li>`).join('');
  setText('install-note', platform === 'ios' || platform === 'in-app'
    ? 'The installed app may start with empty lists. If you have numbers here, tap Back up first, then Restore that file in the installed app.'
    : '');
  document.getElementById('modal-install').classList.remove('hidden');
}

async function installApp() {
  const prompt = window.installPrompt;
  if (!prompt) {
    showInstallSteps();
    return;
  }
  // The browser allows each offer to be used once
  window.installPrompt = null;
  try {
    await prompt.prompt();
    await prompt.userChoice;
  } catch (err) {
    console.error('Install error:', err);
    showInstallSteps();
  }
  renderInstall();
}

function bindInstallEvents() {
  document.querySelectorAll('[data-install]').forEach((btn) => btn.addEventListener('click', installApp));
  document.getElementById('install-dismiss').addEventListener('click', () => {
    try {
      localStorage.setItem(INSTALL_LATER_KEY, String(Date.now()));
    } catch {
      /* storage blocked: hidden until the next visit */
    }
    renderInstall();
  });
  window.addEventListener('install-ready', renderInstall);
  window.addEventListener('appinstalled', () => {
    window.installPrompt = null;
    document.getElementById('install-banner').classList.add('hidden');
    document.getElementById('install-tool').classList.add('hidden');
    showToast('App installed', 'positive');
  });
  renderInstall();
}

function bindTrackEvents() {
  document.addEventListener('click', (e) => {
    const link = e.target.closest('[data-contact]');
    if (!link) return;
    if (link.dataset.contact !== 'call' && !link.dataset.ready && getTemplates(link.dataset.contact).length) {
      e.preventDefault();
      openMessageSheet(link.dataset.contact, link.dataset.contactMod, link.dataset.contactPhone);
      return;
    }
    if (link.dataset.contact === 'call') rememberCall(link.dataset.contactMod, link.dataset.contactPhone);
    if (link.dataset.ready) document.getElementById('modal-message').classList.add('hidden');
    recordContact(link);
  });
  const bindTabs = (attr, key) => {
    const tabs = document.querySelectorAll(`[data-track-${attr}]`);
    tabs.forEach((tab) => tab.addEventListener('click', () => {
      state[key] = tab.getAttribute(`data-track-${attr}`);
      state.trackLimit = PAGE_SIZE;
      tabs.forEach((t) => {
        t.classList.toggle('active', t === tab);
        t.setAttribute('aria-pressed', String(t === tab));
      });
      renderTrack();
      replay(document.getElementById('track-list'), 'enter');
    }));
  };
  bindTabs('period', 'trackPeriod');
  bindTabs('type', 'trackType');
}

/** wa.me and t.me need a country code; bare 10-digit numbers are treated as Indian (+91) */
function toWhatsAppNumber(phone) {
  const digits = String(phone || '').replace(/\D/g, '').replace(/^0+/, '');
  if (digits.length === 10) return `91${digits}`;
  return digits.length > 10 ? digits : '';
}

/* ==========================================================================
   NAVIGATION & EVENTS
   ========================================================================== */
function switchView(viewName) {
  state.currentView = viewName;

  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });

  document.querySelectorAll('[data-nav]').forEach((btn) => {
    const on = btn.dataset.nav === viewName;
    btn.classList.toggle('active', on);
    if (on) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  window.scrollTo(0, 0);
}

function bindEventListeners() {
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.nav));
  });

  syncThemeSwitch();
  document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    localStorage.setItem('leadtrack_theme', next);
    const apply = () => {
      html.setAttribute('data-theme', next);
      syncThemeSwitch();
      document.querySelector('meta[name="theme-color"]').content = next === 'dark' ? '#0a0907' : '#f6f3ea';
    };
    if (!document.startViewTransition || !canAnimate()) {
      apply();
      return;
    }
    // New theme spreads out from the button
    const box = document.getElementById('btn-theme-toggle').getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const transition = document.startViewTransition(apply);
    transition.ready
      .then(() => html.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 450, easing: 'ease-in-out', pseudoElement: '::view-transition-new(root)' }
      ))
      .catch(() => {});
    transition.finished.catch(() => {});
  });

  const trend = document.getElementById('trend-chart');
  if (trend) {
    const colKey = (e) => e.target.closest('[data-trend-date]')?.dataset.trendDate;
    trend.addEventListener('pointerover', (e) => setTrendCaption(colKey(e)));
    trend.addEventListener('pointerleave', () => setTrendCaption(null));
    trend.addEventListener('focusin', (e) => setTrendCaption(colKey(e)));
    trend.addEventListener('focusout', () => setTrendCaption(null));
    trend.addEventListener('click', async (e) => {
      const key = colKey(e);
      if (!key) return;
      state.selectedDateKey = key;
      await refreshAllData();
      trend.querySelector(`[data-trend-date="${key}"]`)?.focus();
    });
  }

  // Top Header & Hero Quick Buttons
  document.getElementById('header-btn-scan')?.addEventListener('click', () => {
    openOCRModal(state.currentView === 'agent' ? 'agent' : 'user');
  });

  document.getElementById('hero-btn-log-number')?.addEventListener('click', () => {
    openManualModal('user');
  });

  document.getElementById('nav-add')?.addEventListener('click', () => {
    openManualModal(state.currentView === 'agent' ? 'agent' : 'user');
  });

  document.getElementById('quick-btn-user-ocr')?.addEventListener('click', () => openOCRModal('user'));
  document.getElementById('quick-btn-agent-ocr')?.addEventListener('click', () => openOCRModal('agent'));

  // Date Stepper Controls (< | Date | Jump to Today | >)
  document.getElementById('btn-prev-day')?.addEventListener('click', async () => {
    const idx = state.last30Days.indexOf(state.selectedDateKey);
    if (idx > 0) {
      state.selectedDateKey = state.last30Days[idx - 1];
      await refreshAllData();
    }
  });

  document.getElementById('btn-next-day')?.addEventListener('click', async () => {
    const idx = state.last30Days.indexOf(state.selectedDateKey);
    if (idx !== -1 && idx < state.last30Days.length - 1) {
      state.selectedDateKey = state.last30Days[idx + 1];
      await refreshAllData();
    }
  });

  document.getElementById('global-date-select')?.addEventListener('change', async (e) => {
    state.selectedDateKey = e.target.value;
    await refreshAllData();
  });

  document.querySelectorAll('[data-goto-module]').forEach((el) => {
    el.addEventListener('click', () => switchView(el.dataset.gotoModule));
  });

  ['user', 'agent'].forEach((mod) => {
    document.getElementById(`btn-${mod}-import-ocr`)?.addEventListener('click', () => openOCRModal(mod));
    document.getElementById(`btn-${mod}-add-manual`)?.addEventListener('click', () => openManualModal(mod));
    document.getElementById(`btn-${mod}-export-csv`)?.addEventListener('click', () => exportSectionCSV(mod));

    document.querySelectorAll(`[data-${mod}-tab]`).forEach((tab) => {
      tab.addEventListener('click', () => {
        if (mod === 'user') state.userTab = tab.dataset.userTab;
        else state.agentTab = tab.dataset.agentTab;
        state[`${mod}Limit`] = PAGE_SIZE;
        syncTabs(mod);
        renderSection(mod);
      });
    });

    document.getElementById(`${mod}-search-input`)?.addEventListener('input', (e) => {
      if (mod === 'user') state.userSearch = e.target.value;
      else state.agentSearch = e.target.value;
      state[`${mod}Limit`] = PAGE_SIZE;
      renderSection(mod);
    });

    document.getElementById(`${mod}-select-all`)?.addEventListener('change', (e) => {
      const { tabFiltered } = getFilteredNumbers(mod);
      const set = mod === 'user' ? state.userSelectedIds : state.agentSelectedIds;
      if (e.target.checked) tabFiltered.forEach((n) => set.add(n.id));
      else tabFiltered.forEach((n) => set.delete(n.id));
      renderSection(mod);
    });

    document.querySelectorAll(`[data-${mod}-bulk]`).forEach((btn) => {
      btn.addEventListener('click', () => handleBulkAction(mod, btn.dataset[`${mod}Bulk`]));
    });
  });

  document.getElementById('main-content')?.addEventListener('click', async (e) => {
    const statusBtn = e.target.closest('[data-status-btn]');
    if (statusBtn) {
      const id = statusBtn.dataset.id;
      const mod = statusBtn.dataset.mod;
      const newStatus = statusBtn.dataset.statusBtn;
      await changeStatusWithUndo(mod, [id], newStatus, flowStatus(statusBtn));
      return;
    }

    const groupBtn = e.target.closest('[data-collapse]');
    if (groupBtn) {
      toggleGroup(groupBtn.dataset.collapse);
      return;
    }

    const emptyBtn = e.target.closest('[data-empty-scan], [data-empty-add]');
    if (emptyBtn) {
      if (emptyBtn.dataset.emptyScan) openOCRModal(emptyBtn.dataset.emptyScan);
      else openManualModal(emptyBtn.dataset.emptyAdd);
      return;
    }

    const moreBtn = e.target.closest('[data-show-more]');
    if (moreBtn) {
      state[`${moreBtn.dataset.showMore}Limit`] += PAGE_SIZE;
      if (moreBtn.dataset.showMore === 'track') renderTrack();
      else renderSection(moreBtn.dataset.showMore);
      return;
    }

    const editBtn = e.target.closest('[data-edit-id]');
    if (editBtn) {
      openEditNumberModal(editBtn.dataset.editMod, editBtn.dataset.editId);
      return;
    }

    const delBtn = e.target.closest('[data-delete-id]');
    if (delBtn) {
      await deleteWithUndo(delBtn.dataset.deleteMod, [delBtn.dataset.deleteId]);
    }
  });

  document.getElementById('main-content')?.addEventListener('change', (e) => {
    const cb = e.target.closest('[data-select-id]');
    if (!cb) return;
    const mod = cb.dataset.selectMod;
    const set = mod === 'user' ? state.userSelectedIds : state.agentSelectedIds;
    if (cb.checked) set.add(cb.dataset.selectId);
    else set.delete(cb.dataset.selectId);
    renderSection(mod);
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeModal)?.classList.add('hidden');
    });
  });

  // Close modal on backdrop click or Escape key
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop && !backdrop.classList.contains('full')) backdrop.classList.add('hidden');
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const top = [...document.querySelectorAll('.modal-backdrop:not(.hidden)')].pop();
      if (top?.id === 'modal-call') callStep(0);
      top?.classList.add('hidden');
    }
  });

  document.querySelectorAll('[data-pick-ocr]').forEach((b) => b.addEventListener('click', () => pickModule('ocr', b.dataset.pickOcr)));
  document.querySelectorAll('[data-pick-manual]').forEach((b) => b.addEventListener('click', () => pickModule('manual', b.dataset.pickManual)));

  document.getElementById('past-banner-today')?.addEventListener('click', async () => {
    state.selectedDateKey = state.todayKey;
    await refreshAllData();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && toDateKey(new Date()) !== state.todayKey) refreshAllData();
  });

  document.getElementById('btn-backup')?.addEventListener('click', () => {
    document.getElementById('modal-backup').classList.remove('hidden');
  });
  document.querySelectorAll('[data-backup-format]').forEach((btn) => {
    btn.addEventListener('click', () => downloadBackup(btn.dataset.backupFormat));
  });
  const restoreInput = document.getElementById('restore-file-input');
  document.getElementById('btn-restore')?.addEventListener('click', () => restoreInput?.click());
  restoreInput?.addEventListener('change', async () => {
    const file = restoreInput.files[0];
    if (file) await restoreBackup(file);
    restoreInput.value = '';
  });

  bindInstallEvents();
  bindTrackEvents();
  bindTargetEvents();
  bindSwipeEvents();
  bindFollowEvents();
  bindTemplateEvents();
  bindOutcomeEvents();
  bindCallModeEvents();
  bindOCRModalEvents();
  bindManualModalEvents();
  bindEditModalEvents();
}

function syncThemeSwitch() {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  document.getElementById('btn-theme-toggle')?.setAttribute('aria-checked', String(dark));
}

function syncTabs(mod) {
  const active = mod === 'user' ? state.userTab : state.agentTab;
  document.querySelectorAll(`[data-${mod}-tab]`).forEach((btn) => {
    btn.classList.toggle('active', btn.dataset[`${mod}Tab`] === active);
  });
}

async function handleBulkAction(module, action) {
  const selectedSet = module === 'user' ? state.userSelectedIds : state.agentSelectedIds;
  const ids = Array.from(selectedSet);
  if (ids.length === 0) {
    showToast('Select numbers first', 'pending');
    return;
  }

  if (action === 'positive' || action === 'negative' || action === 'pending') {
    selectedSet.clear();
    await changeStatusWithUndo(module, ids, action);
  } else if (action === 'delete') {
    selectedSet.clear();
    await deleteWithUndo(module, ids);
  }
}

async function changeStatusWithUndo(module, ids, newStatus, animation = null) {
  if (isPastView()) return;
  const idSet = new Set(ids);
  const previous = { pending: [], positive: [], negative: [] };
  state.snapshot[`${module}Numbers`].forEach((n) => {
    if (idSet.has(n.id) && n.status !== newStatus) previous[n.status].push(n.id);
  });
  const changed = Object.values(previous).flat();
  if (changed.length === 0) {
    await refreshAllData();
    showToast(`Already ${newStatus.toUpperCase()}`, newStatus);
    return;
  }

  // Saved at once; only the redraw waits for the animation
  await db.updateNumbersStatus({ module, numberIds: changed, newStatus });
  await animation;
  await refreshAllData();
  showToast(`Moved ${changed.length} number(s) to ${newStatus.toUpperCase()}`, newStatus, {
    label: 'Undo',
    onClick: async () => {
      for (const [status, list] of Object.entries(previous)) {
        if (list.length) await db.updateNumbersStatus({ module, numberIds: list, newStatus: status });
      }
      await refreshAllData();
      showToast('Status change undone', 'positive');
    }
  });
}

async function deleteWithUndo(module, ids) {
  if (isPastView()) return;
  const records = await db.deleteNumbers({ module, numberIds: ids });
  await refreshAllData();
  showToast(`Deleted ${records.length} number(s)`, 'negative', {
    label: 'Undo',
    onClick: async () => {
      const restored = await db.restoreNumbers({ module, records });
      await refreshAllData();
      showToast(`Restored ${restored} number(s)`, 'positive');
    }
  });
}

function showImportToast(verb, added, duplicates, invalid = 0) {
  const parts = [`${verb} ${added} number(s)`];
  if (duplicates) parts.push(`${duplicates} duplicate skipped`);
  if (invalid) parts.push(`${invalid} invalid skipped`);
  showToast(parts.join(' · '), added ? 'positive' : 'pending');
}

/* ==========================================================================
   MODALS: OCR, MANUAL, EDIT
   ========================================================================== */
function openOCRModal(module) {
  state.ocrLatestFiles = [];
  pickModule('ocr', module);
  document.getElementById('ocr-progress-box').classList.add('hidden');
  document.getElementById('ocr-results-panel').classList.add('hidden');
  document.getElementById('ocr-extracted-textarea').value = '';
  document.getElementById('btn-confirm-ocr-import').disabled = true;
  document.getElementById('ocr-file-input').value = '';
  document.getElementById('modal-ocr-import').classList.remove('hidden');
}

function bindOCRModalEvents() {
  const fileInput = document.getElementById('ocr-file-input');
  const textarea = document.getElementById('ocr-extracted-textarea');
  const confirmBtn = document.getElementById('btn-confirm-ocr-import');

  document.getElementById('btn-trigger-file-input')?.addEventListener('click', () => {
    fileInput.click();
  });

  fileInput?.addEventListener('change', async (e) => {
    if (!e.target.files || e.target.files.length === 0) return;
    const files = Array.from(e.target.files);
    const progressBox = document.getElementById('ocr-progress-box');
    const stageEl = document.getElementById('ocr-progress-stage');
    const pctEl = document.getElementById('ocr-progress-pct');
    const fillEl = document.getElementById('ocr-progress-fill');
    const resultsPanel = document.getElementById('ocr-results-panel');

    progressBox.classList.remove('hidden');
    resultsPanel.classList.add('hidden');
    const dropzone = document.getElementById('ocr-dropzone');
    dropzone.classList.add('scanning');

    let ocrOutcome;
    try {
      ocrOutcome = await processScreenshotsOCR(files, (prog) => {
        stageEl.textContent = prog.stage;
        pctEl.textContent = `${prog.percent}%`;
        fillEl.style.width = `${prog.percent}%`;
      });
    } catch (err) {
      console.error('OCR error:', err);
      progressBox.classList.add('hidden');
      fileInput.value = '';
      showToast('Could not read that image. Try another screenshot.', 'negative');
      return;
    } finally {
      dropzone.classList.remove('scanning');
    }

    state.ocrLatestFiles = files.map((f) => f.name);
    textarea.value = ocrOutcome.extractedNumbers.map((n) => n.phone).join('\n');
    setText('ocr-extracted-count', ocrOutcome.extractedNumbers.length);
    resultsPanel.classList.remove('hidden');
    document.getElementById('ocr-hint').textContent = ocrOutcome.extractedNumbers.length === 0
      ? 'No numbers found. Try a clearer screenshot, or type them here.'
      : ocrOutcome.usedFallbackEngine
        ? 'Scanned without internet, so some digits may be wrong. Check each number before saving.'
        : 'Check the numbers before saving. You can edit them here.';
    confirmBtn.disabled = ocrOutcome.extractedNumbers.length === 0;
  });

  textarea?.addEventListener('input', () => {
    const parsed = extractPhoneNumbersFromText(textarea.value);
    setText('ocr-extracted-count', parsed.length);
    confirmBtn.disabled = parsed.length === 0;
  });

  confirmBtn?.addEventListener('click', async () => {
    const extracted = extractPhoneNumbersFromText(textarea.value);
    if (extracted.length === 0) return;

    const result = await db.importNumbers({
      module: state.ocrModalModule,
      rawNumbers: extracted.map((item) => ({
        phone: item.phone,
        sourceFile: state.ocrLatestFiles[0] || 'Screenshot'
      })),
      sourceType: 'ocr',
      sourceFiles: state.ocrLatestFiles
    });

    document.getElementById('modal-ocr-import').classList.add('hidden');
    state.selectedDateKey = state.todayKey;
    switchView(state.ocrModalModule);
    await refreshAllData();
    showImportToast('Imported', result.addedRecords.length, result.duplicateNumbers.length);
  });
}

/** Choose which list an add/scan dialog saves into */
function pickModule(dialog, module) {
  if (dialog === 'ocr') state.ocrModalModule = module;
  else document.getElementById('manual-module-input').value = module;
  document.querySelectorAll(`[data-pick-${dialog}]`).forEach((btn) => {
    const on = btn.dataset[dialog === 'ocr' ? 'pickOcr' : 'pickManual'] === module;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
}

function openManualModal(module) {
  pickModule('manual', module);
  document.getElementById('manual-numbers-textarea').value = '';
  document.getElementById('modal-manual-entry').classList.remove('hidden');
  document.getElementById('manual-numbers-textarea').focus();
}

function bindManualModalEvents() {
  document.getElementById('form-manual-entry')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const module = document.getElementById('manual-module-input').value;
    const rawInput = document.getElementById('manual-numbers-textarea').value;
    const lines = rawInput
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      // Several numbers pasted on one line become separate entries
      .flatMap((line) => {
        const found = extractPhoneNumbersFromText(line);
        return found.length > 1 ? found.map((n) => n.phone) : [line];
      });

    if (lines.length === 0) return;

    const res = await db.importNumbers({
      module,
      rawNumbers: lines,
      sourceType: 'manual'
    });

    document.getElementById('modal-manual-entry').classList.add('hidden');
    state.selectedDateKey = state.todayKey;
    await refreshAllData();
    const added = res.addedRecords.length;
    const dupes = res.duplicateNumbers.length;
    showImportToast('Added', added, dupes, lines.length - added - dupes);
  });
}

async function openEditNumberModal(module, numberId) {
  const storeName = module === 'user' ? 'user_numbers' : 'agent_numbers';
  const list = await db.getAll(storeName);
  const record = list.find((r) => r.id === numberId);
  if (!record) return;

  document.getElementById('edit-number-id').value = record.id;
  document.getElementById('edit-number-module').value = module;
  document.getElementById('edit-phone-input').value = record.phone;
  document.getElementById('edit-status-select').value = record.status;
  document.getElementById('edit-notes-input').value = record.notes || '';
  document.getElementById('modal-edit-number').classList.remove('hidden');
}

function bindEditModalEvents() {
  document.getElementById('form-edit-number')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('edit-number-id').value;
    const module = document.getElementById('edit-number-module').value;
    const phone = document.getElementById('edit-phone-input').value;
    const status = document.getElementById('edit-status-select').value;
    const notes = document.getElementById('edit-notes-input').value.trim();

    try {
      await db.editNumber({ module, id, phone, status, notes });
      document.getElementById('modal-edit-number').classList.add('hidden');
      await refreshAllData();
      showToast('Updated', status);
    } catch (err) {
      showToast(err.message, 'negative');
    }
  });
}

function exportSectionCSV(module) {
  const { tabFiltered } = getFilteredNumbers(module);
  const headers = [
    { key: 'phone', label: 'Mobile Number' },
    { key: 'status', label: 'Status' },
    { key: 'importDateKey', label: 'Date' },
    { key: 'notes', label: 'Notes' },
    { key: 'followUp', label: 'Follow-up' }
  ];
  const rows = tabFiltered.map((n) => ({ ...n, followUp: isFollowUpDone(n) ? '' : n.followUp }));
  exportRecordsToCSV(`${module}_numbers_${state.selectedDateKey}.csv`, headers, rows);
  showToast(`Exported ${tabFiltered.length} number(s)`, 'positive');
}

/* ==========================================================================
   CALLING MODE: work through pending numbers one at a time, oldest first
   ========================================================================== */
const call = { title: 'Users', queue: [], index: 0, results: new Map(), notes: new Map(), busy: false };

function openCallMode(module) {
  if (isPastView() || !state.snapshot) return;
  const due = (n) => (isFollowUpDue(n) ? 0 : 1);
  startCalling(
    state.snapshot[`${module}Numbers`]
      .filter((n) => n.status === 'pending' && !isWaiting(n))
      .sort((a, b) => due(a) - due(b) || a.importedAt.localeCompare(b.importedAt)),
    module === 'user' ? 'Users' : 'Agents'
  );
}

function startCalling(queue, title) {
  call.queue = queue;
  call.title = title;
  if (call.queue.length === 0) return;
  call.index = 0;
  call.results = new Map();
  call.statuses = new Map();
  call.notes = new Map(call.queue.map((n) => [n.id, n.notes || '']));
  document.getElementById('modal-call').classList.remove('hidden');
  renderCall();
}

function renderCall() {
  const total = call.queue.length;
  const finished = call.index >= total;
  document.getElementById('call-body').classList.toggle('hidden', finished);
  document.getElementById('call-done').classList.toggle('hidden', !finished);
  document.getElementById('call-progress-fill').style.width = `${(call.index / total) * 100}%`;
  setText('call-title', finished ? 'Finished' : `${call.title}: ${call.index + 1} of ${total}`);

  if (finished) {
    const values = [...call.results.values()];
    const positive = values.filter((v) => v === 'positive').length;
    const negative = values.filter((v) => v === 'negative').length;
    setText('call-done-title', 'Queue finished');
    celebrate();
    const later = values.filter((v) => v === 'later').length;
    setText('call-done-text', `${positive} positive, ${negative} negative, ${later ? `${later} for later, ` : ''}${total - positive - negative - later} skipped`);
    return;
  }

  const item = call.queue[call.index];
  const marked = call.results.get(item.id);
  setText('call-meta', marked === 'later' ? 'Set for later' : marked ? `Marked ${marked}` : isFollowUpDue(item) ? `Follow-up: ${followLabel(item.followUp)}` : `Added ${formatShortDate(item.importDateKey)}`);
  setText('call-number', item.phone);
  document.getElementById('call-link').href = `tel:${String(item.phone).replace(/[^\d+]/g, '')}`;
  for (const [id, type] of [['call-link', 'call'], ['call-wa', 'whatsapp'], ['call-tg', 'telegram']]) {
    Object.assign(document.getElementById(id).dataset, { contact: type, contactMod: item.module, contactPhone: item.phone });
  }
  for (const [id, app] of [['call-wa', 'whatsapp'], ['call-tg', 'telegram']]) {
    const link = document.getElementById(id);
    const href = chatLink(app, item.phone);
    link.classList.toggle('hidden', !href);
    link.href = href || '#';
  }
  document.getElementById('call-note').value = call.notes.get(item.id);
  document.getElementById('call-back').disabled = call.index === 0;
}

/** Tick draws itself and a few dots burst out, once per finished queue */
function celebrate() {
  const mark = document.getElementById('done-mark');
  mark.querySelectorAll('i').forEach((dot) => dot.remove());
  if (!canAnimate()) return;
  replay(mark, 'go');
  const colors = ['var(--positive)', 'var(--pending)', 'var(--primary)'];
  for (let i = 0; i < 14; i++) {
    const dot = document.createElement('i');
    const angle = (i / 14) * Math.PI * 2;
    const reach = i % 2 ? 92 : 120;
    dot.style.background = colors[i % 3];
    mark.appendChild(dot);
    dot.animate(
      [
        { transform: 'translate(0, 0) scale(0)', opacity: 0 },
        { transform: `translate(${Math.cos(angle) * 60}px, ${Math.sin(angle) * 60}px) scale(1)`, opacity: 1, offset: 0.35 },
        { transform: `translate(${Math.cos(angle) * reach}px, ${Math.sin(angle) * reach}px) scale(0)`, opacity: 0 }
      ],
      { duration: 900, delay: 350, easing: 'ease-out', fill: 'both' }
    );
    setTimeout(() => dot.remove(), 1400);
  }
}

/** Save the note (and result, if given) for the current number, then move by `step` */
async function callStep(step, result = null, followUp = undefined) {
  if (call.busy || call.index >= call.queue.length) return;
  call.busy = true;
  try {
    const item = call.queue[call.index];
    const notes = document.getElementById('call-note').value.trim();
    if (result || notes !== call.notes.get(item.id)) {
      const earlier = call.statuses.get(item.id) || item.status;
      const status = result && result !== 'later' ? result : earlier;
      // A result finishes the old follow-up; "Later" sets a new one
      await db.editNumber({ module: item.module, id: item.id, phone: item.phone, status, notes, followUp: result ? followUp || null : undefined });
      call.statuses.set(item.id, status);
      call.notes.set(item.id, notes);
      if (result) call.results.set(item.id, result);
      await refreshAllData();
    }
    if (step === 0) {
      renderCall();
      return;
    }
    // Positive leaves to the right, everything else in the direction of travel
    const who = document.getElementById('call-who');
    const out = result === 'positive' || step < 0 ? 1 : -1;
    await play(who, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateX(${out * 70}px)` }], 150, { easing: 'ease-in' });
    call.index = Math.max(0, call.index + step);
    renderCall();
    play(who, [{ opacity: 0, transform: `translateX(${out * -50}px)` }, { opacity: 1, transform: 'none' }], 260);
  } catch (err) {
    console.error('Calling mode error:', err);
    showToast(err.message, 'negative');
  } finally {
    call.busy = false;
  }
}

function bindCallModeEvents() {
  document.querySelectorAll('[data-call-mode]').forEach((btn) => {
    btn.addEventListener('click', () => openCallMode(btn.dataset.callMode));
  });
  document.querySelectorAll('[data-call-result]').forEach((btn) => {
    btn.addEventListener('click', () => callStep(1, btn.dataset.callResult));
  });
  document.getElementById('call-later')?.addEventListener('click', () => {
    const item = call.queue[call.index];
    if (item) openFollowSheet({ phone: item.phone, onPick: (date) => callStep(1, 'later', date) });
  });
  document.getElementById('call-skip')?.addEventListener('click', () => callStep(1));
  document.getElementById('call-back')?.addEventListener('click', () => callStep(-1));
  // Closing keeps a note that was typed but not yet saved
  document.querySelectorAll('[data-close-modal="modal-call"]').forEach((btn) => {
    btn.addEventListener('click', () => callStep(0));
  });
}

/* ==========================================================================
   BACKUP & RESTORE
   ========================================================================== */
function renderLastBackup() {
  const last = localStorage.getItem('leadtrack_last_backup');
  const total = state.snapshot ? state.snapshot.userNumbers.length + state.snapshot.agentNumbers.length : 0;
  const stale = !last || Date.now() - new Date(last).getTime() > 7 * 24 * 60 * 60 * 1000;
  document.getElementById('last-backup-text')?.classList.toggle('backup-due', stale && total > 0);
  setText('last-backup-text', last ? `Last backup: ${new Date(last).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}` : 'No backup yet');
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function downloadBackup(format) {
  try {
    const backup = await db.exportBackup();
    backup.templates = getTemplateSets();
    backup.target = getTarget();
    const { stores } = backup;
    const count = stores.user_numbers.length + stores.agent_numbers.length;
    document.getElementById('modal-backup').classList.add('hidden');
    if (count === 0) {
      showToast('No numbers to back up yet', 'pending');
      return;
    }

    const name = `leadtrack_backup_${toDateKey(new Date())}`;
    if (format === 'pdf') {
      showToast('Making PDF…');
      saveBlob(await buildPdf(stores), `${name}.pdf`);
    } else if (format === 'csv') {
      exportRecordsToCSV(`${name}.csv`, CSV_HEADERS, csvRows(stores));
    } else {
      saveBlob(new Blob([JSON.stringify(backup)], { type: 'application/json' }), `${name}.json`);
    }

    // A PDF cannot be restored, so it does not count as a backup
    if (format !== 'pdf') {
      localStorage.setItem('leadtrack_last_backup', backup.exportedAt);
      renderLastBackup();
    }
    showToast(`${format.toUpperCase()} created: ${count} number(s)`, 'positive');
  } catch (err) {
    console.error('Backup error:', err);
    showToast('Backup failed: ' + err.message, 'negative');
  }
}

async function restoreBackup(file) {
  try {
    const text = await file.text();
    let backup;
    let invalid = 0;
    if (/\.pdf$/i.test(file.name) || text.startsWith('%PDF')) {
      throw new Error('A PDF cannot be restored. Choose a JSON or CSV backup.');
    } else if (/\.csv$/i.test(file.name)) {
      ({ backup, invalid } = csvToBackup(text, file.name, await db.getAll('import_history')));
    } else {
      try {
        backup = JSON.parse(text);
      } catch {
        throw new Error('This is not a Black Panther Lead Tracker backup file.');
      }
    }
    const r = await db.importBackup(backup);
    // Messages already written on this device win over the ones in the file
    const mine = getTemplateSets();
    const saved = cleanTemplateSets(backup.templates);
    const merged = Object.fromEntries(CHAT_APPS.map((app) => [app, mine[app].length ? mine[app] : saved[app]]));
    if (hasTemplates(merged)) localStorage.setItem(TEMPLATES_KEY, JSON.stringify(merged));
    if (cleanTarget(backup.target) && !getTarget()) localStorage.setItem(TARGET_KEY, String(cleanTarget(backup.target)));
    await refreshAllData();
    const restored = r.user + r.agent;
    const parts = [`Restored ${restored} number(s)`];
    if (r.skipped) parts.push(`${r.skipped} already here`);
    if (r.invalid + invalid) parts.push(`${r.invalid + invalid} invalid skipped`);
    showToast(parts.join(' · '), restored ? 'positive' : 'pending');
  } catch (err) {
    console.error('Restore error:', err);
    showToast(err.message, 'negative');
  }
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = String(text);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(message, type = 'positive', action = null) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.textContent = message;
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      closeToast(toast);
      action.onClick();
    }, { once: true });
    toast.appendChild(btn);
  }
  container.appendChild(toast);
  // Keep the pile short so it does not cover the page
  const open = [...container.querySelectorAll('.toast:not(.leaving)')];
  open.slice(0, -2).forEach(closeToast);
  setTimeout(() => closeToast(toast), action ? 6000 : 2500);
}

function closeToast(toast) {
  if (toast.classList.contains('leaving')) return;
  toast.classList.add('leaving');
  play(toast, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(12px) scale(0.97)' }], 180, { fill: 'forwards' }).then(() => toast.remove());
}

document.addEventListener('DOMContentLoaded', initApp);
