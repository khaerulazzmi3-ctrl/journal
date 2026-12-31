# PipLens — MT5 Trading Journal

A mobile-friendly trading journal that connects to your running MetaTrader 5 terminal.
It syncs account metrics, open positions and closed trade history into a private,
login-protected journal where you can review each trade and write notes.

Zero npm dependencies: the server is plain Node.js with the built-in `node:sqlite`
database, and the frontend is a hand-written single-page app with no build step.

## What is in this repository

| Path | Purpose |
| --- | --- |
| `server.js` | Node.js HTTP server: auth, JSON API, SQLite storage (Node's built-in `node:sqlite`), static file serving. |
| `public/` | Single-page frontend (`index.html`, `app.js`, `styles.css`, icons, manifest). No build step. |
| `bridge/mt5_sync.py` | Read-only MT5 bridge. Attaches to the already logged-in terminal via the official `MetaTrader5` Python package and pushes snapshots to the journal. |
| `bridge/start-mt5-sync.bat` | Double-click launcher for the bridge on Windows. |
| `bridge/connect.bat` + `bridge/connect.py` | One-click connect: takes the copied `bridge/config.json` block (or a bare token) from the clipboard, writes `config.json`, stops any old bridge and starts a fresh one. |
| `bridge/config.example.json` | Template for `config.json` (also downloadable from the app's MT5 Sync page). |
| `.github/workflows/ci.yml` | GitHub Actions workflow: syntax checks for server, frontend and bridge, plus a server smoke test. |

`bridge/config.json` (journal URL + sync token) and `data/journal.db` are created at runtime and
are ignored by git — never commit them.

## Run locally

Requires Node.js 22.5 or newer (uses the built-in `node:sqlite` module).

```bat
set PORT=3000
node server.js
```

Open http://localhost:3000, create an account, and use the **MT5 Sync** page to generate a token.
The SQLite database is created automatically at `data/journal.db` (override with `DB_PATH`).

## Connect MetaTrader 5

1. Keep MetaTrader 5 open and logged in on the Windows PC.
2. Install the bridge dependency once: `pip install -r bridge/requirements.txt` (installs `MetaTrader5` and `numpy`).
3. In the journal, open **MT5 Sync**, generate a sync token, press the copy button on the `bridge/config.json` box and double-click `bridge\connect.bat` (it writes `config.json` and restarts the bridge). Manual alternative: paste the block into `bridge/config.json` and run `bridge\start-mt5-sync.bat`.
4. Leave the bridge window open while you trade (single test run: `python bridge/mt5_sync.py --once`).

The bridge is read-only: it never asks for or stores your MT5 password, investor password or
card details, and it cannot place orders. It reads only the account you are already logged into.

### Bridge configuration

| Key | Meaning |
| --- | --- |
| `journal_url` | Base URL of the journal (a full share link with `?sharecode=...` is also accepted). |
| `sync_token` | Token from the MT5 Sync page (`mt5j_...`). Stored hashed on the server; rotate it any time. |
| `share_code` | Share code of a published journal link. Sent as `?sharecode=...` on every sync request. |
| `lookback_days` | How far back closed deals are read (default 365). |
| `interval_sec` | Seconds between position/account snapshots (default 15, minimum 5). |
| `history_refresh_sec` | How often closed history is re-read (default 45). Closed history is only uploaded when it changes. |
| `request_timeout_sec` | HTTP timeout for sync requests (default 60). |
| `terminal_path` | Optional path to `terminal64.exe` when MT5 is not running yet. |

Environment overrides: `MT5_JOURNAL_URL`, `MT5_SYNC_TOKEN`, `MT5_SHARE_CODE`,
`MT5_LOOKBACK_DAYS`, `MT5_INTERVAL_SEC`, `MT5_HISTORY_REFRESH_SEC`, `MT5_TERMINAL_PATH`.

## How sync works

- The bridge posts `{bridge_version, synced_at, account, terminal, positions, closed_trades?}` to
  `POST /api/mt5/ingest` with the `X-Sync-Token` header.
- The server upserts trades by `(user, ticket)` and keeps journal fields (notes, setup, emotion,
  mistake, tags, rating, plan adherence) intact when a trade is re-synced.
- Closed trades are aggregated from MT5 deals per position (entry deals 0/2, exit deals 1/3),
  with volume-weighted prices, commission, swap, fee and net P&L. Balance operations are ignored.
- MT5 timestamps are broker server time; the bridge detects the server offset from a live tick
  and converts times to UTC.
- The dashboard shows **LIVE** while a sync has arrived within the last 75 seconds.

## API overview

| Method & path | Description |
| --- | --- |
| `POST /api/auth/register` / `login` / `logout` | Session cookie auth (`tj_session`, HttpOnly, SameSite=Lax). |
| `GET /api/auth/me` | Current user or `{user: null}`. |
| `PATCH /api/auth/profile`, `POST /api/auth/password` | Update name/email or password. |
| `GET /api/bootstrap` | `{user, connection, trades, server_time}` for the signed-in user. |
| `GET /api/mt5/status` | Connection status and trade counts (polled every 12 s by the UI). |
| `POST /api/mt5/token` | Create/rotate the sync token (returned once). |
| `POST /api/mt5/ingest` | Bridge snapshot ingest (authenticated by `X-Sync-Token`). |
| `PATCH /api/trades/:id` | Save journal fields for one trade. |
| `GET /download/*` | Bridge files: `mt5_sync.py`, `connect.bat`, `connect.py`, `start-mt5-sync.bat`, `requirements.txt`, `config.example.json`. |

## Notes

- Each account only ever sees its own trades; all queries are scoped by user id.
- The journal is a personal review tool, not a signal service or financial adviser.
