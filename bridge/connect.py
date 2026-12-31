#!/usr/bin/env python3
"""
PipLens bridge quick connect
============================

Takes the ``bridge/config.json`` block (or a bare ``mt5j_...`` sync token) from
the Windows clipboard, writes it into ``config.json`` next to this script,
stops any older bridge and starts a fresh one in its own console window.

Typical use: on the journal's MT5 Sync page create a token, press the copy
button on the ``bridge/config.json`` box, then double-click ``connect.bat``.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
CONFIG = HERE / "config.json"
TOKEN_RE = re.compile(r"^mt5j_[0-9a-f]{16,}$")
ALLOWED_KEYS = (
    "journal_url",
    "sync_token",
    "share_code",
    "lookback_days",
    "interval_sec",
    "history_refresh_sec",
    "request_timeout_sec",
    "terminal_path",
)


def read_clipboard() -> str:
    if os.name == "nt":
        try:
            out = subprocess.run(
                ["powershell", "-NoProfile", "-Command", "Get-Clipboard -Raw"],
                capture_output=True,
                text=True,
                timeout=20,
            )
            if out.returncode == 0 and out.stdout and out.stdout.strip():
                return out.stdout.strip().lstrip("\ufeff")
        except Exception:
            pass
        try:
            import tkinter  # type: ignore

            root = tkinter.Tk()
            root.withdraw()
            text = root.clipboard_get()
            root.destroy()
            return str(text).strip()
        except Exception:
            pass
    return ""


def load_existing() -> dict:
    if CONFIG.exists():
        try:
            data = json.loads(CONFIG.read_text(encoding="utf-8-sig"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {}


def parse_input(text: str, existing: dict) -> dict | None:
    """Accept either a bare token or a JSON config block (possibly with prose around it)."""
    text = (text or "").strip().lstrip("\ufeff").strip()
    if not text:
        return None

    if TOKEN_RE.match(text):
        cfg = dict(existing)
        cfg["sync_token"] = text
        return cfg

    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        try:
            block = json.loads(text[start : end + 1])
        except Exception:
            return None
        if isinstance(block, dict):
            token = str(block.get("sync_token", "")).strip()
            if TOKEN_RE.match(token) or (token and not token.startswith("mt5j_paste")):
                cfg = dict(existing)
                for key in ALLOWED_KEYS:
                    if key in block:
                        cfg[key] = block[key]
                cfg["sync_token"] = token
                # An empty share_code / journal_url in the pasted block must not wipe a working value.
                if not str(cfg.get("share_code") or "").strip() and existing.get("share_code"):
                    cfg["share_code"] = existing["share_code"]
                if not str(cfg.get("journal_url") or "").strip() and existing.get("journal_url"):
                    cfg["journal_url"] = existing["journal_url"]
                return cfg
    return None


def stop_old_bridges() -> int:
    if os.name != "nt":
        return 0
    ps = (
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'mt5_sync\\.py' } | "
        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
    )
    try:
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, timeout=40)
    except Exception:
        pass
    return 1


def start_bridge() -> bool:
    flags = 0
    if os.name == "nt":
        flags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0)
    try:
        subprocess.Popen(
            [sys.executable, str(HERE / "mt5_sync.py"), "--config", str(CONFIG)],
            cwd=str(HERE),
            creationflags=flags,
            close_fds=True,
        )
        return True
    except Exception as exc:
        print(f"[connect] could not start the bridge: {exc}")
        return False


def main() -> int:
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass
    parser = argparse.ArgumentParser(description="PipLens MT5 bridge quick connect")
    parser.add_argument("--input", help="Read the config block / token from this file instead of the clipboard (testing)")
    parser.add_argument("--no-start", action="store_true", help="Only update config.json; do not restart the bridge")
    args = parser.parse_args()

    print("[connect] PipLens bridge quick connect")
    if args.input:
        text = Path(args.input).read_text(encoding="utf-8-sig")
    else:
        text = read_clipboard()

    existing = load_existing()
    cfg = parse_input(text, existing)
    if not cfg:
        print("[connect] Nothing usable on the clipboard.")
        print("[connect] On the journal's MT5 Sync page create a token, press the copy button on the")
        print("[connect] 'bridge/config.json' box, then run connect.bat again.")
        return 1

    if not cfg.get("journal_url"):
        print("[connect] The copied block has no journal_url and config.json has none yet.")
        print("[connect] Copy the whole 'bridge/config.json' block from the MT5 Sync page instead of only the token.")
        return 1
    if not cfg.get("sync_token"):
        print("[connect] The copied block has no sync_token.")
        return 1
    if not str(cfg.get("share_code", "")).strip():
        # Keep whatever the existing config already had; nothing else to do.
        pass

    ordered = {}
    for key in ALLOWED_KEYS:
        if key in cfg:
            ordered[key] = cfg[key]
    for key, value in cfg.items():
        if key not in ordered:
            ordered[key] = value

    CONFIG.write_text(json.dumps(ordered, indent=2) + "\n", encoding="utf-8")
    print(f"[connect] config.json updated | journal: {ordered.get('journal_url')}")
    print(f"[connect] token: {ordered['sync_token'][:12]}...{ordered['sync_token'][-4:]}")

    if args.no_start:
        print("[connect] --no-start: bridge not restarted.")
        return 0

    stop_old_bridges()
    time.sleep(1.5)
    if start_bridge():
        print("[connect] Bridge started in a new window - keep that window open while you trade.")
        print("[connect] Open the journal in your browser; the status turns 'MT5 live' within about 15 seconds.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
