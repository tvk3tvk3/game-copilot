#!/usr/bin/env python3
"""T0.5-KeyMap helper: wraps cua-driver `press_key` (background pid_keyboard) with Z-order, cursor, frontmost, and SCK before/after."""

from __future__ import annotations

import argparse
import importlib.util
import json
import subprocess
import time
from pathlib import Path

from AppKit import NSWorkspace
import Quartz

_step1_path = Path(__file__).resolve().parents[1] / "mac_skylight_probe" / "01_probe_and_grid.py"
_spec = importlib.util.spec_from_file_location("probe_grid", _step1_path)
_step1 = importlib.util.module_from_spec(_spec)
assert _spec and _spec.loader
_spec.loader.exec_module(_step1)

OUT_DIR = Path(__file__).resolve().parent / "out_keymap"
CUA_BIN = (
    Path(__file__).resolve().parent
    / "cua_upstream"
    / "libs"
    / "cua-driver"
    / "rust"
    / "target"
    / "debug"
    / "cua-driver"
)
SOCK_PATH = Path(__file__).resolve().parent / "out" / "cua.sock"


def get_cursor_pos() -> tuple[float, float]:
    ev = Quartz.CGEventCreate(None)
    pt = Quartz.CGEventGetLocation(ev)
    return (round(float(pt.x), 2), round(float(pt.y), 2))


def get_onscreen_snapshot(wid: int) -> dict:
    opts = Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements
    raw = Quartz.CGWindowListCopyWindowInfo(opts, Quartz.kCGNullWindowID) or []
    target_z = None
    for idx, w in enumerate(raw):
        if int(w.get("kCGWindowNumber", 0)) == int(wid):
            target_z = idx
            break
    front = NSWorkspace.sharedWorkspace().frontmostApplication()
    return {
        "t": time.monotonic(),
        "target_z": target_z,
        "frontmost_pid": int(front.processIdentifier()) if front else None,
        "frontmost_name": str(front.localizedName()) if front else None,
    }


def call_cua_get_window_state(pid: int, wid: int, session: str = "t05_keymap") -> dict:
    payload = {
        "pid": int(pid),
        "window_id": int(wid),
        "session": session,
        "include_accessibility_tree": False,
        "include_screenshot": True,
        "max_image_dimension": 0,
    }
    res = subprocess.run(
        [str(CUA_BIN), "call", "get_window_state", json.dumps(payload), "--socket", str(SOCK_PATH)],
        capture_output=True,
        text=True,
        timeout=15,
    )
    return {"returncode": res.returncode, "stderr": res.stderr.strip()}


def call_cua_press_key(pid: int, wid: int | None, key: str, session: str = "t05_keymap") -> dict:
    if wid is not None:
        payload = {
            "target": {"kind": "window", "pid": int(pid), "window_id": int(wid)},
            "key": key,
            "delivery_mode": "background",
            "session": session,
        }
    else:
        payload = {
            "pid": int(pid),
            "key": key,
            "delivery_mode": "background",
            "session": session,
        }
    res = subprocess.run(
        [str(CUA_BIN), "call", "press_key", json.dumps(payload), "--socket", str(SOCK_PATH)],
        capture_output=True,
        text=True,
        timeout=15,
    )
    return {
        "returncode": res.returncode,
        "stdout": res.stdout.strip(),
        "stderr": res.stderr.strip(),
        "payload": payload,
    }


def run_test(name: str, capture_wid: int, key_pid: int, key_wid: int | None, key: str, wait_sec: float = 1.5) -> dict:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    before_path = OUT_DIR / f"{name}_before.png"
    after_path = OUT_DIR / f"{name}_after.png"

    before_img = _step1.capture_window_sck(capture_wid, before_path)
    if key_wid is not None:
        call_cua_get_window_state(key_pid, key_wid)

    snap_before = get_onscreen_snapshot(capture_wid)
    cursor_before = get_cursor_pos()

    cua_res = call_cua_press_key(key_pid, key_wid, key)

    snap_mid = get_onscreen_snapshot(capture_wid)
    time.sleep(wait_sec)
    snap_after = get_onscreen_snapshot(capture_wid)
    cursor_after = get_cursor_pos()
    after_img = _step1.capture_window_sck(capture_wid, after_path)

    z_vals = [snap_before["target_z"], snap_mid["target_z"], snap_after["target_z"]]
    z_unchanged = snap_before["target_z"] is not None and all(z == snap_before["target_z"] for z in z_vals)
    front_unchanged = snap_before["frontmost_pid"] == snap_mid["frontmost_pid"] == snap_after["frontmost_pid"]

    report = {
        "test": name,
        "capture_wid": capture_wid,
        "key_pid": key_pid,
        "key_wid": key_wid,
        "key": key,
        "z_before": snap_before["target_z"],
        "z_mid": snap_mid["target_z"],
        "z_after": snap_after["target_z"],
        "z_order_unchanged": z_unchanged,
        "cursor_before": list(cursor_before),
        "cursor_after": list(cursor_after),
        "cursor_unchanged": cursor_before == cursor_after,
        "frontmost_before": snap_before["frontmost_name"],
        "frontmost_mid": snap_mid["frontmost_name"],
        "frontmost_after": snap_after["frontmost_name"],
        "frontmost_unchanged": front_unchanged,
        "mse_diagnostic_only": _step1.mse(before_img, after_img),
        "cua_result": cua_res,
        "before_img": str(before_path),
        "after_img": str(after_path),
    }
    (OUT_DIR / f"{name}_report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False))
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return report


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--name", required=True)
    parser.add_argument("--capture-wid", type=int, required=True)
    parser.add_argument("--key-pid", type=int, required=True)
    parser.add_argument("--key-wid", type=int, default=0)
    parser.add_argument("--key", default="k")
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--interval", type=float, default=1.5)
    args = parser.parse_args()

    kw = args.key_wid if args.key_wid > 0 else None
    if args.repeat <= 1:
        run_test(args.name, args.capture_wid, args.key_pid, kw, args.key)
    else:
        for i in range(1, args.repeat + 1):
            run_test(f"{args.name}_{i}", args.capture_wid, args.key_pid, kw, args.key, wait_sec=args.interval)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
