'use strict';

/* ==========================================================================
   PipLens — frontend
   ========================================================================== */

const ROUTES = ['overview', 'trades', 'journal', 'sync', 'settings'];
const PAGE_SIZE = 25;
const JOURNAL_PAGE = 12;
const SETUP_SUGGESTIONS = ['Breakout', 'Pullback', 'Reversal', 'Range', 'Trend continuation', 'News play', 'Scalp', 'Other'];

const state = {
  user: null,
  connection: null,
  trades: [],
  counts: { closed: 0, open: 0 },
  serverTime: null,
  route: 'overview',
  overviewPeriod: '30d',
  authMode: 'login',
  tradeFilters: { q: '', result: 'all', side: 'all', status: 'all', period: 'all', journal: 'all', page: 1 },
  journalFilter: 'all',
  journalSearch: '',
  journalLimit: JOURNAL_PAGE,
  selectedTradeId: null,
  drawerDirty: false,
  tokenJustCreated: null,
  pendingRefresh: false,
  pollTimer: null,
  bound: false,
};

const nf2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const fmtDateObj = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
const fmtDateShortObj = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short' });
const fmtTimeObj = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function icon(name, cls = '') {
  return `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function n(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function fmtNum(value) {
  return nf2.format(n(value));
}

function fmtSigned(value) {
  const v = n(value);
  const rounded = Math.abs(v) < 0.005 ? 0 : v;
  return `${rounded > 0 ? '+' : ''}${nf2.format(rounded)}`;
}

function fmtCompact(value) {
  const v = n(value);
  const abs = Math.abs(v);
  if (abs >= 1000000) return `${(v / 1000000).toFixed(1)}M`;
  if (abs >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return `${Math.round(v * 100) / 100}`;
}

function fmtVol(value) {
  return n(value).toFixed(2);
}

function fmtPrice(value) {
  if (value === null || value === undefined || value === '') return '—';
  const v = Number(value);
  if (!Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 5 });
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : fmtDateObj.format(d);
}

function fmtDateShort(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : fmtDateShortObj.format(d);
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : fmtTimeObj.format(d);
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  return `${fmtDate(iso)} · ${fmtTime(iso)}`;
}

function fmtRelative(iso) {
  if (!iso) return 'never';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return 'never';
  const diff = Math.max(0, Date.now() - t);
  if (diff < 10000) return 'just now';
  if (diff < 60000) return `${Math.round(diff / 1000)}s ago`;
  if (diff < 3600000) return `${Math.round(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.round(diff / 3600000)}h ago`;
  return `${Math.round(diff / 86400000)}d ago`;
}

function fmtDuration(sec) {
  if (sec === null || sec === undefined) return '—';
  const s = Math.max(0, Math.round(n(sec)));
  if (s < 60) return '< 1m';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return rm ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

function currency() {
  return (state.connection && state.connection.currency) || 'USD';
}

function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'PL';
  return parts.slice(0, 2).map((p) => p[0]).join('').toUpperCase();
}

function firstName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return parts[0] || 'Trader';
}

function pnlClass(value) {
  const v = n(value);
  if (v > 0.004) return 'pos';
  if (v < -0.004) return 'neg';
  return '';
}

function dayKey(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function periodCutoff(period) {
  const days = { '7d': 7, '30d': 30, '90d': 90 }[period];
  return days ? Date.now() - days * 86400000 : 0;
}

function periodLabel(period) {
  return { '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days', all: 'All time' }[period] || 'All time';
}

function greeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

function isClosed(t) {
  return t && t.status === 'closed';
}

function isWritten(t) {
  if (!t) return false;
  return Boolean(
    (t.notes && t.notes.trim()) ||
      (t.setup && t.setup.trim()) ||
      (t.emotion && t.emotion.trim()) ||
      (t.mistake && t.mistake.trim()) ||
      (Array.isArray(t.tags) && t.tags.length) ||
      t.rating ||
      t.followed_plan !== null && t.followed_plan !== undefined
  );
}

function tradeDate(t) {
  return t.close_time || t.open_time;
}

function byTradeDateDesc(a, b) {
  return new Date(tradeDate(b)).getTime() - new Date(tradeDate(a)).getTime();
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function api(path, options = {}) {
  const { timeout = 25000, ...fetchOptions } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const headers = { ...(fetchOptions.headers || {}) };
  if (fetchOptions.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  try {
    const res = await fetch(path, {
      credentials: 'same-origin',
      ...fetchOptions,
      headers,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('The request timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function setAuthTab(mode) {
  state.authMode = mode === 'register' ? 'register' : 'login';
  $$('.auth-tab').forEach((b) => b.classList.toggle('active', b.dataset.authTab === state.authMode));
  const loginForm = $('#login-form');
  const registerForm = $('#register-form');
  if (loginForm) loginForm.hidden = state.authMode !== 'login';
  if (registerForm) registerForm.hidden = state.authMode !== 'register';
  const title = $('#auth-title');
  const subtitle = $('#auth-subtitle');
  if (title) title.textContent = state.authMode === 'login' ? 'Welcome back' : 'Create your journal';
  if (subtitle) {
    subtitle.textContent = state.authMode === 'login'
      ? 'Sign in to open your trading journal.'
      : 'A private space for your MT5 trades and notes.';
  }
  ['#login-error', '#register-error'].forEach((sel) => {
    const el = $(sel);
    if (el) el.hidden = true;
  });
}

function showAuth(mode = 'login', message = '') {
  state.user = null;
  state.selectedTradeId = null;
  state.tokenJustCreated = null;
  state.pendingRefresh = false;
  stopPolling();
  closeDrawer(true);
  const app = $('#app-view');
  const auth = $('#auth-view');
  if (app) app.hidden = true;
  if (auth) auth.hidden = false;
  setAuthTab(mode);
  if (message) {
    const err = $(mode === 'login' ? '#login-error' : '#register-error');
    if (err) {
      err.textContent = message;
      err.hidden = false;
    }
  }
  document.title = 'PipLens — MT5 Trading Journal';
}

function showFormError(sel, message) {
  const el = $(sel);
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(pollStatus, 12000);
}

async function handleLoginSubmit(form) {
  const errEl = $('#login-error');
  if (errEl) errEl.hidden = true;
  const email = form.email.value.trim();
  const password = form.password.value;
  if (!email || !password) return showFormError('#login-error', 'Enter your email and password.');
  const btn = $('#login-submit');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Signing in…';
  }
  try {
    const data = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    state.user = data.user;
    await loadBootstrap();
  } catch (err) {
    showFormError('#login-error', err.message || 'Could not sign in.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Sign in';
    }
  }
}

async function handleRegisterSubmit(form) {
  const errEl = $('#register-error');
  if (errEl) errEl.hidden = true;
  const name = form.name.value.trim();
  const email = form.email.value.trim();
  const password = form.password.value;
  const confirm = form.confirm.value;
  if (!name) return showFormError('#register-error', 'Enter your name.');
  if (!email) return showFormError('#register-error', 'Enter your email address.');
  if (password.length < 8) return showFormError('#register-error', 'Password must be at least 8 characters.');
  if (password !== confirm) return showFormError('#register-error', 'The two passwords do not match.');
  const btn = $('#register-submit');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Creating…';
  }
  try {
    const data = await api('/api/auth/register', { method: 'POST', body: JSON.stringify({ name, email, password }) });
    state.user = data.user;
    await loadBootstrap();
  } catch (err) {
    showFormError('#register-error', err.message || 'Could not create your account.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Create my journal';
    }
  }
}

async function handleLogout() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    /* local sign-out still proceeds */
  }
  showAuth('login');
  showToast('Signed out');
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

function computeCounts(trades) {
  let closed = 0;
  let open = 0;
  for (const t of trades) {
    if (t.status === 'closed') closed += 1;
    else if (t.status === 'open') open += 1;
  }
  return { closed, open };
}

async function loadBootstrap() {
  const data = await api('/api/bootstrap', { timeout: 30000 });
  state.user = data.user;
  state.connection = data.connection;
  state.trades = Array.isArray(data.trades) ? data.trades : [];
  state.counts = computeCounts(state.trades);
  state.serverTime = data.server_time;
  const app = $('#app-view');
  const auth = $('#auth-view');
  if (auth) auth.hidden = true;
  if (app) app.hidden = false;
  renderRoute();
  startPolling();
}

async function refreshData() {
  try {
    const data = await api('/api/bootstrap', { timeout: 30000 });
    state.user = data.user;
    state.connection = data.connection;
    state.trades = Array.isArray(data.trades) ? data.trades : [];
    state.counts = computeCounts(state.trades);
    state.serverTime = data.server_time;
    renderRoute();
  } catch (err) {
    if (err.status === 401) showAuth('login');
  }
}

async function pollStatus() {
  if (!state.user || document.hidden) return;
  try {
    const data = await api('/api/mt5/status', { timeout: 15000 });
    const prev = state.connection || {};
    const prevCounts = state.counts || { closed: 0, open: 0 };
    const newConn = data.connection || {};
    const newCounts = data.trade_counts || prevCounts;
    const countsChanged = newCounts.closed !== prevCounts.closed || newCounts.open !== prevCounts.open;
    const syncChanged = newConn.last_sync_at !== prev.last_sync_at;
    const statusChanged = newConn.live !== prev.live || newConn.connected !== prev.connected || newConn.has_token !== prev.has_token;
    state.connection = newConn;
    state.counts = newCounts;
    state.serverTime = data.server_time;

    if (countsChanged) {
      if (state.selectedTradeId) {
        state.pendingRefresh = true;
        updateChrome();
      } else {
        await refreshData();
      }
      return;
    }
    if (syncChanged && !state.selectedTradeId && (state.route === 'overview' || state.route === 'sync')) {
      renderRoute();
      return;
    }
    if (syncChanged) updateChrome();
    if (statusChanged) {
      updateChrome();
      if (!state.selectedTradeId && (state.route === 'overview' || state.route === 'sync')) renderRoute();
    }
  } catch (err) {
    if (err.status === 401) showAuth('login');
  }
}

// ---------------------------------------------------------------------------
// Chrome (sidebar, topbar, sync pill)
// ---------------------------------------------------------------------------

function updateChrome() {
  if (!state.user) return;
  const conn = state.connection || {};
  const live = Boolean(conn.live);
  const connected = Boolean(conn.connected);
  const statusLabel = live ? 'MT5 live' : connected ? 'MT5 offline' : 'MT5 not linked';

  const sideSync = $('#side-sync-card');
  if (sideSync) {
    sideSync.innerHTML = `
      <div class="side-sync-top"><span class="dot ${live ? 'live' : ''}"></span>${live ? 'MT5 live' : connected ? 'MT5 offline' : 'MT5 not linked'}</div>
      <div class="side-sync-balance">${conn.balance !== null && conn.balance !== undefined ? fmtNum(conn.balance) : '—'}<small>${esc(conn.currency || '')}</small></div>
      <div class="side-sync-meta">
        <span>${connected ? `Synced ${esc(fmtRelative(conn.last_sync_at))}` : 'No account synced'}</span>
        <a href="#/sync">${connected ? 'Manage' : 'Connect'}</a>
      </div>`;
  }

  const sideUser = $('#side-user');
  if (sideUser) {
    sideUser.innerHTML = `
      <span class="avatar">${esc(initials(state.user.name))}</span>
      <div class="side-user-info"><strong>${esc(state.user.name)}</strong><span>${esc(state.user.email)}</span></div>
      <button type="button" class="side-logout" data-action="logout" aria-label="Sign out" title="Sign out">${icon('logout')}</button>`;
  }

  const avatar = $('#topbar-avatar');
  if (avatar) avatar.textContent = initials(state.user.name);

  const pill = $('#sync-pill');
  if (pill) {
    pill.classList.toggle('live', live);
    pill.innerHTML = `<span class="dot"></span><span class="sync-pill-text">${statusLabel}</span>`;
  }
}

function updateNav() {
  $$('[data-route]').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === state.route);
  });
  const titles = { overview: 'Overview', trades: 'Trades', journal: 'Journal', sync: 'MT5 Sync', settings: 'Settings' };
  const title = $('#topbar-title');
  if (title) title.innerHTML = `Workspace <span>/</span> <strong>${titles[state.route] || 'Overview'}</strong>`;
  document.title = `${titles[state.route] || 'Overview'} · PipLens`;
}

// ---------------------------------------------------------------------------
// Stats & charts
// ---------------------------------------------------------------------------

function computeStats(closedTrades) {
  const sorted = closedTrades.slice().sort((a, b) => new Date(a.close_time).getTime() - new Date(b.close_time).getTime());
  const total = sorted.length;
  let net = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let best = null;
  let worst = null;
  let cum = 0;
  let peak = 0;
  let maxDD = 0;
  const points = [{ t: sorted.length ? sorted[0].close_time : null, v: 0 }];

  for (const t of sorted) {
    const p = n(t.net_profit);
    net += p;
    if (p > 0.004) {
      wins += 1;
      grossWin += p;
    } else if (p < -0.004) {
      losses += 1;
      grossLoss += p;
    } else {
      breakeven += 1;
    }
    if (!best || p > n(best.net_profit)) best = t;
    if (!worst || p < n(worst.net_profit)) worst = t;
    cum += p;
    peak = Math.max(peak, cum);
    maxDD = Math.min(maxDD, cum - peak);
    points.push({ t: t.close_time, v: cum });
  }

  const winRate = total ? (wins / total) * 100 : 0;
  const profitFactor = grossLoss < 0 ? grossWin / Math.abs(grossLoss) : (grossWin > 0 ? Infinity : null);
  const avgWin = wins ? grossWin / wins : 0;
  const avgLoss = losses ? grossLoss / losses : 0;
  const expectancy = total ? net / total : 0;

  return {
    sorted, total, net, grossWin, grossLoss, wins, losses, breakeven,
    winRate, profitFactor, avgWin, avgLoss, expectancy, maxDD, best, worst, points,
  };
}

function buildEquitySvg(points) {
  if (!points || points.length < 2) {
    return `<div class="empty" style="padding:54px 16px"><div class="empty-icon">${icon('overview')}</div><p style="margin:0">No closed trades in this period yet.</p></div>`;
  }
  const W = 720;
  const H = 236;
  const pad = { l: 50, r: 14, t: 16, b: 28 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const step = Math.max(1, Math.ceil((points.length - 1) / 140));
  const sampled = points.filter((_, i) => i % step === 0 || i === points.length - 1);
  const values = sampled.map((p) => p.v);
  let min = Math.min(0, ...values);
  let max = Math.max(0, ...values);
  const span = max - min || 1;
  min -= span * 0.08;
  max += span * 0.08;
  const x = (i) => pad.l + (sampled.length === 1 ? plotW / 2 : (i / (sampled.length - 1)) * plotW);
  const y = (v) => pad.t + ((max - v) / (max - min)) * plotH;
  const lineColor = values[values.length - 1] < 0 ? '#d5485f' : '#0c8f68';
  const path = sampled.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)} ${y(p.v).toFixed(1)}`).join(' ');
  const area = `${path} L${x(sampled.length - 1).toFixed(1)} ${(pad.t + plotH).toFixed(1)} L${x(0).toFixed(1)} ${(pad.t + plotH).toFixed(1)} Z`;
  const zeroY = y(0);
  const gridCount = 4;
  let grid = '';
  for (let i = 0; i <= gridCount; i += 1) {
    const v = max - ((max - min) * i) / gridCount;
    const gy = y(v);
    grid += `<line x1="${pad.l}" y1="${gy.toFixed(1)}" x2="${W - pad.r}" y2="${gy.toFixed(1)}" stroke="#e6eae3" stroke-width="1"/>`;
    grid += `<text x="${pad.l - 8}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="#96a29b" font-family="Inter, sans-serif">${esc(fmtCompact(v))}</text>`;
  }
  const labels = [];
  const firstT = sampled[0].t;
  const lastT = sampled[sampled.length - 1].t;
  const midT = sampled[Math.floor((sampled.length - 1) / 2)].t;
  labels.push({ x: pad.l, anchor: 'start', text: fmtDateShort(firstT) });
  if (sampled.length > 2) labels.push({ x: pad.l + plotW / 2, anchor: 'middle', text: fmtDateShort(midT) });
  labels.push({ x: W - pad.r, anchor: 'end', text: fmtDateShort(lastT) });
  const xLabels = labels
    .map((l) => `<text x="${l.x.toFixed(1)}" y="${H - 8}" text-anchor="${l.anchor}" font-size="10" fill="#96a29b" font-family="Inter, sans-serif">${esc(l.text)}</text>`)
    .join('');
  const last = sampled[sampled.length - 1];
  return `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Cumulative profit and loss curve">
      <defs>
        <linearGradient id="eqFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${lineColor}" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="${lineColor}" stop-opacity="0"/>
        </linearGradient>
      </defs>
      ${grid}
      <line x1="${pad.l}" y1="${zeroY.toFixed(1)}" x2="${W - pad.r}" y2="${zeroY.toFixed(1)}" stroke="#b9c2b8" stroke-width="1" stroke-dasharray="4 4"/>
      <path d="${area}" fill="url(#eqFill)"/>
      <path d="${path}" fill="none" stroke="${lineColor}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="${x(sampled.length - 1).toFixed(1)}" cy="${y(last.v).toFixed(1)}" r="4" fill="#fff" stroke="${lineColor}" stroke-width="2.4"/>
      ${xLabels}
    </svg>`;
}

function buildDailySvg(closedTrades, daysCount) {
  const days = [];
  const now = new Date();
  for (let i = daysCount - 1; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    days.push({ key, date: d, net: 0, count: 0 });
  }
  const map = new Map(days.map((d) => [d.key, d]));
  for (const t of closedTrades) {
    const key = dayKey(t.close_time);
    const day = map.get(key);
    if (day) {
      day.net += n(t.net_profit);
      day.count += 1;
    }
  }
  const hasAny = days.some((d) => d.count > 0);
  const W = 720;
  const H = 198;
  const pad = { l: 50, r: 10, t: 14, b: 26 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const vals = days.map((d) => d.net);
  let min = Math.min(0, ...vals);
  let max = Math.max(0, ...vals);
  if (min === max) {
    min = -1;
    max = 1;
  } else {
    const extra = (max - min) * 0.12;
    if (max > 0) max += extra;
    if (min < 0) min -= extra;
  }
  const y = (v) => pad.t + ((max - v) / (max - min)) * plotH;
  const zeroY = y(0);
  const colW = plotW / days.length;
  const barW = Math.max(6, colW * 0.56);
  let bars = '';
  let xLabels = '';
  days.forEach((d, i) => {
    const cx = pad.l + colW * (i + 0.5);
    const val = d.net;
    const yVal = y(val);
    const top = Math.min(zeroY, yVal);
    const height = Math.max(2, Math.abs(yVal - zeroY));
    const fill = val > 0.004 ? '#0c8f68' : val < -0.004 ? '#d5485f' : '#d5dbd3';
    bars += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${(val > 0.004 ? top : val < -0.004 ? zeroY : zeroY - 1).toFixed(1)}" width="${barW.toFixed(1)}" height="${height.toFixed(1)}" rx="${Math.min(4, barW / 2).toFixed(1)}" fill="${fill}"><title>${esc(fmtDateShort(d.date.toISOString()))}: ${esc(fmtSigned(val))} ${esc(currency())}</title></rect>`;
    const showLabel = days.length <= 8 || i % 2 === 0 || i === days.length - 1;
    if (showLabel) {
      xLabels += `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="10" fill="#96a29b" font-family="Inter, sans-serif">${esc(fmtDateShort(d.date.toISOString()))}</text>`;
    }
  });
  const ticks = [
    { v: max, label: fmtCompact(max) },
    { v: 0, label: '0' },
    { v: min, label: fmtCompact(min) },
  ];
  const tickSvg = ticks
    .filter((t, i, arr) => i === 0 || Math.abs(t.v - arr[i - 1].v) > 1e-9)
    .map((t) => {
      const ty = y(t.v);
      return `<line x1="${pad.l}" y1="${ty.toFixed(1)}" x2="${W - pad.r}" y2="${ty.toFixed(1)}" stroke="${t.v === 0 ? '#c6cec4' : '#e6eae3'}" stroke-width="1" ${t.v === 0 ? 'stroke-dasharray="4 4"' : ''}/><text x="${pad.l - 8}" y="${(ty + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="#96a29b" font-family="Inter, sans-serif">${esc(t.label)}</text>`;
    })
    .join('');
  return `
    <div class="chart-wrap">
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily profit and loss bars">
        ${tickSvg}
        ${bars}
        ${xLabels}
      </svg>
      ${hasAny ? '' : '<p class="muted" style="margin:6px 0 0;font-size:12px;text-align:center">No closed trades in this window.</p>'}
    </div>`;
}

function renderTradeRows(trades, options = {}) {
  const showChevron = options.chevron !== false;
  return trades
    .map((t) => {
      const net = n(t.net_profit);
      const written = isWritten(t);
      const open = t.status === 'open';
      const pnlLabel = open ? 'Floating' : 'Net P&L';
      return `
        <tr class="clickable" data-action="open-trade" data-id="${t.id}" tabindex="0" role="button" aria-label="Open ${esc(t.symbol)} trade details">
          <td class="cell-trade">
            <div class="trade-cell">
              <span class="side-pill ${esc(t.side)}">${esc(t.side)}</span>
              <div class="trade-symbol"><strong>${esc(t.symbol)}</strong><small>#${esc(t.ticket)}${open ? ' · Open' : ''}</small></div>
            </div>
          </td>
          <td class="cell-open" data-label="Opened"><span class="cell-main">${esc(fmtDate(t.open_time))}</span><span class="cell-sub">${esc(fmtTime(t.open_time))}</span></td>
          <td class="cell-close" data-label="${open ? 'Status' : 'Closed'}"><span class="cell-main">${open ? 'Still open' : esc(fmtDate(t.close_time))}</span><span class="cell-sub">${open ? '' : esc(fmtTime(t.close_time))}</span></td>
          <td class="cell-lots num" data-label="Lots"><span class="cell-main num">${esc(fmtVol(t.volume))}</span></td>
          <td class="cell-prices" data-label="Entry → Exit"><span class="cell-main num">${esc(fmtPrice(t.open_price))}${t.close_price !== null && t.close_price !== undefined ? ` → ${esc(fmtPrice(t.close_price))}` : ''}</span><span class="cell-sub">${esc(open ? 'Open position' : fmtDuration(t.duration_sec))}</span></td>
          <td class="cell-pnl num" data-label="${pnlLabel}"><span class="pnl-cell ${pnlClass(net)}">${esc(fmtSigned(net))} <small>${esc(currency())}</small></span></td>
          <td class="cell-journal" data-label="Journal"><span class="journal-flag ${written ? 'written' : ''}"><span class="dot"></span>${written ? 'Reviewed' : 'Add note'}</span></td>
          ${showChevron ? `<td class="cell-chevron num">${icon('chevron', 'row-chevron')}</td>` : ''}
        </tr>`;
    })
    .join('');
}

function renderTradeTable(trades, options = {}) {
  const responsive = options.responsive !== false;
  const head = `
    <thead>
      <tr>
        <th>Trade</th>
        <th>Opened</th>
        <th>${options.openAware ? 'Closed' : 'Closed'}</th>
        <th class="num">Lots</th>
        <th>Entry → Exit</th>
        <th class="num">Net P&amp;L</th>
        <th>Journal</th>
        ${options.chevron !== false ? '<th></th>' : ''}
      </tr>
    </thead>`;
  return `<div class="table-wrap"><table class="data ${responsive ? 'responsive' : ''}">${head}<tbody>${renderTradeRows(trades, options)}</tbody></table></div>`;
}

// ---------------------------------------------------------------------------
// Overview page
// ---------------------------------------------------------------------------

function renderOverview() {
  const period = state.overviewPeriod;
  const cutoff = periodCutoff(period);
  const closedAll = state.trades.filter(isClosed);
  const closed = closedAll.filter((t) => !cutoff || new Date(t.close_time).getTime() >= cutoff);
  const stats = computeStats(closed);
  const conn = state.connection || {};
  const connected = Boolean(conn.connected);
  const live = Boolean(conn.live);
  const cur = currency();
  const hasTrades = state.trades.length > 0;

  const periodButtons = [
    ['7d', '7D'],
    ['30d', '30D'],
    ['90d', '90D'],
    ['all', 'All'],
  ]
    .map(([value, label]) => `<button type="button" data-action="period" data-period="${value}" class="${period === value ? 'active' : ''}">${label}</button>`)
    .join('');

  const balanceValue = connected && conn.balance !== null && conn.balance !== undefined ? fmtNum(conn.balance) : '—';
  const equity = n(conn.equity);
  const balance = n(conn.balance);
  const floating = equity - balance;
  const marginLevel = conn.margin_level !== null && conn.margin_level !== undefined && n(conn.margin_level) > 0 ? `${fmtNum(conn.margin_level)}%` : '—';
  const balanceSub = connected
    ? `Equity <strong>${esc(fmtNum(equity))}</strong> · Floating <strong class="${pnlClass(floating)}">${esc(fmtSigned(floating))}</strong> ${esc(cur)}`
    : 'No MT5 account is synced yet.';

  const balanceCard = `
    <section class="balance-card">
      <div class="balance-top">
        <span class="balance-label">${connected ? `MT5 balance · ${esc(conn.account_login_masked || 'account')}` : 'MT5 account'}</span>
        <span class="live-badge ${live ? '' : 'offline'}"><span class="dot"></span>${live ? 'Live' : connected ? 'Offline' : 'Not linked'}</span>
      </div>
      <div class="balance-value"><strong>${esc(balanceValue)}</strong><span>${esc(connected ? cur : '')}</span></div>
      <div class="balance-sub">${balanceSub}</div>
      ${connected ? `
        <div class="balance-stats">
          <div><span>Equity</span><strong>${esc(fmtNum(equity))} ${esc(cur)}</strong></div>
          <div><span>Free margin</span><strong>${conn.margin_free !== null && conn.margin_free !== undefined ? `${esc(fmtNum(conn.margin_free))} ${esc(cur)}` : '—'}</strong></div>
          <div><span>Margin level</span><strong>${esc(marginLevel)}</strong></div>
        </div>` : `
        <div class="balance-cta"><a href="#/sync" class="btn btn-lime btn-sm">Connect MT5 ${icon('chevron')}</a></div>`}
    </section>`;

  const kpiCards = `
    <div class="kpi-grid">
      <article class="kpi-card">
        <div class="kpi-top"><span class="kpi-label">Net P&amp;L</span><span class="kpi-icon">${icon('wallet')}</span></div>
        <div class="kpi-value ${pnlClass(stats.net)}">${stats.total ? esc(fmtSigned(stats.net)) : '—'}${stats.total ? `<small>${esc(cur)}</small>` : ''}</div>
        <div class="kpi-meta">${stats.total ? `${stats.wins} wins · ${stats.losses} losses${stats.breakeven ? ` · ${stats.breakeven} flat` : ''}` : 'No closed trades in this period'}</div>
      </article>
      <article class="kpi-card">
        <div class="kpi-top"><span class="kpi-label">Win rate</span><span class="kpi-icon">${icon('target')}</span></div>
        <div class="kpi-value">${stats.total ? `${stats.winRate.toFixed(1)}<small>%</small>` : '—'}</div>
        <div class="kpi-meta">${stats.total ? `<strong>${stats.wins}</strong> winning of <strong>${stats.total}</strong> closed` : 'Nothing to measure yet'}</div>
      </article>
      <article class="kpi-card">
        <div class="kpi-top"><span class="kpi-label">Profit factor</span><span class="kpi-icon">${icon('bolt')}</span></div>
        <div class="kpi-value">${stats.total ? (stats.profitFactor === Infinity ? '∞' : stats.profitFactor === null ? '—' : stats.profitFactor.toFixed(2)) : '—'}</div>
        <div class="kpi-meta">${stats.total ? `Gross win <strong>${esc(fmtCompact(stats.grossWin))}</strong> / loss <strong>${esc(fmtCompact(Math.abs(stats.grossLoss)))}</strong>` : 'Gross wins divided by gross losses'}</div>
      </article>
      <article class="kpi-card">
        <div class="kpi-top"><span class="kpi-label">Expectancy / trade</span><span class="kpi-icon">${icon('spark')}</span></div>
        <div class="kpi-value ${stats.total ? pnlClass(stats.expectancy) : ''}">${stats.total ? esc(fmtSigned(stats.expectancy)) : '—'}${stats.total ? `<small>${esc(cur)}</small>` : ''}</div>
        <div class="kpi-meta">${stats.total ? `Avg win <strong>${esc(fmtSigned(stats.avgWin))}</strong> · Avg loss <strong>${esc(fmtSigned(stats.avgLoss))}</strong>` : 'Average result per closed trade'}</div>
      </article>
    </div>`;

  const winPct = stats.wins + stats.losses > 0 ? (stats.wins / (stats.wins + stats.losses)) * 100 : 0;
  const perfCard = `
    <section class="card chart-card">
      <div class="card-head">
        <div><h2 class="card-title">Performance</h2><p class="card-sub">${esc(periodLabel(period))}</p></div>
      </div>
      <div class="perf-legend"><span><strong>${stats.wins}</strong> wins</span><span><strong>${stats.losses}</strong> losses</span></div>
      <div class="perf-split" aria-hidden="true">
        <span class="win-bar" style="width:${winPct.toFixed(1)}%"></span>
        <span class="loss-bar" style="width:${(100 - winPct).toFixed(1)}%"></span>
      </div>
      <div class="perf-list">
        <div class="perf-row"><span>Average win</span><strong class="${stats.wins ? 'pos' : ''}">${stats.wins ? esc(fmtSigned(stats.avgWin)) : '—'}</strong></div>
        <div class="perf-row"><span>Average loss</span><strong class="${stats.losses ? 'neg' : ''}">${stats.losses ? esc(fmtSigned(stats.avgLoss)) : '—'}</strong></div>
        <div class="perf-row"><span>Best trade</span><strong class="${stats.best ? pnlClass(stats.best.net_profit) : ''}">${stats.best ? esc(fmtSigned(stats.best.net_profit)) : '—'}</strong></div>
        <div class="perf-row"><span>Worst trade</span><strong class="${stats.worst ? pnlClass(stats.worst.net_profit) : ''}">${stats.worst ? esc(fmtSigned(stats.worst.net_profit)) : '—'}</strong></div>
        <div class="perf-row"><span>Max drawdown</span><strong class="${stats.maxDD < -0.004 ? 'neg' : ''}">${stats.total ? esc(fmtSigned(stats.maxDD)) : '—'}</strong></div>
        <div class="perf-row"><span>Expectancy / trade</span><strong class="${stats.total ? pnlClass(stats.expectancy) : ''}">${stats.total ? esc(fmtSigned(stats.expectancy)) : '—'}</strong></div>
      </div>
    </section>`;

  const symbolMap = new Map();
  for (const t of closed) {
    const key = t.symbol || '—';
    const entry = symbolMap.get(key) || { symbol: key, count: 0, wins: 0, net: 0, volume: 0 };
    entry.count += 1;
    entry.net += n(t.net_profit);
    entry.volume += n(t.volume);
    if (n(t.net_profit) > 0.004) entry.wins += 1;
    symbolMap.set(key, entry);
  }
  const topSymbols = Array.from(symbolMap.values()).sort((a, b) => b.count - a.count).slice(0, 5);
  const symbolsHtml = topSymbols.length
    ? topSymbols
        .map((s) => `
          <div class="symbol-row">
            <div class="symbol-name">${esc(s.symbol)}</div>
            <div class="symbol-meta">${s.count} trades · ${((s.wins / s.count) * 100).toFixed(0)}% win rate</div>
            <div class="symbol-pnl ${pnlClass(s.net)}">${esc(fmtSigned(s.net))}<small>${esc(cur)}</small></div>
          </div>`)
        .join('')
    : `<div class="empty" style="padding:26px 12px"><p style="margin:0">No symbol data for this period.</p></div>`;

  const daysCount = period === '7d' ? 7 : 14;
  const latest = state.trades.slice().sort(byTradeDateDesc).slice(0, 6);
  const recentHtml = latest.length
    ? renderTradeTable(latest, { responsive: true, chevron: true })
    : `<div class="empty"><div class="empty-icon">${icon('trades')}</div><h3>No trades yet</h3><p>Connect your MetaTrader 5 terminal and the bridge will bring in your closed trades and open positions automatically.</p><a class="btn btn-primary" href="#/sync">Set up MT5 sync</a></div>`;

  const onboarding = !hasTrades
    ? `<div class="card card-pad" style="margin-bottom:16px;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;background:linear-gradient(120deg,#10231c,#1b4032);color:#f0f7f1;border:0">
        <div><strong style="display:block;font-family:var(--font-display);font-size:21px;font-weight:600;letter-spacing:-.02em">Your journal is ready for its first sync</strong><span style="font-size:12.5px;color:rgba(232,243,234,.7)">Generate a sync token, run the bridge next to your MT5 terminal, and your trades will appear here.</span></div>
        <a class="btn btn-lime btn-sm" href="#/sync">Open MT5 Sync ${icon('chevron')}</a>
      </div>`
    : '';

  return `
    <div class="page-head">
      <div>
        <p class="eyebrow">Overview</p>
        <h1>${greeting()}, ${esc(firstName(state.user.name))}</h1>
        <p class="page-sub">Your trading at a glance, synced from MetaTrader 5.</p>
      </div>
      <div class="page-head-actions">
        <div class="segmented" role="group" aria-label="Overview period">${periodButtons}</div>
      </div>
    </div>
    ${onboarding}
    <div class="overview-hero">
      ${balanceCard}
      ${kpiCards}
    </div>
    <div class="charts-row">
      <section class="card chart-card">
        <div class="card-head">
          <div><h2 class="card-title">Cumulative P&amp;L</h2><p class="card-sub">${esc(periodLabel(period))} · ${stats.total} closed trade${stats.total === 1 ? '' : 's'}</p></div>
          <div class="chart-legend"><span><i style="background:var(--pos)"></i>Profit</span><span><i style="background:var(--neg)"></i>Loss</span></div>
        </div>
        <div class="chart-wrap">${buildEquitySvg(stats.points)}</div>
      </section>
      ${perfCard}
    </div>
    <div class="bars-row">
      <section class="card chart-card">
        <div class="card-head">
          <div><h2 class="card-title">Daily P&amp;L</h2><p class="card-sub">Last ${daysCount} calendar days</p></div>
        </div>
        ${buildDailySvg(closedAll, daysCount)}
      </section>
      <section class="card chart-card">
        <div class="card-head">
          <div><h2 class="card-title">Top symbols</h2><p class="card-sub">By number of closed trades</p></div>
        </div>
        <div class="symbol-list">${symbolsHtml}</div>
      </section>
    </div>
    <section class="card recent-card">
      <div class="card-head">
        <div><h2 class="card-title">Recent trades</h2><p class="card-sub">Latest activity from your MT5 account</p></div>
        <a class="btn btn-soft btn-sm" href="#/trades">View all ${icon('chevron')}</a>
      </div>
      ${recentHtml}
    </section>`;
}

// ---------------------------------------------------------------------------
// Trades page
// ---------------------------------------------------------------------------

function filterTrades() {
  const f = state.tradeFilters;
  const q = f.q.trim().toLowerCase();
  const cutoff = periodCutoff(f.period);
  return state.trades.filter((t) => {
    if (f.status !== 'all' && t.status !== f.status) return false;
    if (f.side !== 'all' && t.side !== f.side) return false;
    if (f.result !== 'all') {
      if (t.status !== 'closed') return false;
      const p = n(t.net_profit);
      if (f.result === 'win' && !(p > 0.004)) return false;
      if (f.result === 'loss' && !(p < -0.004)) return false;
      if (f.result === 'be' && Math.abs(p) > 0.004) return false;
    }
    if (cutoff && new Date(tradeDate(t)).getTime() < cutoff) return false;
    if (f.journal === 'written' && !isWritten(t)) return false;
    if (f.journal === 'unwritten' && isWritten(t)) return false;
    if (q) {
      const hay = [t.symbol, t.ticket, t.comment, t.setup, t.emotion, t.mistake, t.notes, (t.tags || []).join(' ')]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderTradesResults() {
  const filtered = filterTrades();
  const total = filtered.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  let page = Math.min(Math.max(1, state.tradeFilters.page), pages);
  state.tradeFilters.page = page;
  const start = (page - 1) * PAGE_SIZE;
  const slice = filtered.slice(start, start + PAGE_SIZE);
  const filteredNet = filtered.reduce((sum, t) => sum + (t.status === 'closed' ? n(t.net_profit) : 0), 0);

  const summary = `
    <div class="result-summary">
      <span><strong>${total}</strong> trade${total === 1 ? '' : 's'} found${total ? ` · closed net <strong class="${pnlClass(filteredNet)}">${esc(fmtSigned(filteredNet))} ${esc(currency())}</strong>` : ''}</span>
      ${total ? `<span>Page ${page} of ${pages}</span>` : ''}
    </div>`;

  if (!total) {
    const hasAny = state.trades.length > 0;
    return `${summary}
      <div class="card empty">
        <div class="empty-icon">${icon('search')}</div>
        <h3>${hasAny ? 'No trades match these filters' : 'No trades yet'}</h3>
        <p>${hasAny ? 'Try a wider period, clear the search, or reset the filters.' : 'Connect MT5 from the Sync page to bring in your history.'}</p>
        ${hasAny ? '<button type="button" class="btn btn-ghost btn-sm" data-action="reset-filters">Reset filters</button>' : '<a class="btn btn-primary btn-sm" href="#/sync">Open MT5 Sync</a>'}
      </div>`;
  }

  let pageButtons = '';
  const nums = [];
  for (let i = 1; i <= pages; i += 1) {
    if (i === 1 || i === pages || Math.abs(i - page) <= 1) nums.push(i);
    else if (nums[nums.length - 1] !== '…') nums.push('…');
  }
  pageButtons = nums
    .map((p) => (p === '…'
      ? '<span class="muted" style="padding:0 2px">…</span>'
      : `<button type="button" class="page-btn ${p === page ? 'active' : ''}" data-action="trade-page" data-page="${p}">${p}</button>`))
    .join('');

  return `${summary}
    <div class="card trades-card">
      ${renderTradeTable(slice, { responsive: true, chevron: true })}
      <div class="pagination" style="padding-left:14px;padding-right:14px;padding-bottom:10px">
        <span class="pagination-info">Showing ${start + 1}–${Math.min(start + PAGE_SIZE, total)} of ${total}</span>
        <div class="pagination-btns">
          <button type="button" class="page-btn" data-action="trade-page" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>Prev</button>
          ${pageButtons}
          <button type="button" class="page-btn" data-action="trade-page" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>Next</button>
        </div>
      </div>
    </div>`;
}

function updateTradeResults() {
  const box = $('#trade-results');
  if (box) box.innerHTML = renderTradesResults();
}

function tradeFilterSelect(name, label, options) {
  const current = state.tradeFilters[name];
  return `<select aria-label="${esc(label)}" data-trade-filter="${name}">${options
    .map(([value, text]) => `<option value="${value}" ${current === value ? 'selected' : ''}>${esc(text)}</option>`)
    .join('')}</select>`;
}

function renderTradesPage() {
  const f = state.tradeFilters;
  return `
    <div class="page-head">
      <div>
        <p class="eyebrow">Trade history</p>
        <h1>Every trade, one clear view</h1>
        <p class="page-sub">${state.trades.length ? `${nf0.format(state.trades.length)} trades synced from MetaTrader 5. Tap any row to review or journal it.` : 'Your closed trades and open positions will appear here after the first MT5 sync.'}</p>
      </div>
    </div>
    <div class="card filters">
      <div class="search-box">${icon('search')}<input id="trade-search" type="search" placeholder="Search symbol, ticket, tag or note…" value="${esc(f.q)}" autocomplete="off" aria-label="Search trades"></div>
      ${tradeFilterSelect('result', 'Result', [['all', 'All results'], ['win', 'Wins'], ['loss', 'Losses'], ['be', 'Breakeven']])}
      ${tradeFilterSelect('side', 'Side', [['all', 'Buy & sell'], ['buy', 'Buy only'], ['sell', 'Sell only']])}
      ${tradeFilterSelect('status', 'Status', [['all', 'All statuses'], ['closed', 'Closed'], ['open', 'Open']])}
      ${tradeFilterSelect('period', 'Period', [['all', 'All time'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['90d', 'Last 90 days']])}
      ${tradeFilterSelect('journal', 'Journal', [['all', 'Any journal'], ['written', 'Reviewed'], ['unwritten', 'Needs note']])}
      <button type="button" class="btn btn-soft" data-action="reset-filters">Reset</button>
    </div>
    <div id="trade-results">${renderTradesResults()}</div>`;
}

// ---------------------------------------------------------------------------
// Journal page
// ---------------------------------------------------------------------------

function journalCoverage() {
  const all = state.trades;
  const total = all.length;
  const written = all.filter(isWritten).length;
  const rated = all.filter((t) => t.rating);
  const avgRating = rated.length ? rated.reduce((s, t) => s + n(t.rating), 0) / rated.length : null;
  const planned = all.filter((t) => t.followed_plan !== null && t.followed_plan !== undefined);
  const followed = planned.filter((t) => t.followed_plan === true).length;
  const planPct = planned.length ? (followed / planned.length) * 100 : null;
  const tagged = all.filter((t) => Array.isArray(t.tags) && t.tags.length).length;
  return { total, written, pct: total ? (written / total) * 100 : 0, avgRating, planPct, planned: planned.length, tagged };
}

function journalFiltered() {
  const q = state.journalSearch.trim().toLowerCase();
  let list = state.trades.filter((t) => {
    if (state.journalFilter === 'written' && !isWritten(t)) return false;
    if (state.journalFilter === 'unwritten' && isWritten(t)) return false;
    if (q) {
      const hay = [t.symbol, t.ticket, t.setup, t.notes, t.emotion, t.mistake, (t.tags || []).join(' ')].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  list = list.slice().sort((a, b) => {
    if (state.journalFilter === 'all') {
      const aw = isWritten(a) ? 1 : 0;
      const bw = isWritten(b) ? 1 : 0;
      if (aw !== bw) return bw - aw;
    }
    return byTradeDateDesc(a, b);
  });
  return list;
}

function renderJournalCard(t) {
  const written = isWritten(t);
  const rating = n(t.rating);
  const stars = rating
    ? `<span class="stars" aria-label="${rating} out of 5 stars">${[1, 2, 3, 4, 5].map((i) => (i <= rating ? '★' : '<span class="off">★</span>')).join('')}</span>`
    : '<span class="muted">Unrated</span>';
  const planChip = t.followed_plan === true
    ? '<span class="chip chip-green">Followed plan</span>'
    : t.followed_plan === false
      ? '<span class="chip chip-red">Broke plan</span>'
      : '';
  const tags = (t.tags || []).slice(0, 5).map((tag) => `<span class="tag">${esc(tag)}</span>`).join('');
  const note = (t.notes || '').trim();
  const title = (t.setup || '').trim() || (written ? 'Journal entry' : 'No setup recorded');
  return `
    <button type="button" class="journal-card" data-action="open-trade" data-id="${t.id}">
      <span class="journal-card-top">
        <span class="journal-card-symbol"><span class="side-pill ${esc(t.side)}">${esc(t.side)}</span><strong>${esc(t.symbol)}</strong><span class="journal-card-date">${esc(fmtDateShort(tradeDate(t)))}</span></span>
        <span class="journal-card-pnl ${pnlClass(t.net_profit)}">${esc(fmtSigned(t.net_profit))} <small class="muted">${esc(currency())}</small></span>
      </span>
      <span class="journal-card-title">${esc(title)}</span>
      <span class="journal-card-note ${note ? '' : 'placeholder'}">${note ? esc(note) : 'No notes yet — tap to write down what you saw, felt and would repeat.'}</span>
      ${tags ? `<span class="journal-card-tags">${tags}</span>` : ''}
      <span class="journal-card-foot">${stars}<span style="display:inline-flex;gap:5px;align-items:center;flex-wrap:wrap">${planChip}</span></span>
    </button>`;
}

function renderJournalResults() {
  const all = journalFiltered();
  const total = all.length;
  const shown = all.slice(0, state.journalLimit);
  if (!total) {
    const hasAny = state.trades.length > 0;
    return `
      <div class="card empty">
        <div class="empty-icon">${icon('journal')}</div>
        <h3>${hasAny ? 'Nothing matches this view' : 'No trades to journal yet'}</h3>
        <p>${hasAny ? 'Try another tab or clear the search.' : 'Once MT5 sync brings in your trades, you can add notes, setups and lessons here.'}</p>
        ${hasAny ? '<button type="button" class="btn btn-ghost btn-sm" data-action="journal-tab" data-tab="all">Show all trades</button>' : '<a class="btn btn-primary btn-sm" href="#/sync">Open MT5 Sync</a>'}
      </div>`;
  }
  const remaining = total - shown.length;
  return `
    <div class="journal-grid">${shown.map(renderJournalCard).join('')}</div>
    ${remaining > 0 ? `<div style="text-align:center;margin-top:18px"><button type="button" class="btn btn-ghost" data-action="journal-more">Show ${Math.min(JOURNAL_PAGE, remaining)} more <span class="muted">(${remaining} left)</span></button></div>` : ''}`;
}

function updateJournalResults() {
  const box = $('#journal-results');
  if (box) box.innerHTML = renderJournalResults();
  $$('[data-journal-tab]').forEach((b) => b.classList.toggle('active', b.dataset.journalTab === state.journalFilter));
}

function renderJournalPage() {
  const cov = journalCoverage();
  const allCount = state.trades.length;
  const writtenCount = state.trades.filter(isWritten).length;
  const unwrittenCount = allCount - writtenCount;
  const nextTrade = state.trades.slice().sort(byTradeDateDesc).find((t) => !isWritten(t));
  const planText = cov.planPct === null ? '—' : `${cov.planPct.toFixed(0)}%`;
  const avgRatingText = cov.avgRating === null ? '—' : cov.avgRating.toFixed(1);

  const pctLabel = cov.pct > 0 && cov.pct < 1 ? '<1' : cov.pct.toFixed(0);
  return `
    <div class="page-head">
      <div>
        <p class="eyebrow">Journal</p>
        <h1>Turn trades into lessons</h1>
        <p class="page-sub">A short, honest note on each trade is how experience becomes edge.</p>
      </div>
      <div class="page-head-actions">
        ${nextTrade ? `<button type="button" class="btn btn-primary" data-action="open-trade" data-id="${nextTrade.id}">Review next trade ${icon('chevron')}</button>` : ''}
      </div>
    </div>

    <section class="coverage-card">
      <div>
        <h2>${cov.total ? `${cov.written} of ${nf0.format(cov.total)} trades reviewed` : 'Your journal starts with the first note'}</h2>
        <p>${cov.total ? (cov.written === 0 ? 'Pick a trade and write one line: what was the setup, how did you feel, and what would you repeat?' : 'Keep going. Even one sentence per trade builds a record you can actually learn from.') : 'Connect MT5 to import your trades, then capture the thinking behind each one.'}</p>
        <div class="coverage-progress">
          <div class="coverage-track"><div class="coverage-fill" style="width:${cov.pct > 0 ? `max(${Math.min(100, cov.pct).toFixed(1)}%, 3px)` : '0'}"></div></div>
          <div class="coverage-meta"><span><strong>${pctLabel}%</strong> coverage</span><span>${nf0.format(unwrittenCount)} still need${unwrittenCount === 1 ? 's' : ''} a note</span></div>
        </div>
      </div>
      <div class="coverage-side">
        <div class="coverage-stat"><span>Entries written</span><strong>${nf0.format(cov.written)}</strong></div>
        <div class="coverage-stat"><span>Avg. execution</span><strong>${esc(avgRatingText)}${cov.avgRating !== null ? '<small style="font-family:var(--font-ui);font-size:11px;font-weight:600;color:rgba(232,243,234,.55)"> / 5</small>' : ''}</strong></div>
        <div class="coverage-stat"><span>Followed plan</span><strong>${esc(planText)}</strong></div>
        <div class="coverage-stat"><span>Tagged trades</span><strong>${nf0.format(cov.tagged)}</strong></div>
      </div>
    </section>

    <div class="journal-toolbar">
      <div class="pill-tabs" role="tablist" aria-label="Journal filter">
        <button type="button" data-action="journal-tab" data-journal-tab="all" data-tab="all" class="${state.journalFilter === 'all' ? 'active' : ''}">All (${nf0.format(allCount)})</button>
        <button type="button" data-action="journal-tab" data-journal-tab="written" data-tab="written" class="${state.journalFilter === 'written' ? 'active' : ''}">Reviewed (${nf0.format(writtenCount)})</button>
        <button type="button" data-action="journal-tab" data-journal-tab="unwritten" data-tab="unwritten" class="${state.journalFilter === 'unwritten' ? 'active' : ''}">Needs note (${nf0.format(unwrittenCount)})</button>
      </div>
      <div class="search-box" style="flex:0 1 280px">${icon('search')}<input id="journal-search" type="search" placeholder="Search notes, setups or tags…" value="${esc(state.journalSearch)}" autocomplete="off" aria-label="Search journal"></div>
    </div>
    <div id="journal-results">${renderJournalResults()}</div>`;
}

// ---------------------------------------------------------------------------
// Sync page
// ---------------------------------------------------------------------------

function shareCodeFromLocation() {
  try {
    const params = new URLSearchParams(location.search);
    return (params.get('sharecode') || params.get('share_code') || '').trim();
  } catch (err) {
    return '';
  }
}

function bridgeConfigSnippet(token) {
  const cfg = {
    journal_url: location.origin,
    sync_token: token,
    share_code: shareCodeFromLocation(),
    lookback_days: 365,
    interval_sec: 15,
  };
  return JSON.stringify(cfg, null, 2);
}

function renderSyncPage() {
  const conn = state.connection || {};
  const live = Boolean(conn.live);
  const connected = Boolean(conn.connected);
  const hasToken = Boolean(conn.has_token);
  const title = live ? 'Live connection' : connected ? 'Bridge offline' : hasToken ? 'Waiting for first sync' : 'Connect your MT5 terminal';
  const sub = live
    ? `Account ${conn.account_login_masked || ''} is streaming from MetaTrader 5. Data refreshes automatically.`
    : connected
      ? 'The last sync worked, but the bridge has not checked in for a while. Start it on the PC where MT5 is running.'
      : hasToken
        ? 'Your sync token exists. Run the bridge next to your logged-in MT5 terminal to bring your trades in.'
        : 'Generate a token, run the bridge on the PC where MT5 is open, and your journal fills itself.';

  const tokenBlock = state.tokenJustCreated
    ? `
      <div class="token-box">
        <div class="token-box-label"><span>New sync token · shown once</span><button type="button" class="btn btn-xs" style="background:rgba(255,255,255,.1);color:#fff;border-color:rgba(255,255,255,.16)" data-action="hide-token">Hide</button></div>
        <div class="token-value"><code>${esc(state.tokenJustCreated)}</code><button type="button" class="token-copy" data-action="copy-token" aria-label="Copy sync token" title="Copy token">${icon('copy')}</button></div>
      </div>
      <div class="token-box" style="margin-top:8px">
        <div class="token-box-label"><span>bridge/config.json</span><button type="button" class="token-copy" data-action="copy-config" aria-label="Copy bridge config" title="Copy config">${icon('copy')}</button></div>
        <pre class="token-json"><code>${esc(bridgeConfigSnippet(state.tokenJustCreated))}</code></pre>
      </div>
      <p class="token-warning">Copy the token now. For security it will not be shown again after you leave or hide it.</p>`
    : hasToken
      ? `<div class="token-box">
          <div class="token-box-label"><span>Sync token</span><span>${esc(conn.token_prefix || '')}…</span></div>
          <div class="token-value"><code>${esc(conn.token_prefix || '')}<span class="token-mask">••••••••••••</span></code></div>
        </div>
        <div class="download-row"><button type="button" class="btn btn-ghost btn-sm" data-action="generate-token">${icon('sync')} Rotate sync token</button></div>
        <p class="form-hint">The full token is only shown when it is created. Rotating it immediately disconnects the old bridge.</p>`
      : `<div class="download-row"><button type="button" class="btn btn-primary btn-sm" data-action="generate-token">${icon('bolt')} Generate sync token</button></div>`;

  const details = [
    ['Account', conn.account_login_masked || '—'],
    ['Broker', conn.company || '—'],
    ['Server', conn.server || '—'],
    ['Currency / leverage', conn.currency ? `${conn.currency}${conn.leverage ? ` · 1:${conn.leverage}` : ''}` : '—'],
    ['Terminal', conn.terminal_name ? `${conn.terminal_name}${conn.terminal_build ? ` · build ${conn.terminal_build}` : ''}` : '—'],
    ['Last sync', conn.last_sync_at ? `${fmtRelative(conn.last_sync_at)} · ${fmtDateTime(conn.last_sync_at)}` : 'Never'],
  ];

  return `
    <div class="page-head">
      <div>
        <p class="eyebrow">MT5 Sync</p>
        <h1>Bring your terminal into your journal</h1>
        <p class="page-sub">A small read-only bridge reads your running MetaTrader 5 terminal and pushes the data here. No broker password needed.</p>
      </div>
    </div>

    <div class="sync-grid">
      <div>
        <section class="card status-card">
          <div class="status-top">
            <span class="status-orb ${live ? 'live' : ''}">${icon('sync')}</span>
            <div><h2 class="status-title">${esc(title)}</h2><p class="status-sub">${esc(sub)}</p></div>
          </div>
          <div class="detail-grid">
            ${details.map(([label, value]) => `<div class="detail-item"><span>${esc(label)}</span><strong title="${esc(value)}">${esc(value)}</strong></div>`).join('')}
          </div>
        </section>

        <section class="sync-notes">
          <h3>What the bridge reads</h3>
          <ul>
            <li>${icon('check')}<span>Account balance, equity, margin and free margin.</span></li>
            <li>${icon('check')}<span>Open positions with floating P&amp;L, SL and TP.</span></li>
            <li>${icon('check')}<span>Closed trades with entry/exit, volume, commission, swap, fee and net P&amp;L.</span></li>
            <li>${icon('shield')}<span>It never sees or stores your MT5 password, investor password or card details, and it cannot place trades.</span></li>
          </ul>
        </section>
      </div>

      <section class="card steps-card">
        <div class="card-head">
          <div><h2 class="card-title">Set up in three steps</h2><p class="card-sub">Takes about a minute on the PC that runs MT5.</p></div>
        </div>
        <div class="step">
          <span class="step-num">1</span>
          <div>
            <h4>Keep MetaTrader 5 open and logged in</h4>
            <p>The bridge attaches to the already-running terminal on this Windows PC. Use a demo or live account — both work. The official <span class="inline-code">MetaTrader5</span> Python package is required (<span class="inline-code">pip install -r requirements.txt</span>).</p>
          </div>
        </div>
        <div class="step">
          <span class="step-num">2</span>
          <div>
            <h4>Create your sync token</h4>
            <p>This token authenticates the bridge to your journal. It is stored hashed on the server and is safe to rotate at any time.</p>
            ${tokenBlock}
          </div>
        </div>
        <div class="step">
          <span class="step-num">3</span>
          <div>
            <h4>Start the bridge next to MT5</h4>
            <p>Download the bridge files into one folder. After creating your token in step 2, press the copy button on the config block, then double-click <span class="inline-code">connect.bat</span> — it writes <span class="inline-code">config.json</span>, stops any old bridge and starts a new one. (Or paste the block into <span class="inline-code">config.json</span> yourself and run <span class="inline-code">start-mt5-sync.bat</span>.) Leave the window open while you trade.</p>
            <div class="download-row">
              <a href="/download/connect-bat.txt" download="connect.bat">${icon('download')} connect.bat</a>
              <a href="/download/connect.py" download>${icon('download')} connect.py</a>
              <a href="/download/mt5_sync.py" download>${icon('download')} mt5_sync.py</a>
              <a href="/download/start-mt5-sync-bat.txt" download="start-mt5-sync.bat">${icon('download')} start-mt5-sync.bat</a>
              <a href="/download/requirements.txt" download>${icon('download')} requirements.txt</a>
              <a href="/download/config.example.json" download>${icon('download')} config.example.json</a>
            </div>
            <p class="form-hint" style="margin-top:10px">On this PC the bridge already lives in <span class="inline-code">bridge/</span> — after copying the config block, just double-click <span class="inline-code">bridge\\connect.bat</span>.</p>
          </div>
        </div>
      </section>
    </div>`;
}

// ---------------------------------------------------------------------------
// Settings page
// ---------------------------------------------------------------------------

function renderSettingsPage() {
  const u = state.user;
  const cov = journalCoverage();
  const counts = computeCounts(state.trades);
  return `
    <div class="page-head">
      <div>
        <p class="eyebrow">Settings</p>
        <h1>Account &amp; data</h1>
        <p class="page-sub">Manage your profile, password and exported journal data.</p>
      </div>
    </div>
    <div class="settings-grid">
      <section class="card settings-card">
        <h3>Profile</h3>
        <p>Your name and sign-in email. You can change both at any time.</p>
        <form id="profile-form" novalidate>
          <label class="field"><span>Name</span><input type="text" name="name" maxlength="60" value="${esc(u.name)}" autocomplete="name" required></label>
          <label class="field"><span>Email</span><input type="email" name="email" value="${esc(u.email)}" autocomplete="email" required></label>
          <div class="form-error" id="profile-error" role="alert" hidden></div>
          <button type="submit" class="btn btn-primary btn-sm">Save profile</button>
        </form>
      </section>

      <section class="card settings-card">
        <h3>Change password</h3>
        <p>Use at least 8 characters. Other signed-in sessions will be signed out.</p>
        <form id="password-form" novalidate>
          <label class="field"><span>Current password</span><input type="password" name="current" autocomplete="current-password" required></label>
          <label class="field"><span>New password</span><input type="password" name="next" autocomplete="new-password" minlength="8" required></label>
          <label class="field"><span>Confirm new password</span><input type="password" name="confirm" autocomplete="new-password" minlength="8" required></label>
          <div class="form-error" id="password-error" role="alert" hidden></div>
          <div class="form-success" id="password-success" hidden></div>
          <button type="submit" class="btn btn-primary btn-sm">Update password</button>
        </form>
      </section>

      <section class="card settings-card settings-full">
        <h3>Journal data</h3>
        <p>Everything here lives in your own account. Export a JSON backup at any time.</p>
        <div class="data-stats">
          <div class="data-stat"><span>Closed trades</span><strong>${nf0.format(counts.closed)}</strong></div>
          <div class="data-stat"><span>Open positions</span><strong>${nf0.format(counts.open)}</strong></div>
          <div class="data-stat"><span>Reviewed trades</span><strong>${nf0.format(cov.written)}</strong></div>
        </div>
        <div style="display:flex;gap:9px;flex-wrap:wrap">
          <button type="button" class="btn btn-ghost btn-sm" data-action="export-data">${icon('download')} Export journal (JSON)</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="logout">${icon('logout')} Sign out</button>
        </div>
      </section>
    </div>
    <div class="disclaimer">
      <strong>A note on scope.</strong> PipLens is a personal trading journal and analytics tool. It does not place, modify or close trades, and nothing in it is investment advice. Trading involves substantial risk; past performance does not guarantee future results. MT5 data is provided as reported by your terminal and broker.
    </div>`;
}

// ---------------------------------------------------------------------------
// Router / page render
// ---------------------------------------------------------------------------

function currentRoute() {
  const h = location.hash.replace(/^#\/?/, '').split('?')[0];
  return ROUTES.includes(h) ? h : 'overview';
}

function renderRoute() {
  if (!state.user) return;
  state.route = currentRoute();
  updateChrome();
  updateNav();
  const page = $('#page');
  if (!page) return;
  if (state.route === 'overview') page.innerHTML = renderOverview();
  else if (state.route === 'trades') page.innerHTML = renderTradesPage();
  else if (state.route === 'journal') page.innerHTML = renderJournalPage();
  else if (state.route === 'sync') page.innerHTML = renderSyncPage();
  else if (state.route === 'settings') page.innerHTML = renderSettingsPage();
}

// ---------------------------------------------------------------------------
// Drawer (trade detail + journal editor)
// ---------------------------------------------------------------------------

function findTrade(id) {
  return state.trades.find((t) => t.id === id) || null;
}

function openTrade(id) {
  const trade = findTrade(id);
  if (!trade) return;
  state.selectedTradeId = id;
  state.drawerDirty = false;
  renderDrawer(trade);
  document.body.classList.add('no-scroll');
}

function renderDrawer(t) {
  const root = $('#drawer-root');
  if (!root) return;
  const open = t.status === 'open';
  const net = n(t.net_profit);
  const written = isWritten(t);
  const rating = t.rating ? Number(t.rating) : 0;
  const plan = t.followed_plan === null || t.followed_plan === undefined ? '' : t.followed_plan ? '1' : '0';
  const emotions = ['Calm', 'Confident', 'Focused', 'Patient', 'FOMO', 'Revenge', 'Fearful', 'Greedy', 'Bored', 'Neutral', 'Other'];
  if (t.emotion && !emotions.includes(t.emotion)) emotions.push(t.emotion);
  const setupList = SETUP_SUGGESTIONS.slice();
  if (t.setup && !setupList.includes(t.setup)) setupList.push(t.setup);
  const detailRows = [
    ['Opened', fmtDateTime(t.open_time)],
    [open ? 'Status' : 'Closed', open ? 'Open position' : fmtDateTime(t.close_time)],
    ['Volume', `${fmtVol(t.volume)} lots`],
    [open ? 'Holding' : 'Duration', open ? '—' : fmtDuration(t.duration_sec)],
    ['Entry price', fmtPrice(t.open_price)],
    [open ? 'Current price' : 'Exit price', open ? fmtPrice(t.current_price) : fmtPrice(t.close_price)],
    ['Stop loss', fmtPrice(t.sl)],
    ['Take profit', fmtPrice(t.tp)],
  ];
  const extraRows = [];
  if (t.comment) extraRows.push(['Broker comment', t.comment]);
  if (t.magic) extraRows.push(['Magic number', String(t.magic)]);

  root.innerHTML = `
    <div class="drawer-overlay" data-action="close-drawer"></div>
    <aside class="drawer" role="dialog" aria-modal="true" aria-label="Trade details">
      <div class="drawer-head">
        <div class="drawer-head-info">
          <strong><span class="side-pill ${esc(t.side)}">${esc(t.side)}</span> ${esc(t.symbol)} <span class="muted" style="font-weight:500">#${esc(t.ticket)}</span></strong>
          <span>${open ? 'Open position · floating P&L' : 'Closed trade · synced from MT5'}</span>
        </div>
        <button type="button" class="icon-btn" data-action="close-drawer" aria-label="Close details">${icon('close')}</button>
      </div>
      <div class="drawer-body">
        <div class="trade-hero">
          <div>
            <div class="trade-hero-label">${open ? 'Floating P&L' : 'Net P&L'}</div>
            <div class="trade-hero-value ${pnlClass(net)}">${esc(fmtSigned(net))} <span style="font-family:var(--font-ui);font-size:13px;font-weight:600;letter-spacing:.04em;color:rgba(232,243,234,.6)">${esc(currency())}</span></div>
          </div>
          <div class="trade-hero-breakdown">
            <div>Gross <strong>${esc(fmtSigned(t.profit))}</strong></div>
            <div>Commission <strong>${esc(fmtSigned(t.commission))}</strong> · Swap <strong>${esc(fmtSigned(t.swap))}</strong></div>
            <div>Fee <strong>${esc(fmtSigned(t.fee))}</strong></div>
          </div>
        </div>

        <div class="detail-grid-2">
          ${detailRows.map(([label, value]) => `<div class="detail-cell"><span>${esc(label)}</span><strong class="num">${esc(value)}</strong></div>`).join('')}
          ${extraRows.map(([label, value]) => `<div class="detail-cell full"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('')}
        </div>

        <form class="journal-form" id="journal-form" novalidate>
          <div class="journal-form-head">
            <h3>Journal entry</h3>
            <span class="chip ${written ? 'chip-green' : 'chip-neutral'}" id="journal-state-chip">${written ? 'Reviewed' : 'Not reviewed'}</span>
          </div>
          <div class="journal-form-grid">
            <label class="field">
              <span>Setup</span>
              <input type="text" id="j-setup" list="setup-list" maxlength="160" placeholder="e.g. London breakout retest" value="${esc(t.setup || '')}">
              <datalist id="setup-list">${setupList.map((s) => `<option value="${esc(s)}"></option>`).join('')}</datalist>
            </label>
            <label class="field">
              <span>Emotion</span>
              <select id="j-emotion">${['<option value="">Not recorded</option>'].concat(emotions.map((e) => `<option value="${esc(e)}" ${t.emotion === e ? 'selected' : ''}>${esc(e)}</option>`)).join('')}</select>
            </label>
            <div class="field">
              <span>Followed your plan?</span>
              <div class="plan-toggle" role="group" aria-label="Followed your plan">
                <button type="button" data-action="plan" data-value="" class="${plan === '' ? 'active' : ''}">Not set</button>
                <button type="button" data-action="plan" data-value="1" class="${plan === '1' ? 'active' : ''}">Yes</button>
                <button type="button" data-action="plan" data-value="0" class="${plan === '0' ? 'active' : ''}">No</button>
              </div>
              <input type="hidden" id="j-plan" value="${plan}">
            </div>
            <div class="field">
              <span>Execution rating</span>
              <div class="rating-row" role="group" aria-label="Execution rating from 1 to 5 stars">
                ${[1, 2, 3, 4, 5].map((i) => `<button type="button" class="rating-star ${rating >= i ? 'on' : ''}" data-action="rate" data-value="${i}" aria-label="${i} star${i > 1 ? 's' : ''}">★</button>`).join('')}
              </div>
              <input type="hidden" id="j-rating" value="${rating || ''}">
            </div>
            <label class="field full">
              <span>Tags <em style="font-weight:400;color:var(--faint);font-style:normal">— comma separated</em></span>
              <input type="text" id="j-tags" maxlength="240" placeholder="breakout, london, patience" value="${esc((t.tags || []).join(', '))}">
            </label>
            <label class="field full">
              <span>Mistake or lesson</span>
              <input type="text" id="j-mistake" maxlength="160" placeholder="One thing to do differently next time" value="${esc(t.mistake || '')}">
            </label>
            <label class="field full">
              <span>Notes</span>
              <textarea id="j-notes" maxlength="5000" placeholder="What did you see? Why did you enter? How did you manage the trade? What would you repeat?">${esc(t.notes || '')}</textarea>
            </label>
          </div>
        </form>
      </div>
      <div class="drawer-foot">
        <span class="drawer-foot-note" id="drawer-note">${t.journal_updated_at ? `Last saved ${esc(fmtRelative(t.journal_updated_at))}` : 'Nothing saved yet'}</span>
        <div style="display:flex;gap:8px;flex:none">
          <button type="button" class="btn btn-ghost btn-sm" data-action="close-drawer">Close</button>
          <button type="button" class="btn btn-primary btn-sm" data-action="save-journal">Save journal</button>
        </div>
      </div>
    </aside>`;
}

function closeDrawer(force = false) {
  if (!state.selectedTradeId) return;
  if (!force && state.drawerDirty) {
    if (!window.confirm('Discard your unsaved journal changes?')) return;
  }
  const root = $('#drawer-root');
  if (root) root.innerHTML = '';
  document.body.classList.remove('no-scroll');
  state.selectedTradeId = null;
  state.drawerDirty = false;
  if (state.pendingRefresh) {
    state.pendingRefresh = false;
    refreshData();
  }
}

function markDrawerDirty() {
  if (!state.drawerDirty) {
    state.drawerDirty = true;
    const note = $('#drawer-note');
    if (note) note.textContent = 'Unsaved changes';
    const chip = $('#journal-state-chip');
    if (chip) {
      chip.textContent = 'Unsaved';
      chip.className = 'chip chip-amber';
    }
  }
}

async function saveJournal() {
  const id = state.selectedTradeId;
  if (!id) return;
  const btn = $('[data-action="save-journal"]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Saving…';
  }
  const tags = ($('#j-tags').value || '')
    .split(',')
    .map((s) => s.trim().replace(/^#/, ''))
    .filter(Boolean)
    .slice(0, 12);
  const ratingVal = $('#j-rating').value;
  const planVal = $('#j-plan').value;
  const payload = {
    setup: $('#j-setup').value,
    emotion: $('#j-emotion').value,
    mistake: $('#j-mistake').value,
    notes: $('#j-notes').value,
    tags,
    rating: ratingVal ? Number(ratingVal) : null,
    followed_plan: planVal === '' ? null : planVal === '1',
  };
  try {
    const data = await api(`/api/trades/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
    const idx = state.trades.findIndex((t) => t.id === id);
    if (idx >= 0) state.trades[idx] = data.trade;
    state.drawerDirty = false;
    const note = $('#drawer-note');
    if (note) note.textContent = 'Saved just now';
    const chip = $('#journal-state-chip');
    if (chip) {
      const reviewed = isWritten(data.trade);
      chip.textContent = reviewed ? 'Reviewed' : 'Not reviewed';
      chip.className = `chip ${reviewed ? 'chip-green' : 'chip-neutral'}`;
    }
    renderRoute();
    showToast('Journal entry saved');
  } catch (err) {
    showToast(err.message || 'Could not save the journal entry.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Save journal';
    }
  }
}

// ---------------------------------------------------------------------------
// Sync actions
// ---------------------------------------------------------------------------

async function generateToken() {
  if (state.connection && state.connection.has_token) {
    const ok = window.confirm('Rotating the token will disconnect the currently configured bridge. Continue?');
    if (!ok) return;
  }
  try {
    const data = await api('/api/mt5/token', { method: 'POST' });
    state.connection = data.connection || state.connection;
    state.tokenJustCreated = data.token;
    renderRoute();
    showToast('New sync token created');
  } catch (err) {
    showToast(err.message || 'Could not create a sync token.', 'error');
  }
}

async function copyText(text, successMessage) {
  if (!text) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(successMessage || 'Copied to clipboard');
  } catch {
    showToast('Could not copy automatically. Select the text and copy it manually.', 'error');
  }
}

function exportData() {
  const payload = {
    app: 'PipLens',
    exported_at: new Date().toISOString(),
    user: { name: state.user.name, email: state.user.email },
    connection: state.connection,
    trades: state.trades,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `piplens-journal-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Journal export downloaded');
}

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------

function showToast(message, type = 'success') {
  const root = $('#toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'error' : ''}`;
  el.innerHTML = `${icon(type === 'error' ? 'close' : 'check')}<span>${esc(message)}</span>`;
  root.appendChild(el);
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

function handleActionClick(el, event) {
  const action = el.dataset.action;
  if (!action) return;
  if (action === 'open-trade') {
    event.preventDefault();
    openTrade(Number(el.dataset.id));
  } else if (action === 'close-drawer') {
    closeDrawer();
  } else if (action === 'save-journal') {
    saveJournal();
  } else if (action === 'rate') {
    const val = Number(el.dataset.value);
    const hidden = $('#j-rating');
    if (!hidden) return;
    const next = Number(hidden.value) === val ? '' : String(val);
    hidden.value = next;
    $$('.rating-star').forEach((b) => b.classList.toggle('on', Number(b.dataset.value) <= Number(next || 0)));
    markDrawerDirty();
  } else if (action === 'plan') {
    const hidden = $('#j-plan');
    if (!hidden) return;
    hidden.value = el.dataset.value;
    $$('.plan-toggle [data-action="plan"]').forEach((b) => b.classList.toggle('active', b.dataset.value === el.dataset.value));
    markDrawerDirty();
  } else if (action === 'period') {
    state.overviewPeriod = el.dataset.period;
    renderRoute();
  } else if (action === 'trade-page') {
    const page = Number(el.dataset.page);
    if (!Number.isFinite(page)) return;
    state.tradeFilters.page = page;
    updateTradeResults();
    const box = $('#trade-results');
    if (box) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else if (action === 'reset-filters') {
    state.tradeFilters = { q: '', result: 'all', side: 'all', status: 'all', period: 'all', journal: 'all', page: 1 };
    renderRoute();
  } else if (action === 'journal-tab') {
    state.journalFilter = el.dataset.tab || 'all';
    state.journalLimit = JOURNAL_PAGE;
    updateJournalResults();
  } else if (action === 'journal-more') {
    state.journalLimit += JOURNAL_PAGE;
    updateJournalResults();
  } else if (action === 'generate-token') {
    generateToken();
  } else if (action === 'hide-token') {
    state.tokenJustCreated = null;
    renderRoute();
  } else if (action === 'copy-token') {
    copyText(state.tokenJustCreated, 'Sync token copied');
  } else if (action === 'copy-config') {
    const cfg = bridgeConfigSnippet(state.tokenJustCreated);
    copyText(cfg, 'Bridge config copied');
  } else if (action === 'logout') {
    handleLogout();
  } else if (action === 'export-data') {
    exportData();
  }
}

function bindEvents() {
  if (state.bound) return;
  state.bound = true;

  document.addEventListener('click', (event) => {
    const tabBtn = event.target.closest('[data-auth-tab]');
    if (tabBtn) {
      setAuthTab(tabBtn.dataset.authTab);
      return;
    }
    const el = event.target.closest('[data-action]');
    if (el) handleActionClick(el, event);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.selectedTradeId) {
      closeDrawer();
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && event.target && event.target.matches && event.target.matches('tr[data-action="open-trade"]')) {
      event.preventDefault();
      openTrade(Number(event.target.dataset.id));
    }
  });

  document.addEventListener('input', (event) => {
    const target = event.target;
    if (!target || !target.id) return;
    if (target.id === 'trade-search') {
      state.tradeFilters.q = target.value;
      state.tradeFilters.page = 1;
      updateTradeResults();
    } else if (target.id === 'journal-search') {
      state.journalSearch = target.value;
      state.journalLimit = JOURNAL_PAGE;
      updateJournalResults();
    } else if (target.closest('#journal-form')) {
      markDrawerDirty();
    }
  });

  document.addEventListener('change', (event) => {
    const target = event.target;
    if (!target) return;
    if (target.matches && target.matches('[data-trade-filter]')) {
      const key = target.dataset.tradeFilter;
      if (key in state.tradeFilters) {
        state.tradeFilters[key] = target.value;
        state.tradeFilters.page = 1;
        updateTradeResults();
      }
    } else if (target.closest && target.closest('#journal-form')) {
      markDrawerDirty();
    }
  });

  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!form || !form.id) return;
    if (form.id === 'login-form') {
      event.preventDefault();
      handleLoginSubmit(form);
    } else if (form.id === 'register-form') {
      event.preventDefault();
      handleRegisterSubmit(form);
    } else if (form.id === 'journal-form') {
      event.preventDefault();
      saveJournal();
    } else if (form.id === 'profile-form') {
      event.preventDefault();
      const name = form.name.value.trim();
      const email = form.email.value.trim();
      const errEl = $('#profile-error');
      if (errEl) errEl.hidden = true;
      if (!name) {
        if (errEl) { errEl.textContent = 'Enter your name.'; errEl.hidden = false; }
        return;
      }
      if (!email) {
        if (errEl) { errEl.textContent = 'Enter your email address.'; errEl.hidden = false; }
        return;
      }
      try {
        const data = await api('/api/auth/profile', { method: 'PATCH', body: JSON.stringify({ name, email }) });
        state.user = data.user;
        renderRoute();
        showToast('Profile updated');
      } catch (err) {
        if (errEl) { errEl.textContent = err.message || 'Could not update profile.'; errEl.hidden = false; }
        else showToast(err.message || 'Could not update profile.', 'error');
      }
    } else if (form.id === 'password-form') {
      event.preventDefault();
      const errEl = $('#password-error');
      const okEl = $('#password-success');
      if (errEl) errEl.hidden = true;
      if (okEl) okEl.hidden = true;
      const current = form.current.value;
      const next = form.next.value;
      const confirm = form.confirm.value;
      if (!current) {
        if (errEl) { errEl.textContent = 'Enter your current password.'; errEl.hidden = false; }
        return;
      }
      if (next.length < 8) {
        if (errEl) { errEl.textContent = 'New password must be at least 8 characters.'; errEl.hidden = false; }
        return;
      }
      if (next !== confirm) {
        if (errEl) { errEl.textContent = 'The two new passwords do not match.'; errEl.hidden = false; }
        return;
      }
      const btn = form.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      try {
        await api('/api/auth/password', { method: 'POST', body: JSON.stringify({ current_password: current, new_password: next }) });
        form.reset();
        if (okEl) { okEl.textContent = 'Password updated. Other sessions have been signed out.'; okEl.hidden = false; }
        showToast('Password updated');
      } catch (err) {
        if (errEl) { errEl.textContent = err.message || 'Could not update password.'; errEl.hidden = false; }
      } finally {
        if (btn) btn.disabled = false;
      }
    }
  });

  window.addEventListener('hashchange', () => {
    if (state.selectedTradeId) closeDrawer(true);
    if (state.user) {
      renderRoute();
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.user) pollStatus();
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function init() {
  bindEvents();
  setAuthTab('login');
  try {
    const me = await api('/api/auth/me', { timeout: 15000 });
    if (me.user) {
      state.user = me.user;
      await loadBootstrap();
    } else {
      showAuth('login');
    }
  } catch (err) {
    if (err && err.status && err.status !== 401) {
      showAuth('login', 'We could not reach the server. Please refresh and try again.');
    } else if (err && !err.status) {
      showAuth('login', 'We could not reach the server. Please refresh and try again.');
    } else {
      showAuth('login');
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
