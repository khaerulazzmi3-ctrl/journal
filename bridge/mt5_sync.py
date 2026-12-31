#!/usr/bin/env python3
"""
PipLens MT5 bridge
==================

Read-only connector between a running MetaTrader 5 terminal and the PipLens
trading journal. It attaches to the already logged-in terminal through the
official MetaTrader5 Python package, aggregates deals into closed positions,
and pushes account / position / trade snapshots to the journal's ingest API.

It never asks for or stores MT5 credentials and never places orders.

Usage:
    python mt5_sync.py --config config.json
    python mt5_sync.py --config config.json --once
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

BRIDGE_VERSION = "1.0.0"
HISTORY_CHUNK_DAYS = 30
DEALS_PAGE_LIMIT = 8192

DEFAULTS = {
    "journal_url": "",
    "sync_token": "",
    "share_code": "",
    "lookback_days": 365,
    "interval_sec": 15,
    "history_refresh_sec": 45,
    "request_timeout_sec": 60,
    "terminal_path": "",
}

try:
    import MetaTrader5 as mt5  # type: ignore
except Exception as exc:  # pragma: no cover - environment dependent
    print("[bridge] ERROR: the MetaTrader5 package is not installed.")
    print("[bridge] Install it with:  python -m pip install -r requirements.txt")
    print(f"[bridge] Details: {exc}")
    sys.exit(1)


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------


def load_config(path: Path) -> dict[str, Any]:
    cfg = dict(DEFAULTS)
    if path.exists():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8-sig"))
            if isinstance(loaded, dict):
                cfg.update(loaded)
        except Exception as exc:
            raise SystemExit(f"[bridge] Could not read config {path}: {exc}")
    # Environment overrides are handy for testing and for running without a file.
    env_map = {
        "MT5_JOURNAL_URL": "journal_url",
        "MT5_SYNC_TOKEN": "sync_token",
        "MT5_SHARE_CODE": "share_code",
        "MT5_LOOKBACK_DAYS": "lookback_days",
        "MT5_INTERVAL_SEC": "interval_sec",
        "MT5_HISTORY_REFRESH_SEC": "history_refresh_sec",
        "MT5_TERMINAL_PATH": "terminal_path",
    }
    for env_key, cfg_key in env_map.items():
        if os.environ.get(env_key):
            cfg[cfg_key] = os.environ[env_key]

    cfg["journal_url"] = str(cfg.get("journal_url") or "").strip().rstrip("/")
    cfg["sync_token"] = str(cfg.get("sync_token") or "").strip()
    cfg["share_code"] = str(cfg.get("share_code") or "").strip()

    # A pasted share link (https://host/?sharecode=XXXX) is accepted too: keep the
    # share code separately and strip the query from the base URL.
    parts = urllib.parse.urlsplit(cfg["journal_url"])
    if parts.query:
        query = urllib.parse.parse_qs(parts.query)
        link_code = (query.get("sharecode") or query.get("share_code") or [""])[0].strip()
        if link_code and not cfg["share_code"]:
            cfg["share_code"] = link_code
        cfg["journal_url"] = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), "", "")).rstrip("/")

    for key in ("lookback_days", "interval_sec", "history_refresh_sec", "request_timeout_sec"):
        try:
            cfg[key] = int(cfg[key])
        except (TypeError, ValueError):
            cfg[key] = DEFAULTS[key]
    cfg["lookback_days"] = max(1, min(cfg["lookback_days"], 3650))
    cfg["interval_sec"] = max(5, min(cfg["interval_sec"], 3600))
    cfg["history_refresh_sec"] = max(cfg["interval_sec"], min(cfg["history_refresh_sec"], 3600))
    cfg["request_timeout_sec"] = max(10, min(cfg["request_timeout_sec"], 300))

    if not cfg["journal_url"]:
        raise SystemExit(f"[bridge] journal_url is missing. Add it to {path} or set MT5_JOURNAL_URL.")
    if not cfg["journal_url"].startswith(("http://", "https://")):
        raise SystemExit("[bridge] journal_url must start with http:// or https://")
    if not cfg["sync_token"]:
        raise SystemExit(f"[bridge] sync_token is missing. Add it to {path} or set MT5_SYNC_TOKEN.")
    return cfg


# ---------------------------------------------------------------------------
# MT5 helpers
# ---------------------------------------------------------------------------


SERVER_OFFSET_SEC = 0


def detect_server_offset() -> int:
    """Estimate the broker server UTC offset from a fresh tick timestamp.

    MT5 timestamps are expressed in broker server time, not true UTC. If the
    market is open, a current tick is within a few seconds of now, so the
    rounded difference gives the server offset (e.g. +7200 for GMT+2).
    """
    now = time.time()
    try:
        symbols = mt5.symbols_get() or []
    except Exception:
        symbols = []
    checked = 0
    for sym in symbols:
        name = getattr(sym, "name", "")
        if not name:
            continue
        tick = mt5.symbol_info_tick(name)
        checked += 1
        if tick and getattr(tick, "time", 0):
            diff = int(tick.time) - now
            if abs(diff) <= 15 * 3600:
                return int(round(diff / 900.0) * 900)
        if checked >= 80:
            break
    return 0


def iso_utc(ts: Any) -> str | None:
    if not ts:
        return None
    try:
        return (
            datetime.fromtimestamp(int(ts) - SERVER_OFFSET_SEC, timezone.utc)
            .isoformat(timespec="seconds")
            .replace("+00:00", "Z")
        )
    except (TypeError, ValueError, OSError):
        return None


def safe_float(value: Any, default: float = 0.0) -> float:
    try:
        if value is None:
            return default
        return float(value)
    except (TypeError, ValueError):
        return default


def mask_login(login: Any) -> str:
    text = str(login or "")
    if len(text) <= 4:
        return "****"
    return "*" * min(6, len(text) - 4) + text[-4:]


def initialize_terminal(cfg: dict[str, Any]) -> bool:
    kwargs: dict[str, Any] = {}
    terminal_path = str(cfg.get("terminal_path") or "").strip()
    if terminal_path:
        kwargs["path"] = terminal_path
    ok = mt5.initialize(**kwargs)
    if not ok:
        print(f"[bridge] MT5 initialize failed: {mt5.last_error()}")
    return bool(ok)


def fetch_deals_range(start: datetime, end: datetime, depth: int = 0) -> list[Any]:
    """Fetch deals for a range, splitting the range if the terminal caps results."""
    deals = mt5.history_deals_get(start, end)
    if deals is None:
        return []
    deals = list(deals)
    span = end - start
    if len(deals) >= DEALS_PAGE_LIMIT and span > timedelta(days=2) and depth < 8:
        mid = start + span / 2
        return fetch_deals_range(start, mid, depth + 1) + fetch_deals_range(mid, end, depth + 1)
    return deals


def fetch_deals(start: datetime, end: datetime) -> list[Any]:
    unique: dict[int, Any] = {}
    cursor = start
    while cursor < end:
        chunk_end = min(cursor + timedelta(days=HISTORY_CHUNK_DAYS), end)
        for deal in fetch_deals_range(cursor, chunk_end):
            ticket = int(getattr(deal, "ticket", 0) or 0)
            if ticket:
                unique[ticket] = deal
        cursor = chunk_end
    return list(unique.values())


def collect_closed_trades(lookback_days: int) -> list[dict[str, Any]]:
    now = datetime.now(timezone.utc) + timedelta(days=1)
    start = now - timedelta(days=lookback_days + 1)

    deals = fetch_deals(start, now)
    orders_map: dict[int, list[float]] = {}
    try:
        orders = mt5.history_orders_get(start, now)
        if orders is not None:
            for order in orders:
                pid = int(getattr(order, "position_id", 0) or 0)
                if pid <= 0:
                    continue
                sl = safe_float(getattr(order, "sl", 0.0))
                tp = safe_float(getattr(order, "tp", 0.0))
                if sl or tp:
                    entry = orders_map.setdefault(pid, [0.0, 0.0])
                    if sl and not entry[0]:
                        entry[0] = sl
                    if tp and not entry[1]:
                        entry[1] = tp
    except Exception as exc:
        print(f"[bridge] warning: could not read history orders: {exc}")

    grouped: dict[int, list[Any]] = defaultdict(list)
    for deal in deals:
        deal_type = int(getattr(deal, "type", -1))
        pid = int(getattr(deal, "position_id", 0) or 0)
        if pid > 0 and deal_type in (0, 1):  # buy / sell deals only; skip balance operations
            grouped[pid].append(deal)

    closed: list[dict[str, Any]] = []
    for pid, items in grouped.items():
        items.sort(key=lambda d: (int(getattr(d, "time_msc", 0) or 0), int(getattr(d, "ticket", 0) or 0)))
        ins = [d for d in items if int(getattr(d, "entry", -1)) in (0, 2)]
        outs = [d for d in items if int(getattr(d, "entry", -1)) in (1, 3)]
        if not ins or not outs:
            continue

        in_volume = sum(safe_float(getattr(d, "volume", 0.0)) for d in ins)
        out_volume = sum(safe_float(getattr(d, "volume", 0.0)) for d in outs)
        if in_volume <= 0 or out_volume < in_volume - 1e-8:
            # Still open or only partially closed. Open positions come from positions_get().
            continue

        side = "buy" if int(getattr(ins[0], "type", 0) or 0) == 0 else "sell"
        open_time = min(int(getattr(d, "time", 0) or 0) for d in ins)
        close_time = max(int(getattr(d, "time", 0) or 0) for d in outs)
        if open_time <= 0 or close_time <= 0:
            continue

        entry_price = sum(safe_float(getattr(d, "price", 0.0)) * safe_float(getattr(d, "volume", 0.0)) for d in ins) / in_volume
        exit_price = sum(safe_float(getattr(d, "price", 0.0)) * safe_float(getattr(d, "volume", 0.0)) for d in outs) / out_volume

        profit = sum(safe_float(getattr(d, "profit", 0.0)) for d in items)
        commission = sum(safe_float(getattr(d, "commission", 0.0)) for d in items)
        swap = sum(safe_float(getattr(d, "swap", 0.0)) for d in items)
        fee = sum(safe_float(getattr(d, "fee", 0.0)) for d in items)
        net = profit + commission + swap + fee

        symbol = str(getattr(ins[0], "symbol", "") or getattr(outs[0], "symbol", "") or "").upper()
        if not symbol:
            continue
        comment = ""
        for d in reversed(outs):
            text = str(getattr(d, "comment", "") or "").strip()
            if text:
                comment = text
                break
        if not comment:
            for d in ins:
                text = str(getattr(d, "comment", "") or "").strip()
                if text:
                    comment = text
                    break

        sl_tp = orders_map.get(pid, [0.0, 0.0])
        sl = sl_tp[0] if sl_tp[0] else None
        tp = sl_tp[1] if sl_tp[1] else None

        closed.append(
            {
                "ticket": pid,
                "symbol": symbol,
                "side": side,
                "volume": round(in_volume, 8),
                "open_time": iso_utc(open_time),
                "close_time": iso_utc(close_time),
                "open_price": entry_price,
                "close_price": exit_price,
                "sl": sl,
                "tp": tp,
                "commission": round(commission, 8),
                "swap": round(swap, 8),
                "fee": round(fee, 8),
                "profit": round(profit, 8),
                "net_profit": round(net, 8),
                "duration_sec": max(0, int(close_time - open_time)),
                "comment": comment[:200],
                "magic": int(getattr(ins[0], "magic", 0) or 0),
            }
        )

    closed.sort(key=lambda t: (t["close_time"] or "", t["ticket"]))
    return closed


def collect_open_positions() -> list[dict[str, Any]]:
    positions = mt5.positions_get()
    if positions is None:
        return []
    out: list[dict[str, Any]] = []
    for pos in positions:
        ticket = int(getattr(pos, "ticket", 0) or 0)
        symbol = str(getattr(pos, "symbol", "") or "").upper()
        if ticket <= 0 or not symbol:
            continue
        side = "buy" if int(getattr(pos, "type", 0) or 0) == 0 else "sell"
        profit = safe_float(getattr(pos, "profit", 0.0))
        swap = safe_float(getattr(pos, "swap", 0.0))
        commission = safe_float(getattr(pos, "commission", 0.0), 0.0)
        net = profit + swap + commission
        sl = safe_float(getattr(pos, "sl", 0.0), 0.0)
        tp = safe_float(getattr(pos, "tp", 0.0), 0.0)
        out.append(
            {
                "ticket": ticket,
                "symbol": symbol,
                "side": side,
                "volume": round(safe_float(getattr(pos, "volume", 0.0)), 8),
                "open_time": iso_utc(getattr(pos, "time", 0)),
                "open_price": safe_float(getattr(pos, "price_open", 0.0)),
                "current_price": safe_float(getattr(pos, "price_current", 0.0)),
                "sl": sl if sl else None,
                "tp": tp if tp else None,
                "commission": commission,
                "swap": swap,
                "fee": 0.0,
                "profit": profit,
                "net_profit": round(net, 8),
                "comment": str(getattr(pos, "comment", "") or "")[:200],
                "magic": int(getattr(pos, "magic", 0) or 0),
            }
        )
    out.sort(key=lambda p: (p["open_time"] or "", p["ticket"]))
    return out


def collect_account() -> tuple[dict[str, Any], dict[str, Any]]:
    info = mt5.account_info()
    if info is None:
        raise RuntimeError(f"account_info() returned None: {mt5.last_error()}")
    terminal = mt5.terminal_info()
    version = mt5.version() or (0, 0, "")
    account = {
        "login": int(getattr(info, "login", 0) or 0),
        "name": str(getattr(info, "name", "") or ""),
        "server": str(getattr(info, "server", "") or ""),
        "company": str(getattr(info, "company", "") or ""),
        "currency": str(getattr(info, "currency", "") or ""),
        "leverage": int(getattr(info, "leverage", 0) or 0),
        "balance": safe_float(getattr(info, "balance", 0.0)),
        "equity": safe_float(getattr(info, "equity", 0.0)),
        "margin": safe_float(getattr(info, "margin", 0.0)),
        "margin_free": safe_float(getattr(info, "margin_free", 0.0)),
        "margin_level": safe_float(getattr(info, "margin_level", 0.0)),
        "trade_mode": int(getattr(info, "trade_mode", 0) or 0),
        "trade_allowed": bool(getattr(info, "trade_allowed", False)),
    }
    term = {
        "connected": bool(getattr(terminal, "connected", False)) if terminal is not None else False,
        "build": int(version[1]) if len(version) > 1 else 0,
        "name": str(getattr(terminal, "name", "MetaTrader 5") or "MetaTrader 5") if terminal is not None else "MetaTrader 5",
    }
    return account, term


# ---------------------------------------------------------------------------
# Upload
# ---------------------------------------------------------------------------


def signature(value: Any) -> str:
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def ingest_url(cfg: dict[str, Any]) -> str:
    url = f"{cfg['journal_url']}/api/mt5/ingest"
    if cfg.get("share_code"):
        url += "?sharecode=" + urllib.parse.quote(str(cfg["share_code"]), safe="")
    return url


def post_snapshot(cfg: dict[str, Any], payload: dict[str, Any]) -> dict[str, Any]:
    data = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        ingest_url(cfg),
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Sync-Token": cfg["sync_token"],
            "User-Agent": f"PipLens-Bridge/{BRIDGE_VERSION}",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=cfg["request_timeout_sec"]) as response:
        body = response.read().decode("utf-8", errors="replace")
        try:
            return json.loads(body) if body else {}
        except json.JSONDecodeError:
            return {}


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------


class Bridge:
    def __init__(self, cfg: dict[str, Any]) -> None:
        self.cfg = cfg
        self.closed_sig: str | None = None
        self.closed_trades: list[dict[str, Any]] = []
        self.positions_sig: str | None = None
        self.last_history_at: float = 0.0
        self.first_cycle = True
        self.last_error: str | None = None

    def refresh_history(self) -> bool:
        try:
            trades = collect_closed_trades(self.cfg["lookback_days"])
        except Exception as exc:
            print(f"[bridge] history refresh failed: {exc}")
            return False
        new_sig = signature(trades)
        changed = new_sig != self.closed_sig
        self.closed_trades = trades
        self.closed_sig = new_sig
        self.last_history_at = time.monotonic()
        if changed:
            print(f"[bridge] closed trade history refreshed: {len(trades)} trades")
        return True

    def run_cycle(self) -> bool:
        global SERVER_OFFSET_SEC
        if not initialize_terminal(self.cfg):
            # A previous initialize may have been dropped; try once more next cycle.
            raise RuntimeError("could not attach to MetaTrader 5")
        SERVER_OFFSET_SEC = detect_server_offset()
        account, terminal = collect_account()
        positions = collect_open_positions()
        pos_sig = signature(positions)

        now_mono = time.monotonic()
        need_history = (
            self.first_cycle
            or self.closed_sig is None
            or (now_mono - self.last_history_at) >= self.cfg["history_refresh_sec"]
        )
        if self.positions_sig is not None and pos_sig != self.positions_sig:
            # Position list changed (opened / closed / modified): refresh history soon.
            if len(positions) < self._last_position_count:
                need_history = True
        if need_history:
            self.refresh_history()

        include_closed = self.first_cycle or (
            self.closed_sig is not None and self.closed_sig != self._last_sent_closed_sig
        )
        payload: dict[str, Any] = {
            "bridge_version": BRIDGE_VERSION,
            "synced_at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "account": account,
            "terminal": terminal,
            "positions": positions,
        }
        if include_closed and self.closed_sig is not None:
            payload["closed_trades"] = self.closed_trades

        result = post_snapshot(self.cfg, payload)
        if include_closed:
            self._last_sent_closed_sig = self.closed_sig
        self.positions_sig = pos_sig
        self._last_position_count = len(positions)
        self.first_cycle = False
        self.last_error = None
        # If the server has no closed trades at all (for example it was reset or moved to a
        # fresh database) while this terminal has history, push the full history again.
        if isinstance(result, dict):
            server_closed = result.get("closed_total")
            if isinstance(server_closed, int) and server_closed == 0 and self.closed_trades:
                self._last_sent_closed_sig = None
                print("[bridge] server has no closed trades yet - full history will be sent on the next cycle")
        print(
            f"[{datetime.now().strftime('%H:%M:%S')}] synced | balance {account['balance']:.2f} {account['currency']} "
            f"| equity {account['equity']:.2f} | open {len(positions)} | closed sent {len(payload.get('closed_trades', [])) if 'closed_trades' in payload else 'no (unchanged)'} "
            f"| account {mask_login(account['login'])}"
        )
        if isinstance(result, dict) and result.get("ok") is False:
            raise RuntimeError(str(result.get("error") or "server rejected the sync"))
        return True

    # Lazily initialised attributes (kept out of __init__ for clarity)
    _last_sent_closed_sig: str | None = None
    _last_position_count: int = 0


def main() -> int:
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="PipLens MetaTrader 5 sync bridge")
    parser.add_argument("--config", default=str(Path(__file__).with_name("config.json")), help="Path to config.json")
    parser.add_argument("--once", action="store_true", help="Run one sync cycle and exit")
    args = parser.parse_args()

    cfg = load_config(Path(args.config))
    bridge = Bridge(cfg)
    print("[bridge] PipLens MT5 bridge", BRIDGE_VERSION)
    print(f"[bridge] journal: {cfg['journal_url']}")
    if cfg.get("share_code"):
        print("[bridge] share code: configured (sent with every sync request)")
    print(f"[bridge] lookback: {cfg['lookback_days']} days | interval: {cfg['interval_sec']}s | history refresh: {cfg['history_refresh_sec']}s")
    print("[bridge] read-only: attaches to the running MT5 terminal; no credentials are requested.")

    try:
        if args.once:
            try:
                bridge.run_cycle()
                return 0
            except Exception as exc:
                print(f"[bridge] sync failed: {exc}")
                return 1

        while True:
            try:
                bridge.run_cycle()
            except urllib.error.HTTPError as exc:
                detail = ""
                try:
                    detail = exc.read().decode("utf-8", errors="replace")[:200]
                except Exception:
                    pass
                print(f"[bridge] server rejected sync (HTTP {exc.code}): {detail}")
                if exc.code in (401, 403):
                    if exc.code == 403 and not cfg.get("share_code"):
                        print("[bridge] this journal is published behind a share link: paste the full link (with ?sharecode=...) as journal_url, or add share_code to config.json.")
                    else:
                        print("[bridge] check that sync_token matches the token shown in PipLens (or rotate it there and update config.json).")
            except urllib.error.URLError as exc:
                print(f"[bridge] cannot reach journal: {exc.reason}")
            except Exception as exc:
                print(f"[bridge] sync error: {exc}")
            time.sleep(cfg["interval_sec"])
    except KeyboardInterrupt:
        print("\n[bridge] stopped")
        return 0
    finally:
        try:
            mt5.shutdown()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
