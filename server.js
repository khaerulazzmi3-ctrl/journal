'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'journal.db');
const SESSION_COOKIE = 'tj_session';
const SESSION_DAYS = 30;
const LIVE_WINDOW_MS = 75 * 1000;

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

  CREATE TABLE IF NOT EXISTS mt5_connections (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    account_login INTEGER,
    account_name TEXT,
    server TEXT,
    company TEXT,
    currency TEXT,
    leverage INTEGER,
    balance REAL,
    equity REAL,
    margin REAL,
    margin_free REAL,
    margin_level REAL,
    trade_mode INTEGER,
    trade_allowed INTEGER,
    terminal_connected INTEGER,
    terminal_build INTEGER,
    terminal_name TEXT,
    last_sync_at TEXT,
    last_sync_status TEXT NOT NULL DEFAULT 'never',
    last_sync_message TEXT,
    bridge_version TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    record_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('closed', 'open')),
    ticket INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    volume REAL NOT NULL DEFAULT 0,
    open_time TEXT,
    close_time TEXT,
    open_price REAL,
    close_price REAL,
    current_price REAL,
    sl REAL,
    tp REAL,
    commission REAL NOT NULL DEFAULT 0,
    swap REAL NOT NULL DEFAULT 0,
    fee REAL NOT NULL DEFAULT 0,
    profit REAL NOT NULL DEFAULT 0,
    net_profit REAL NOT NULL DEFAULT 0,
    duration_sec INTEGER,
    comment TEXT,
    magic INTEGER DEFAULT 0,
    last_seen_sync TEXT,
    notes TEXT NOT NULL DEFAULT '',
    setup TEXT NOT NULL DEFAULT '',
    emotion TEXT NOT NULL DEFAULT '',
    mistake TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    rating INTEGER,
    followed_plan INTEGER,
    journal_updated_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(user_id, record_key)
  );
  CREATE INDEX IF NOT EXISTS idx_trades_user_status ON trades(user_id, status);
  CREATE INDEX IF NOT EXISTS idx_trades_user_close ON trades(user_id, close_time DESC);
  CREATE INDEX IF NOT EXISTS idx_trades_user_symbol ON trades(user_id, symbol);
`);

// Lightweight migration for databases created before current_price was added.
try {
  const tradeCols = db.prepare('PRAGMA table_info(trades)').all().map((c) => c.name);
  if (!tradeCols.includes('current_price')) {
    db.exec('ALTER TABLE trades ADD COLUMN current_price REAL');
  }
} catch (err) {
  console.error('[migration]', err.message);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowIso() {
  return new Date().toISOString();
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', body.length);
  res.end(body);
}

function fail(res, status, message) {
  json(res, status, { error: message });
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function isSecureRequest(req) {
  return req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted);
}

function setSessionCookie(req, res, token) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_DAYS * 24 * 60 * 60}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > limitBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      reject(err);
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limitBytes) {
        done = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('Request body must be a JSON object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'hex');
    const expected = Buffer.from(parts[5], 'hex');
    const actual = crypto.scryptSync(password, salt, expected.length, { N, r, p });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function validateEmail(email) {
  return typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function validatePassword(password) {
  return typeof password === 'string' && password.length >= 8 && password.length <= 128;
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.replace(/\u0000/g, '').trim().slice(0, maxLen);
}

function publicUser(row) {
  return { id: row.id, email: row.email, name: row.name, created_at: row.created_at };
}

function maskLogin(login) {
  if (login === null || login === undefined) return null;
  const s = String(login);
  if (s.length <= 4) return '••••';
  return `${'•'.repeat(Math.min(6, s.length - 4))}${s.slice(-4)}`;
}

function getUserFromRequest(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.name, u.created_at, s.token_hash, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(sha256(token));
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(row.token_hash);
    return null;
  }
  return row;
}

function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const created = nowIso();
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    userId,
    created,
    expires
  );
  setSessionCookie(req, res, token);
  return token;
}

function requireUser(req, res) {
  const user = getUserFromRequest(req);
  if (!user) {
    fail(res, 401, 'Please sign in to continue.');
    return null;
  }
  return user;
}

// Simple in-memory brute-force guard for login attempts.
const loginFailures = new Map();
function loginKey(req, email) {
  return `${req.socket.remoteAddress || 'unknown'}:${email}`;
}
function isLoginBlocked(key) {
  const entry = loginFailures.get(key);
  if (!entry) return false;
  if (entry.resetAt <= Date.now()) {
    loginFailures.delete(key);
    return false;
  }
  return entry.count >= 12;
}
function noteLoginFailure(key) {
  const now = Date.now();
  const entry = loginFailures.get(key);
  if (!entry || entry.resetAt <= now) {
    loginFailures.set(key, { count: 1, resetAt: now + 10 * 60 * 1000 });
  } else {
    entry.count += 1;
  }
}
function clearLoginFailures(key) {
  loginFailures.delete(key);
}

// ---------------------------------------------------------------------------
// Trade helpers
// ---------------------------------------------------------------------------

const TRADE_COLUMNS = `id, record_key, status, ticket, symbol, side, volume,
  open_time, close_time, open_price, close_price, current_price, sl, tp,
  commission, swap, fee, profit, net_profit, duration_sec, comment, magic,
  notes, setup, emotion, mistake, tags, rating, followed_plan, journal_updated_at,
  created_at, updated_at`;

function hydrateTrade(row) {
  if (!row) return null;
  let tags = [];
  try {
    const parsed = JSON.parse(row.tags || '[]');
    if (Array.isArray(parsed)) tags = parsed.filter((t) => typeof t === 'string');
  } catch {
    tags = [];
  }
  return {
    ...row,
    tags,
    followed_plan: row.followed_plan === null || row.followed_plan === undefined ? null : Boolean(row.followed_plan),
  };
}

function slimTrade(trade) {
  // Internal bookkeeping columns the browser never reads - dropped to keep the
  // bootstrap payload small on slow connections.
  const { record_key, created_at, updated_at, ...rest } = trade;
  return rest;
}

function getConnectionRow(userId) {
  return db.prepare('SELECT * FROM mt5_connections WHERE user_id = ?').get(userId) || null;
}

function safeConnection(row) {
  if (!row) {
    return {
      has_token: false,
      token_prefix: null,
      connected: false,
      live: false,
      account_login_masked: null,
      account_name: null,
      server: null,
      company: null,
      currency: null,
      leverage: null,
      balance: null,
      equity: null,
      margin: null,
      margin_free: null,
      margin_level: null,
      trade_mode: null,
      trade_allowed: null,
      terminal_connected: null,
      terminal_build: null,
      terminal_name: null,
      last_sync_at: null,
      last_sync_status: 'never',
      last_sync_message: null,
      bridge_version: null,
    };
  }
  const lastMs = row.last_sync_at ? new Date(row.last_sync_at).getTime() : 0;
  const connected = Boolean(row.last_sync_at) && row.last_sync_status === 'ok';
  const live = connected && Date.now() - lastMs <= LIVE_WINDOW_MS && Boolean(row.terminal_connected);
  return {
    has_token: true,
    token_prefix: row.token_prefix,
    connected,
    live,
    account_login_masked: maskLogin(row.account_login),
    account_name: row.account_name || null,
    server: row.server || null,
    company: row.company || null,
    currency: row.currency || null,
    leverage: row.leverage ?? null,
    balance: row.balance ?? null,
    equity: row.equity ?? null,
    margin: row.margin ?? null,
    margin_free: row.margin_free ?? null,
    margin_level: row.margin_level ?? null,
    trade_mode: row.trade_mode ?? null,
    trade_allowed: row.trade_allowed === null || row.trade_allowed === undefined ? null : Boolean(row.trade_allowed),
    terminal_connected: row.terminal_connected === null || row.terminal_connected === undefined ? null : Boolean(row.terminal_connected),
    terminal_build: row.terminal_build ?? null,
    terminal_name: row.terminal_name || null,
    last_sync_at: row.last_sync_at || null,
    last_sync_status: row.last_sync_status || 'never',
    last_sync_message: row.last_sync_message || null,
    bridge_version: row.bridge_version || null,
  };
}

function safeNumber(value, fallback = 0) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function nullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeIso(value) {
  if (typeof value !== 'string' || !value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function normalizeTrade(raw, status) {
  if (!raw || typeof raw !== 'object') return null;
  const ticket = Number(raw.ticket);
  if (!Number.isFinite(ticket) || ticket <= 0) return null;
  const symbol = cleanText(String(raw.symbol || ''), 40).toUpperCase();
  if (!symbol) return null;
  const side = String(raw.side || '').toLowerCase();
  if (side !== 'buy' && side !== 'sell') return null;
  const openTime = normalizeIso(raw.open_time);
  if (!openTime) return null;
  const closeTime = status === 'closed' ? normalizeIso(raw.close_time) : null;
  if (status === 'closed' && !closeTime) return null;

  const volume = Math.max(0, safeNumber(raw.volume, 0));
  const profit = safeNumber(raw.profit, 0);
  const commission = safeNumber(raw.commission, 0);
  const swap = safeNumber(raw.swap, 0);
  const fee = safeNumber(raw.fee, 0);
  const net = raw.net_profit === undefined || raw.net_profit === null
    ? profit + commission + swap + fee
    : safeNumber(raw.net_profit, profit + commission + swap + fee);

  let duration = nullableNumber(raw.duration_sec);
  if (status === 'closed' && (duration === null || duration < 0)) {
    duration = Math.max(0, Math.round((new Date(closeTime).getTime() - new Date(openTime).getTime()) / 1000));
  }

  return {
    record_key: `${status}:${ticket}`,
    status,
    ticket: Math.trunc(ticket),
    symbol,
    side,
    volume,
    open_time: openTime,
    close_time: closeTime,
    open_price: nullableNumber(raw.open_price),
    close_price: status === 'closed' ? nullableNumber(raw.close_price) : null,
    current_price: status === 'open' ? nullableNumber(raw.current_price) : null,
    sl: nullableNumber(raw.sl),
    tp: nullableNumber(raw.tp),
    commission,
    swap,
    fee,
    profit,
    net_profit: net,
    duration_sec: duration === null ? null : Math.max(0, Math.round(duration)),
    comment: cleanText(String(raw.comment || ''), 200),
    magic: Math.trunc(safeNumber(raw.magic, 0)),
  };
}

function listTradesForUser(userId) {
  return db
    .prepare(
      `SELECT ${TRADE_COLUMNS} FROM trades
       WHERE user_id = ?
       ORDER BY COALESCE(close_time, open_time) DESC, id DESC`
    )
    .all(userId)
    .map(hydrateTrade);
}

function getTradeForUser(userId, id) {
  const row = db
    .prepare(`SELECT ${TRADE_COLUMNS} FROM trades WHERE user_id = ? AND id = ?`)
    .get(userId, id);
  return hydrateTrade(row);
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
  '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json' },
};

function sendStatic(req, res, entry) {
  const filePath = path.join(PUBLIC_DIR, entry.file);
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not found');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', entry.type);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', data.length);
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(data);
    }
  });
}

const DOWNLOAD_FILES = {
  '/download/mt5_sync.py': { file: path.join(ROOT, 'bridge', 'mt5_sync.py'), type: 'text/x-python; charset=utf-8', name: 'mt5_sync.py' },
  '/download/start-mt5-sync.bat': { file: path.join(ROOT, 'bridge', 'start-mt5-sync.bat'), type: 'application/octet-stream', name: 'start-mt5-sync.bat' },
  '/download/requirements.txt': { file: path.join(ROOT, 'bridge', 'requirements.txt'), type: 'text/plain; charset=utf-8', name: 'requirements.txt' },
  '/download/config.example.json': { file: path.join(ROOT, 'bridge', 'config.example.json'), type: 'application/json; charset=utf-8', name: 'config.example.json' },
  '/download/connect.bat': { file: path.join(ROOT, 'bridge', 'connect.bat'), type: 'application/octet-stream', name: 'connect.bat' },
  '/download/connect.py': { file: path.join(ROOT, 'bridge', 'connect.py'), type: 'text/x-python; charset=utf-8', name: 'connect.py' },
  // The published proxy refuses URLs ending in .bat, so the same files are also served
  // under a .txt path; Content-Disposition still saves them with their real .bat name.
  '/download/connect-bat.txt': { file: path.join(ROOT, 'bridge', 'connect.bat'), type: 'application/octet-stream', name: 'connect.bat' },
  '/download/start-mt5-sync-bat.txt': { file: path.join(ROOT, 'bridge', 'start-mt5-sync.bat'), type: 'application/octet-stream', name: 'start-mt5-sync.bat' },
};

function sendDownload(req, res, entry) {
  fs.readFile(entry.file, (err, data) => {
    if (err) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not found');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', entry.type);
    res.setHeader('Content-Disposition', `attachment; filename="${entry.name}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', data.length);
    res.end(data);
  });
}

// ---------------------------------------------------------------------------
// API handlers
// ---------------------------------------------------------------------------

async function handleRegister(req, res) {
  const body = await readBody(req, 32 * 1024);
  const email = normalizeEmail(body.email);
  const name = cleanText(body.name, 60);
  const password = body.password;
  if (!validateEmail(email)) return fail(res, 400, 'Enter a valid email address.');
  if (name.length < 1) return fail(res, 400, 'Enter your name.');
  if (!validatePassword(password)) return fail(res, 400, 'Password must be at least 8 characters.');

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return fail(res, 409, 'An account with this email already exists. Try signing in.');

  const createdAt = nowIso();
  let info;
  try {
    info = db
      .prepare('INSERT INTO users (email, name, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(email, name, hashPassword(password), createdAt);
  } catch (err) {
    if (String(err.message || '').includes('UNIQUE')) {
      return fail(res, 409, 'An account with this email already exists. Try signing in.');
    }
    throw err;
  }
  const userId = Number(info.lastInsertRowid);
  createSession(req, res, userId);
  const user = db.prepare('SELECT id, email, name, created_at FROM users WHERE id = ?').get(userId);
  return json(res, 201, { user: publicUser(user) });
}

async function handleLogin(req, res) {
  const body = await readBody(req, 32 * 1024);
  const email = normalizeEmail(body.email);
  const password = body.password;
  if (!validateEmail(email) || typeof password !== 'string' || !password) {
    return fail(res, 400, 'Enter your email and password.');
  }
  const key = loginKey(req, email);
  if (isLoginBlocked(key)) {
    return fail(res, 429, 'Too many sign-in attempts. Please wait 10 minutes and try again.');
  }
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  const valid = user ? verifyPassword(password, user.password_hash) : false;
  if (!valid) {
    noteLoginFailure(key);
    return fail(res, 401, 'Incorrect email or password.');
  }
  clearLoginFailures(key);
  createSession(req, res, user.id);
  return json(res, 200, { user: publicUser(user) });
}

function handleLogout(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  clearSessionCookie(req, res);
  return json(res, 200, { ok: true });
}

function handleMe(req, res) {
  const user = getUserFromRequest(req);
  return json(res, 200, { user: user ? publicUser(user) : null });
}

async function handleUpdateProfile(req, res) {
  const user = requireUser(req, res);
  if (!user) return;
  const body = await readBody(req, 16 * 1024);
  const name = cleanText(body.name, 60);
  const email = normalizeEmail(body.email !== undefined ? body.email : user.email);
  if (name.length < 1) return fail(res, 400, 'Enter your name.');
  if (!validateEmail(email)) return fail(res, 400, 'Enter a valid email address.');
  const clash = db.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').get(email, user.id);
  if (clash) return fail(res, 409, 'That email is already used by another account.');
  try {
    db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(name, email, user.id);
  } catch (err) {
    if (String(err.message || '').includes('UNIQUE')) {
      return fail(res, 409, 'That email is already used by another account.');
    }
    throw err;
  }
  const updated = db.prepare('SELECT id, email, name, created_at FROM users WHERE id = ?').get(user.id);
  return json(res, 200, { user: publicUser(updated) });
}

async function handleChangePassword(req, res) {
  const user = requireUser(req, res);
  if (!user) return;
  const body = await readBody(req, 32 * 1024);
  const current = body.current_password;
  const next = body.new_password;
  if (typeof current !== 'string' || !current) return fail(res, 400, 'Enter your current password.');
  if (!validatePassword(next)) return fail(res, 400, 'New password must be at least 8 characters.');
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  if (!verifyPassword(current, row.password_hash)) return fail(res, 401, 'Current password is incorrect.');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), user.id);
  const token = parseCookies(req)[SESSION_COOKIE];
  const keepHash = token ? sha256(token) : '';
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(user.id, keepHash);
  return json(res, 200, { ok: true });
}

function handleBootstrap(req, res) {
  const user = requireUser(req, res);
  if (!user) return;
  const connection = safeConnection(getConnectionRow(user.id));
  const trades = listTradesForUser(user.id).map(slimTrade);
  return json(res, 200, {
    user: publicUser(user),
    connection,
    trades,
    server_time: nowIso(),
  });
}

async function handleUpdateTrade(req, res, id) {
  const user = requireUser(req, res);
  if (!user) return;
  const tradeId = Number(id);
  if (!Number.isInteger(tradeId) || tradeId <= 0) return fail(res, 400, 'Invalid trade id.');
  const existing = db.prepare('SELECT id FROM trades WHERE user_id = ? AND id = ?').get(user.id, tradeId);
  if (!existing) return fail(res, 404, 'Trade not found.');

  const body = await readBody(req, 64 * 1024);
  const updates = [];
  const values = [];

  const textFields = [
    ['notes', 5000],
    ['setup', 160],
    ['emotion', 80],
    ['mistake', 160],
  ];
  for (const [field, maxLen] of textFields) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      updates.push(`${field} = ?`);
      values.push(cleanText(body[field], maxLen));
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'tags')) {
    if (!Array.isArray(body.tags)) return fail(res, 400, 'Tags must be a list.');
    const tags = [];
    for (const raw of body.tags.slice(0, 12)) {
      const tag = cleanText(String(raw || ''), 24).replace(/^#/, '');
      if (tag && !tags.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.push(tag);
    }
    updates.push('tags = ?');
    values.push(JSON.stringify(tags));
  }

  if (Object.prototype.hasOwnProperty.call(body, 'rating')) {
    if (body.rating === null || body.rating === '' || body.rating === undefined) {
      updates.push('rating = ?');
      values.push(null);
    } else {
      const rating = Number(body.rating);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return fail(res, 400, 'Rating must be between 1 and 5.');
      updates.push('rating = ?');
      values.push(rating);
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'followed_plan')) {
    if (body.followed_plan === null || body.followed_plan === undefined) {
      updates.push('followed_plan = ?');
      values.push(null);
    } else {
      updates.push('followed_plan = ?');
      values.push(body.followed_plan ? 1 : 0);
    }
  }

  if (updates.length === 0) return fail(res, 400, 'Nothing to update.');

  updates.push('journal_updated_at = ?');
  values.push(nowIso());
  values.push(user.id, tradeId);

  db.prepare(`UPDATE trades SET ${updates.join(', ')} WHERE user_id = ? AND id = ?`).run(...values);
  return json(res, 200, { trade: getTradeForUser(user.id, tradeId) });
}

function handleMt5Status(req, res) {
  const user = requireUser(req, res);
  if (!user) return;
  const counts = db
    .prepare(`SELECT SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) AS closed, SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open FROM trades WHERE user_id = ?`)
    .get(user.id);
  return json(res, 200, {
    connection: safeConnection(getConnectionRow(user.id)),
    trade_counts: { closed: Number(counts.closed || 0), open: Number(counts.open || 0) },
    server_time: nowIso(),
  });
}

function handleGenerateToken(req, res) {
  const user = requireUser(req, res);
  if (!user) return;
  const token = `mt5j_${crypto.randomBytes(24).toString('hex')}`;
  const tokenHash = sha256(token);
  const prefix = token.slice(0, 12);
  const now = nowIso();
  const existing = getConnectionRow(user.id);
  if (existing) {
    db.prepare('UPDATE mt5_connections SET token_hash = ?, token_prefix = ?, updated_at = ? WHERE user_id = ?').run(
      tokenHash,
      prefix,
      now,
      user.id
    );
  } else {
    db.prepare(
      `INSERT INTO mt5_connections (user_id, token_hash, token_prefix, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(user.id, tokenHash, prefix, now, now);
  }
  return json(res, 200, {
    token,
    token_prefix: prefix,
    connection: safeConnection(getConnectionRow(user.id)),
    message: 'Copy this token now. For security it will not be shown again.',
  });
}

async function handleIngest(req, res) {
  const provided = String(req.headers['x-sync-token'] || '').trim();
  if (!provided) return fail(res, 401, 'Missing sync token.');
  const conn = db.prepare('SELECT * FROM mt5_connections WHERE token_hash = ?').get(sha256(provided));
  if (!conn) return fail(res, 401, 'Invalid sync token.');

  const body = await readBody(req, 16 * 1024 * 1024);
  const account = body.account && typeof body.account === 'object' ? body.account : {};
  const terminal = body.terminal && typeof body.terminal === 'object' ? body.terminal : {};
  const now = nowIso();
  const syncTag = crypto.randomUUID();
  const bridgeVersion = cleanText(String(body.bridge_version || ''), 40) || null;
  const syncedAt = normalizeIso(body.synced_at) || now;

  const closed = body.closed_trades;
  const positions = body.positions;
  if (closed !== undefined && !Array.isArray(closed)) return fail(res, 400, 'closed_trades must be an array.');
  if (positions !== undefined && !Array.isArray(positions)) return fail(res, 400, 'positions must be an array.');
  if ((closed && closed.length > 15000) || (positions && positions.length > 2000)) {
    return fail(res, 413, 'Too many trades in one sync payload.');
  }

  const insertClosed = db.prepare(`
    INSERT INTO trades (
      user_id, record_key, status, ticket, symbol, side, volume,
      open_time, close_time, open_price, close_price, current_price, sl, tp,
      commission, swap, fee, profit, net_profit, duration_sec, comment, magic,
      last_seen_sync, created_at, updated_at
    ) VALUES (?, ?, 'closed', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, record_key) DO UPDATE SET
      ticket = excluded.ticket,
      symbol = excluded.symbol,
      side = excluded.side,
      volume = excluded.volume,
      open_time = excluded.open_time,
      close_time = excluded.close_time,
      open_price = excluded.open_price,
      close_price = excluded.close_price,
      current_price = excluded.current_price,
      sl = excluded.sl,
      tp = excluded.tp,
      commission = excluded.commission,
      swap = excluded.swap,
      fee = excluded.fee,
      profit = excluded.profit,
      net_profit = excluded.net_profit,
      duration_sec = excluded.duration_sec,
      comment = excluded.comment,
      magic = excluded.magic,
      last_seen_sync = excluded.last_seen_sync,
      updated_at = excluded.updated_at
  `);

  const insertOpen = db.prepare(`
    INSERT INTO trades (
      user_id, record_key, status, ticket, symbol, side, volume,
      open_time, close_time, open_price, close_price, current_price, sl, tp,
      commission, swap, fee, profit, net_profit, duration_sec, comment, magic,
      last_seen_sync, created_at, updated_at
    ) VALUES (?, ?, 'open', ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, record_key) DO UPDATE SET
      ticket = excluded.ticket,
      symbol = excluded.symbol,
      side = excluded.side,
      volume = excluded.volume,
      open_time = excluded.open_time,
      open_price = excluded.open_price,
      current_price = excluded.current_price,
      sl = excluded.sl,
      tp = excluded.tp,
      commission = excluded.commission,
      swap = excluded.swap,
      fee = excluded.fee,
      profit = excluded.profit,
      net_profit = excluded.net_profit,
      comment = excluded.comment,
      magic = excluded.magic,
      last_seen_sync = excluded.last_seen_sync,
      updated_at = excluded.updated_at
  `);

  let closedCount = 0;
  let openCount = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE mt5_connections SET
        account_login = ?, account_name = ?, server = ?, company = ?, currency = ?, leverage = ?,
        balance = ?, equity = ?, margin = ?, margin_free = ?, margin_level = ?,
        trade_mode = ?, trade_allowed = ?,
        terminal_connected = ?, terminal_build = ?, terminal_name = ?,
        last_sync_at = ?, last_sync_status = 'ok', last_sync_message = ?, bridge_version = ?, updated_at = ?
       WHERE user_id = ?`
    ).run(
      nullableNumber(account.login),
      cleanText(String(account.name || ''), 120) || null,
      cleanText(String(account.server || ''), 120) || null,
      cleanText(String(account.company || ''), 160) || null,
      cleanText(String(account.currency || ''), 12) || null,
      nullableNumber(account.leverage),
      nullableNumber(account.balance),
      nullableNumber(account.equity),
      nullableNumber(account.margin),
      nullableNumber(account.margin_free),
      nullableNumber(account.margin_level),
      nullableNumber(account.trade_mode),
      account.trade_allowed === undefined || account.trade_allowed === null ? null : account.trade_allowed ? 1 : 0,
      terminal.connected === undefined || terminal.connected === null ? null : terminal.connected ? 1 : 0,
      nullableNumber(terminal.build),
      cleanText(String(terminal.name || ''), 80) || null,
      syncedAt,
      null,
      bridgeVersion,
      now,
      conn.user_id
    );

    if (Array.isArray(closed)) {
      for (const raw of closed) {
        const t = normalizeTrade(raw, 'closed');
        if (!t) {
          const err = new Error('One of the closed trades is invalid.');
          err.statusCode = 400;
          throw err;
        }
        insertClosed.run(
          conn.user_id, t.record_key, t.ticket, t.symbol, t.side, t.volume,
          t.open_time, t.close_time, t.open_price, t.close_price, t.sl, t.tp,
          t.commission, t.swap, t.fee, t.profit, t.net_profit, t.duration_sec, t.comment, t.magic,
          syncTag, now, now
        );
        closedCount += 1;
      }
      db.prepare(`DELETE FROM trades WHERE user_id = ? AND status = 'closed' AND (last_seen_sync IS NULL OR last_seen_sync <> ?)`).run(
        conn.user_id,
        syncTag
      );
    }

    if (Array.isArray(positions)) {
      for (const raw of positions) {
        const t = normalizeTrade(raw, 'open');
        if (!t) {
          const err = new Error('One of the open positions is invalid.');
          err.statusCode = 400;
          throw err;
        }
        insertOpen.run(
          conn.user_id, t.record_key, t.ticket, t.symbol, t.side, t.volume,
          t.open_time, t.open_price, t.current_price, t.sl, t.tp,
          t.commission, t.swap, t.fee, t.profit, t.net_profit, t.comment, t.magic,
          syncTag, now, now
        );
        openCount += 1;
      }
      db.prepare(`DELETE FROM trades WHERE user_id = ? AND status = 'open' AND (last_seen_sync IS NULL OR last_seen_sync <> ?)`).run(
        conn.user_id,
        syncTag
      );
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const totals = db
    .prepare(`SELECT SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) AS closed, SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open FROM trades WHERE user_id = ?`)
    .get(conn.user_id);

  return json(res, 200, {
    ok: true,
    closed_synced: Array.isArray(closed) ? closedCount : null,
    open_synced: Array.isArray(positions) ? openCount : null,
    closed_total: Number(totals.closed || 0),
    open_total: Number(totals.open || 0),
    synced_at: syncedAt,
    server_time: now,
  });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

async function handleApi(req, res, pathname) {
  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/health') {
    return json(res, 200, { ok: true, time: nowIso() });
  }
  if (method === 'POST' && pathname === '/api/auth/register') return handleRegister(req, res);
  if (method === 'POST' && pathname === '/api/auth/login') return handleLogin(req, res);
  if (method === 'POST' && pathname === '/api/auth/logout') return handleLogout(req, res);
  if (method === 'GET' && pathname === '/api/auth/me') return handleMe(req, res);
  if (method === 'PATCH' && pathname === '/api/auth/profile') return handleUpdateProfile(req, res);
  if (method === 'POST' && pathname === '/api/auth/password') return handleChangePassword(req, res);
  if (method === 'GET' && pathname === '/api/bootstrap') return handleBootstrap(req, res);
  if (method === 'GET' && pathname === '/api/mt5/status') return handleMt5Status(req, res);
  if (method === 'POST' && pathname === '/api/mt5/token') return handleGenerateToken(req, res);
  if (method === 'POST' && pathname === '/api/mt5/ingest') return handleIngest(req, res);

  const tradeMatch = pathname.match(/^\/api\/trades\/(\d+)$/);
  if (tradeMatch && method === 'PATCH') return handleUpdateTrade(req, res, tradeMatch[1]);

  return fail(res, 404, 'Not found.');
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.statusCode = 400;
    res.end('Bad request');
    return;
  }

  try {
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && STATIC_FILES[pathname]) {
      sendStatic(req, res, STATIC_FILES[pathname]);
      return;
    }
    if (req.method === 'GET' && DOWNLOAD_FILES[pathname]) {
      sendDownload(req, res, DOWNLOAD_FILES[pathname]);
      return;
    }
    if (pathname === '/robots.txt') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('User-agent: *\nDisallow: /\n');
      return;
    }
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not found');
  } catch (err) {
    const status = Number(err && err.statusCode) || 500;
    if (status >= 500) {
      console.error('[error]', req.method, pathname, err && err.message ? err.message : err);
    }
    if (!res.headersSent) {
      fail(res, status, status >= 500 ? 'Something went wrong on the server. Please try again.' : err.message);
    } else {
      res.end();
    }
  }
});

// Cleanup expired sessions on boot and hourly.
function cleanupSessions() {
  try {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso());
  } catch (err) {
    console.error('[session-cleanup]', err.message);
  }
}
cleanupSessions();
setInterval(cleanupSessions, 60 * 60 * 1000).unref();

server.listen(PORT, HOST, () => {
  console.log(`PipLens journal server listening on http://${HOST}:${PORT}`);
  console.log(`Database: ${DB_PATH}`);
});

function shutdown() {
  server.close(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
