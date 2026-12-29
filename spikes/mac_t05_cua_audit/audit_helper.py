#!/usr/bin/env python3
"""T0.5-CUA-Audit helper: wraps upstream `cua-driver call click` with Z-order, cursor, frontmost, and SCK before/after capture."""

from __future__ import annotations

import argparse
import importlib.util
import json
import subprocess
import time
from pathlib import Path

from AppKit import NSWorkspace
import Quartz

# Read-only import of capture_window_sck from previous spike
_step1_path = Path(__file__).resolve().parents[1] / "mac_skylight_probe" / "01_probe_and_grid.py"
_spec = importlib.util.spec_from_file_location("probe_grid", _step1_path)
_step1 = importlib.util.module_from_spec(_spec)
assert _spec and _spec.loader
_spec.loader.exec_module(_step1)

OUT_DIR = Path(__file__).resolve().parent / "out"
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
SOCK_PATH = OUT_DIR / "cua.sock"


def get_cursor_pos() -> tuple[float, float]:
    ev = Quartz.CGEventCreate(None)
    pt = Quartz.CGEventGetLocation(ev)
    return (round(float(pt.x), 2), round(float(pt.y), 2))


def get_onscreen_snapshot(wid: int) -> dict:
    opts = Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements
    raw = Quartz.CGWindowListCopyWindowInfo(opts, Quartz.kCGNullWindowID) or []
    target_z = None
    bounds = None
    for idx, w in enumerate(raw):
        if int(w.get("kCGWindowNumber", 0)) == int(wid):
            target_z = idx
            b = w.get("kCGWindowBounds", {})
            bounds = {
                "x": float(b.get("X", 0)),
                "y": float(b.get("Y", 0)),
                "w": float(b.get("Width", 0)),
                "h": float(b.get("Height", 0)),
            }
            break
    front = NSWorkspace.sharedWorkspace().frontmostApplication()
    return {
        "t": time.monotonic(),
        "target_z": target_z,
        "bounds": bounds,
        "frontmost_pid": int(front.processIdentifier()) if front else None,
        "frontmost_name": str(front.localizedName()) if front else None,
    }


def call_cua_get_window_state(
    pid: int, wid: int, out_file: Path, session: str = "t05_audit"
) -> dict:
    payload = {
        "pid": int(pid),
        "window_id": int(wid),
        "session": session,
        "include_accessibility_tree": False,
        "include_screenshot": True,
        "max_image_dimension": 0,
        "screenshot_out_file": str(out_file),
        "verbose": True,
    }
    cmd = [
        str(CUA_BIN),
        "call",
        "get_window_state",
        json.dumps(payload),
        "--socket",
        str(SOCK_PATH),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    parsed = None
    try:
        parsed = json.loads(res.stdout)
    except Exception:
        pass
    return {
        "returncode": res.returncode,
        "stdout": res.stdout.strip()[:600],
        "stderr": res.stderr.strip(),
        "parsed": parsed,
    }


def call_cua_click(
    pid: int,
    wid: int,
    x_px: float,
    y_px: float,
    debug_img: Path,
    session: str = "t05_audit",
    capture_id: str | None = None,
) -> dict:
    payload = {
        "target": {"kind": "window", "pid": int(pid), "window_id": int(wid)},
        "session": session,
        "x": float(x_px),
        "y": float(y_px),
        "button": "left",
        "delivery_mode": "background",
        "debug_image_out": str(debug_img),
    }
    if capture_id:
        payload["capture_id"] = capture_id
    cmd = [
        str(CUA_BIN),
        "call",
        "click",
        json.dumps(payload),
        "--socket",
        str(SOCK_PATH),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    return {
        "returncode": res.returncode,
        "stdout": res.stdout.strip(),
        "stderr": res.stderr.strip(),
        "payload": payload,
    }


def run_case(case_name: str, pid: int, wid: int, nx: float, ny: float, wait_sec: float = 1.5) -> dict:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    before_path = OUT_DIR / f"{case_name}_before.png"
    after_path = OUT_DIR / f"{case_name}_after.png"
    crosshair_path = OUT_DIR / f"{case_name}_crosshair.png"

    before_img = _step1.capture_window_sck(wid, before_path)
    state_res = call_cua_get_window_state(pid, wid, OUT_DIR / f"{case_name}_cua_state.png")
    parsed = state_res.get("parsed") or {}
    w_px = float(parsed.get("screenshot_width") or before_img.size[0])
    h_px = float(parsed.get("screenshot_height") or before_img.size[1])
    capture_id = parsed.get("capture_id")
    x_px = round(w_px * nx, 1)
    y_px = round(h_px * ny, 1)

    snap_before = get_onscreen_snapshot(wid)
    cursor_before = get_cursor_pos()

    cua_res = call_cua_click(pid, wid, x_px, y_px, crosshair_path, capture_id=capture_id)

    snap_mid = get_onscreen_snapshot(wid)
    time.sleep(wait_sec)
    snap_after = get_onscreen_snapshot(wid)
    cursor_after = get_cursor_pos()
    after_img = _step1.capture_window_sck(wid, after_path)

    z_vals = [s["target_z"] for s in (snap_before, snap_mid, snap_after) if s["target_z"] is not None]
    z_unchanged = (
        len(z_vals) == 3
        and snap_before["target_z"] is not None
        and all(z == snap_before["target_z"] for z in z_vals)
    )
    front_unchanged = (
        snap_before["frontmost_pid"] == snap_mid["frontmost_pid"] == snap_after["frontmost_pid"]
    )

    report = {
        "case": case_name,
        "pid": pid,
        "window_id": wid,
        "nx": nx,
        "ny": ny,
        "click_px": [x_px, y_px],
        "size_px": [w_px, h_px],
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
        "crosshair_img": str(crosshair_path),
        "after_img": str(after_path),
    }
    (OUT_DIR / f"{case_name}_report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False))
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return report


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--case", required=True)
    parser.add_argument("--pid", type=int, required=True)
    parser.add_argument("--window-id", type=int, required=True)
    parser.add_argument("--nx", type=float, required=True)
    parser.add_argument("--ny", type=float, required=True)
    parser.add_argument("--wait", type=float, default=1.5)
    args = parser.parse_args()
    run_case(args.case, args.pid, args.window_id, args.nx, args.ny, args.wait)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
