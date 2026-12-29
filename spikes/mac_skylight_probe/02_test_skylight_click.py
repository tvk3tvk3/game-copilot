#!/usr/bin/env python3
"""Step 2 & Step 3: SkyLight Focus-without-Raise + Primer Click background click probe."""

from __future__ import annotations

import argparse
import ctypes
import importlib.util
import json
import struct
import time
from pathlib import Path

from AppKit import NSEvent, NSProcessInfo, NSRunningApplication, NSWorkspace
from Foundation import NSPoint
from PIL import ImageDraw
import Quartz

# Import Step 1 helpers without requiring package __init__.py
_step1_path = Path(__file__).resolve().parent / "01_probe_and_grid.py"
_spec = importlib.util.spec_from_file_location("probe_grid", _step1_path)
_step1 = importlib.util.module_from_spec(_spec)
assert _spec and _spec.loader
_spec.loader.exec_module(_step1)

OUT_DIR = Path(__file__).resolve().parent / "out"


class ProcessSerialNumber(ctypes.Structure):
    _fields_ = [("highLongOfPSN", ctypes.c_uint32), ("lowLongOfPSN", ctypes.c_uint32)]


class SkyLightBridge:
    def __init__(self) -> None:
        self.sl = ctypes.CDLL("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight")
        self.as_lib = ctypes.CDLL(
            "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
        )

        self.sl.SLSMainConnectionID.restype = ctypes.c_int

        self.as_lib.GetProcessForPID.argtypes = [ctypes.c_int, ctypes.POINTER(ProcessSerialNumber)]
        self.as_lib.GetProcessForPID.restype = ctypes.c_int32

        self.sl._SLPSSetFrontProcessWithOptions.argtypes = [
            ctypes.POINTER(ProcessSerialNumber),
            ctypes.c_uint32,
            ctypes.c_uint32,
        ]
        self.sl._SLPSSetFrontProcessWithOptions.restype = ctypes.c_int32

        self.sl.SLPSPostEventRecordTo.argtypes = [
            ctypes.POINTER(ProcessSerialNumber),
            ctypes.POINTER(ctypes.c_uint8),
        ]
        self.sl.SLPSPostEventRecordTo.restype = ctypes.c_int32

        self.has_sl_post_pid = hasattr(self.sl, "SLEventPostToPid")
        if self.has_sl_post_pid:
            self.sl.SLEventPostToPid.argtypes = [ctypes.c_int, ctypes.c_void_p]
            self.sl.SLEventPostToPid.restype = ctypes.c_int32

    def get_psn(self, pid: int) -> ProcessSerialNumber:
        psn = ProcessSerialNumber()
        err = self.as_lib.GetProcessForPID(int(pid), ctypes.byref(psn))
        if err != 0:
            raise RuntimeError(f"GetProcessForPID({pid}) failed with OSStatus={err}")
        return psn

    def set_front_without_raise(self, pid: int, wid: int = 0, mode: int = 0x200) -> int:
        psn = self.get_psn(pid)
        return int(self.sl._SLPSSetFrontProcessWithOptions(ctypes.byref(psn), int(wid), int(mode)))

    def post_window_key_focus(self, pid: int, wid: int, state: int) -> int:
        """Send yabai-style 248-byte event record (state=0x01 focus, 0x02 release)."""
        psn = self.get_psn(pid)
        buf = (ctypes.c_uint8 * 0xF8)()
        buf[0x04] = 0xF8
        buf[0x08] = int(state) & 0xFF
        struct.pack_into("<I", buf, 0x3C, int(wid))
        return int(self.sl.SLPSPostEventRecordTo(ctypes.byref(psn), buf))


def get_window_info(wid: int) -> dict | None:
    opts = Quartz.kCGWindowListOptionAll | Quartz.kCGWindowListExcludeDesktopElements
    raw = Quartz.CGWindowListCopyWindowInfo(opts, Quartz.kCGNullWindowID) or []
    for z_idx, w in enumerate(raw):
        if int(w.get("kCGWindowNumber", 0)) == int(wid):
            b = w.get("kCGWindowBounds", {})
            return {
                "z_index": z_idx,
                "window_id": int(wid),
                "owner_pid": int(w.get("kCGWindowOwnerPID", 0)),
                "owner_name": str(w.get("kCGWindowOwnerName", "")),
                "layer": int(w.get("kCGWindowLayer", 0)),
                "bounds_pt": {
                    "x": float(b.get("X", 0)),
                    "y": float(b.get("Y", 0)),
                    "w": float(b.get("Width", 0)),
                    "h": float(b.get("Height", 0)),
                },
            }
    return None


def get_z_order_snapshot(wid: int) -> dict:
    opts = Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements
    raw = Quartz.CGWindowListCopyWindowInfo(opts, Quartz.kCGNullWindowID) or []
    target_z = None
    top_wins = []
    for idx, w in enumerate(raw):
        cur_wid = int(w.get("kCGWindowNumber", 0))
        layer = int(w.get("kCGWindowLayer", 0))
        if cur_wid == int(wid):
            target_z = idx
        if layer == 0 and len(top_wins) < 5:
            top_wins.append(
                {
                    "z": idx,
                    "wid": cur_wid,
                    "owner": str(w.get("kCGWindowOwnerName", "")),
                    "pid": int(w.get("kCGWindowOwnerPID", 0)),
                }
            )
    front = NSWorkspace.sharedWorkspace().frontmostApplication()
    return {
        "t": time.monotonic(),
        "target_z": target_z,
        "top_layer0": top_wins,
        "frontmost_pid": int(front.processIdentifier()) if front else None,
        "frontmost_name": str(front.localizedName()) if front else None,
    }


def get_cursor_pos() -> tuple[float, float]:
    ev = Quartz.CGEventCreate(None)
    pt = Quartz.CGEventGetLocation(ev)
    return (round(float(pt.x), 2), round(float(pt.y), 2))


def post_cg_click_to_pid(
    pid: int,
    wid: int,
    cg_x: float,
    cg_y: float,
    ns_local_x: float | None = None,
    ns_local_y: float | None = None,
    hold_ms: int = 80,
    use_nsevent: bool = True,
) -> None:
    """Construct mouseDown/mouseUp (via NSEvent w/ systemUptime when window-targeted) and post to PID."""
    if use_nsevent and ns_local_x is not None and ns_local_y is not None:
        ts = float(NSProcessInfo.processInfo().systemUptime())
        pt = NSPoint(ns_local_x, ns_local_y)
        ns_down = NSEvent.mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure_(
            1,  # NSEventTypeLeftMouseDown
            pt,
            0,
            ts,
            int(wid),
            None,
            0,
            1,
            1.0,
        )
        ns_up = NSEvent.mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure_(
            2,  # NSEventTypeLeftMouseUp
            pt,
            0,
            ts + hold_ms / 1000.0,
            int(wid),
            None,
            0,
            1,
            0.0,
        )
        cg_down = ns_down.CGEvent()
        cg_up = ns_up.CGEvent()
        # Ensure global CG location is also set accurately
        Quartz.CGEventSetLocation(cg_down, (cg_x, cg_y))
        Quartz.CGEventSetLocation(cg_up, (cg_x, cg_y))
    else:
        cg_down = Quartz.CGEventCreateMouseEvent(
            None, Quartz.kCGEventLeftMouseDown, (cg_x, cg_y), Quartz.kCGMouseButtonLeft
        )
        cg_up = Quartz.CGEventCreateMouseEvent(
            None, Quartz.kCGEventLeftMouseUp, (cg_x, cg_y), Quartz.kCGMouseButtonLeft
        )

    Quartz.CGEventPostToPid(int(pid), cg_down)
    time.sleep(hold_ms / 1000.0)
    Quartz.CGEventPostToPid(int(pid), cg_up)


def compute_coords(bounds_pt: dict, nx: float, ny: float) -> dict:
    cg_x = bounds_pt["x"] + bounds_pt["w"] * nx
    cg_y = bounds_pt["y"] + bounds_pt["h"] * ny
    # NSEvent window-local coordinates use bottom-left origin in logical points
    ns_local_x = bounds_pt["w"] * nx
    ns_local_y = bounds_pt["h"] * (1.0 - ny)
    return {
        "nx": nx,
        "ny": ny,
        "cg_global_pt": [round(cg_x, 2), round(cg_y, 2)],
        "ns_local_bottom_left_pt": [round(ns_local_x, 2), round(ns_local_y, 2)],
    }


def save_crosshair(wid: int, nx: float, ny: float, out_path: Path) -> dict:
    win = get_window_info(wid)
    if not win:
        raise RuntimeError(f"Window {wid} not found")
    img = _step1.capture_window_sck(wid)
    w, h = img.size
    px = int(round(w * nx))
    py = int(round(h * ny))
    draw = ImageDraw.Draw(img)
    r = 18
    draw.ellipse([(px - r, py - r), (px + r, py + r)], outline=(255, 0, 0), width=3)
    draw.line([(px - r - 10, py), (px + r + 10, py)], fill=(255, 0, 0), width=2)
    draw.line([(px, py - r - 10), (px, py + r + 10)], fill=(255, 0, 0), width=2)
    img.save(out_path)
    coords = compute_coords(win["bounds_pt"], nx, ny)
    coords["pixel_xy"] = [px, py]
    coords["capture_size_px"] = [w, h]
    coords["bounds_pt"] = win["bounds_pt"]
    return coords


def run_single_probe(
    bridge: SkyLightBridge,
    name: str,
    wid: int,
    target_pid: int,
    nx: float,
    ny: float,
    use_front_process: bool,
    wait_after_sec: float = 1.5,
) -> dict:
    before_img = _step1.capture_window_sck(wid, OUT_DIR / f"{name}_before.png")
    win = get_window_info(wid)
    if not win:
        raise RuntimeError(f"Window {wid} disappeared")
    coords = compute_coords(win["bounds_pt"], nx, ny)
    cg_x, cg_y = coords["cg_global_pt"]
    ns_x, ns_y = coords["ns_local_bottom_left_pt"]

    cursor_before = get_cursor_pos()
    z_samples = [get_z_order_snapshot(wid)]
    initial_z = z_samples[0]["target_z"]
    prev_pid = z_samples[0]["frontmost_pid"]

    front_rc = None
    restore_rc = None
    focus_rc = None
    release_rc = None

    t_front_start = None
    t_front_end = None

    try:
        if use_front_process:
            t_front_start = time.monotonic()
            front_rc = bridge.set_front_without_raise(target_pid, wid, 0x200)
            z_samples.append(get_z_order_snapshot(wid))

        focus_rc = bridge.post_window_key_focus(target_pid, wid, 0x01)
        time.sleep(0.02)
        z_samples.append(get_z_order_snapshot(wid))

        # Off-screen Primer Click (-1, -1) to open Chromium/WMPF User Activation Gate
        post_cg_click_to_pid(target_pid, wid, -1.0, -1.0, hold_ms=30, use_nsevent=False)
        time.sleep(0.02)

        # Target click
        post_cg_click_to_pid(
            target_pid,
            wid,
            cg_x,
            cg_y,
            ns_local_x=ns_x,
            ns_local_y=ns_y,
            hold_ms=80,
            use_nsevent=True,
        )
        z_samples.append(get_z_order_snapshot(wid))

        release_rc = bridge.post_window_key_focus(target_pid, wid, 0x02)
    finally:
        if use_front_process and prev_pid and prev_pid != target_pid:
            restore_rc = bridge.set_front_without_raise(prev_pid, 0, 0x200)
            t_front_end = time.monotonic()
            z_samples.append(get_z_order_snapshot(wid))

    time.sleep(wait_after_sec)
    z_samples.append(get_z_order_snapshot(wid))
    cursor_after = get_cursor_pos()
    after_img = _step1.capture_window_sck(wid, OUT_DIR / f"{name}_after.png")

    z_values = [s["target_z"] for s in z_samples if s["target_z"] is not None]
    z_unchanged = all(z == initial_z for z in z_values) and (initial_z is not None and initial_z > 0)
    # Also check if target ever became z=0 (topmost layer0) or moved closer to front
    min_z = min(z_values) if z_values else None
    z_raised = (min_z is not None and initial_z is not None and min_z < initial_z)

    front_changed_samples = [
        s for s in z_samples if s["frontmost_pid"] is not None and s["frontmost_pid"] != prev_pid
    ]
    flicker_ms = 0.0
    if t_front_start is not None and t_front_end is not None and front_changed_samples:
        flicker_ms = round((t_front_end - t_front_start) * 1000.0, 2)

    return {
        "probe": name,
        "target_pid": target_pid,
        "window_id": wid,
        "use_front_process": use_front_process,
        "coords": coords,
        "rc": {
            "front_rc": front_rc,
            "focus_rc": focus_rc,
            "release_rc": release_rc,
            "restore_rc": restore_rc,
        },
        "cursor_before": list(cursor_before),
        "cursor_after": list(cursor_after),
        "cursor_unchanged": cursor_before == cursor_after,
        "initial_z": initial_z,
        "min_z_observed": min_z,
        "z_order_unchanged": z_unchanged and not z_raised,
        "frontmost_flicker_ms": flicker_ms,
        "frontmost_changed": len(front_changed_samples) > 0,
        "mse_diagnostic_only": _step1.mse(before_img, after_img),
        "before_img": str(OUT_DIR / f"{name}_before.png"),
        "after_img": str(OUT_DIR / f"{name}_after.png"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="SkyLight Focus-without-Raise click probe")
    parser.add_argument("--window-id", type=int, required=True)
    parser.add_argument("--wechat-pid", type=int, required=True)
    parser.add_argument("--appex-pid", type=int, default=0)
    parser.add_argument("--nx", type=float, required=True)
    parser.add_argument("--ny", type=float, required=True)
    parser.add_argument(
        "--mode",
        choices=["crosshair", "s1", "s2", "s3_s1", "s3_s2", "all", "repeat5"],
        default="crosshair",
    )
    parser.add_argument("--repeat-pid", type=int, default=0, help="PID for repeat5")
    parser.add_argument("--repeat-front", action="store_true", help="Use _SLPSSetFrontProcessWithOptions in repeat5")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    crosshair_info = save_crosshair(args.window_id, args.nx, args.ny, OUT_DIR / "target_crosshair.png")
    print("=== Crosshair Saved ===")
    print(json.dumps(crosshair_info, indent=2, ensure_ascii=False))

    if args.mode == "crosshair":
        return 0

    bridge = SkyLightBridge()
    results = []

    if args.mode == "repeat5":
        pid = args.repeat_pid or args.wechat_pid
        for i in range(1, 6):
            res = run_single_probe(
                bridge,
                f"repeat5_{i}",
                args.window_id,
                pid,
                args.nx,
                args.ny,
                use_front_process=args.repeat_front,
            )
            results.append(res)
            print(f"[repeat5 #{i}] z_unchanged={res['z_order_unchanged']} cursor_unchanged={res['cursor_unchanged']} mse={res['mse_diagnostic_only']}")
        (OUT_DIR / "03_repeat5_report.json").write_text(json.dumps(results, indent=2, ensure_ascii=False))
        return 0

    plan = []
    if args.mode in ("s1", "all"):
        plan.append(("S1_wechat_no_front", args.wechat_pid, False))
    if args.mode in ("s2", "all"):
        plan.append(("S2_wechat_front_no_raise", args.wechat_pid, True))
    if args.mode in ("s3_s1", "all") and args.appex_pid:
        plan.append(("S3_appex_no_front", args.appex_pid, False))
    if args.mode in ("s3_s2", "all") and args.appex_pid:
        plan.append(("S3_appex_front_no_raise", args.appex_pid, True))

    for name, pid, use_front in plan:
        res = run_single_probe(bridge, name, args.window_id, pid, args.nx, args.ny, use_front_process=use_front)
        results.append(res)
        print(json.dumps(res, indent=2, ensure_ascii=False))

    (OUT_DIR / "02_skylight_report.json").write_text(json.dumps(results, indent=2, ensure_ascii=False))
    print(f"\nSaved report: {OUT_DIR / '02_skylight_report.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
