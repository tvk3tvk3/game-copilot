#!/usr/bin/env python3
"""Step 0: Environment, macOS permissions, and SkyLight symbol availability probe."""

from __future__ import annotations

import ctypes
import ctypes.util
import json
import os
import platform
import subprocess
import sys
from pathlib import Path

OUT_DIR = Path(__file__).resolve().parent / "out"


def run_cmd(cmd: list[str]) -> str:
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
        return res.stdout.strip()
    except Exception as exc:
        return f"<error: {exc}>"


def get_system_info() -> dict:
    macos_ver = run_cmd(["sw_vers", "-productVersion"])
    macos_build = run_cmd(["sw_vers", "-buildVersion"])
    chip = run_cmd(["sysctl", "-n", "machdep.cpu.brand_string"])
    mem_bytes_str = run_cmd(["sysctl", "-n", "hw.memsize"])
    try:
        mem_gb = round(int(mem_bytes_str) / (1024 ** 3), 2)
    except ValueError:
        mem_gb = None

    wechat_ver = run_cmd(
        ["defaults", "read", "/Applications/WeChat.app/Contents/Info.plist", "CFBundleShortVersionString"]
    )
    wechat_build = run_cmd(
        ["defaults", "read", "/Applications/WeChat.app/Contents/Info.plist", "CFBundleVersion"]
    )

    screens = []
    try:
        from AppKit import NSScreen

        for i, screen in enumerate(NSScreen.screens()):
            frame = screen.frame()
            scale = float(screen.backingScaleFactor())
            screens.append(
                {
                    "index": i,
                    "logical_size_pt": [float(frame.size.width), float(frame.size.height)],
                    "logical_origin_pt": [float(frame.origin.x), float(frame.origin.y)],
                    "backing_scale_factor": scale,
                    "physical_size_px": [
                        round(float(frame.size.width) * scale),
                        round(float(frame.size.height) * scale),
                    ],
                }
            )
    except Exception as exc:
        screens = [{"error": str(exc)}]

    return {
        "python": sys.version.split()[0],
        "arch": platform.machine(),
        "macos_version": macos_ver,
        "macos_build": macos_build,
        "chip": chip,
        "memory_gb": mem_gb,
        "wechat_version": wechat_ver,
        "wechat_build": wechat_build,
        "screens": screens,
        "host_term": os.environ.get("TERM_PROGRAM") or os.environ.get("SHELL"),
    }


def check_permissions() -> dict:
    perms = {
        "screen_recording": None,
        "accessibility_ax": None,
        "post_event_cg": None,
    }

    try:
        import Quartz

        if hasattr(Quartz, "CGPreflightScreenCaptureAccess"):
            perms["screen_recording"] = bool(Quartz.CGPreflightScreenCaptureAccess())
        if hasattr(Quartz, "CGPreflightPostEventAccess"):
            perms["post_event_cg"] = bool(Quartz.CGPreflightPostEventAccess())
    except Exception as exc:
        perms["quartz_error"] = str(exc)

    try:
        import ApplicationServices

        if hasattr(ApplicationServices, "AXIsProcessTrusted"):
            perms["accessibility_ax"] = bool(ApplicationServices.AXIsProcessTrusted())
    except Exception:
        try:
            as_lib = ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
            as_lib.AXIsProcessTrusted.restype = ctypes.c_bool
            perms["accessibility_ax"] = bool(as_lib.AXIsProcessTrusted())
        except Exception as exc:
            perms["ax_error"] = str(exc)

    return perms


def probe_symbols() -> dict:
    skylight_path = "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight"
    app_services_path = "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"

    libs: dict[str, ctypes.CDLL | None] = {}
    load_errors: dict[str, str] = {}

    for name, path in [("SkyLight", skylight_path), ("ApplicationServices", app_services_path)]:
        try:
            libs[name] = ctypes.CDLL(path)
        except Exception as exc:
            libs[name] = None
            load_errors[name] = str(exc)

    targets = [
        ("SLSMainConnectionID", ["SkyLight"]),
        ("_SLPSSetFrontProcessWithOptions", ["SkyLight"]),
        ("SLPSPostEventRecordTo", ["SkyLight"]),
        ("GetProcessForPID", ["ApplicationServices", "SkyLight"]),
        ("SLSGetConnectionIDForPSN", ["SkyLight"]),
        ("SLEventPostToPid", ["SkyLight"]),
        ("SLSEventPostToPid", ["SkyLight"]),
        ("CGEventPostToPid", ["ApplicationServices", "SkyLight"]),
        ("SLSSetFrontProcessWithOptions", ["SkyLight"]),
    ]

    results = {}
    for sym, search_libs in targets:
        found_in = None
        addr = None
        for lib_name in search_libs:
            lib = libs.get(lib_name)
            if lib is None:
                continue
            try:
                fn = getattr(lib, sym)
                found_in = lib_name
                addr = hex(ctypes.cast(fn, ctypes.c_void_p).value or 0)
                break
            except AttributeError:
                continue
        results[sym] = {
            "available": found_in is not None,
            "library": found_in,
            "address": addr,
        }

    # Check SLSMainConnectionID live return value (safe read-only query)
    if results["SLSMainConnectionID"]["available"] and libs["SkyLight"] is not None:
        try:
            fn = libs["SkyLight"].SLSMainConnectionID
            fn.restype = ctypes.c_int
            cid = int(fn())
            results["SLSMainConnectionID"]["sample_cid"] = cid
        except Exception as exc:
            results["SLSMainConnectionID"]["call_error"] = str(exc)

    return {"load_errors": load_errors, "symbols": results}


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    report = {
        "system": get_system_info(),
        "permissions": check_permissions(),
        "skylight_probe": probe_symbols(),
    }

    out_path = OUT_DIR / "00_env_probe.json"
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False))
    print(json.dumps(report, indent=2, ensure_ascii=False))
    print(f"\nSaved: {out_path}")

    perms = report["permissions"]
    missing = [
        k for k in ("screen_recording", "accessibility_ax", "post_event_cg")
        if perms.get(k) is not True
    ]
    if missing:
        print(f"\n[STOP] Missing required permissions: {', '.join(missing)}")
        print("Please grant them in System Settings -> Privacy & Security and restart this host/terminal.")
        return 2

    syms = report["skylight_probe"]["symbols"]
    core_missing = [
        s for s in ("SLSMainConnectionID", "_SLPSSetFrontProcessWithOptions", "SLPSPostEventRecordTo")
        if not syms.get(s, {}).get("available")
    ]
    if core_missing:
        print(f"\n[STOP] Missing core SkyLight symbols: {', '.join(core_missing)}")
        return 3

    print("\n[OK] Environment, permissions, and core SkyLight symbols are ready.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
