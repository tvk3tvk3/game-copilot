#!/usr/bin/env python3
"""Step 1: Window discovery, ScreenCaptureKit capture, 10x10 normalized grid overlay, and occlusion smoke test."""

from __future__ import annotations

import argparse
import json
import subprocess
import threading
import time
from pathlib import Path

import numpy as np
from AppKit import NSScreen
from PIL import Image, ImageDraw
import Quartz
import ScreenCaptureKit as SCK

OUT_DIR = Path(__file__).resolve().parent / "out"
KEYWORDS = ("wechat", "wechatappex", "weapp", "wx", "微信")


def list_target_processes() -> list[dict]:
    try:
        out = subprocess.check_output(["ps", "-axo", "pid,ppid,comm,args"], text=True, timeout=5)
    except Exception:
        return []
    procs = []
    for line in out.splitlines()[1:]:
        parts = line.strip().split(None, 3)
        if len(parts) < 3:
            continue
        pid, ppid, comm = int(parts[0]), int(parts[1]), parts[2]
        args = parts[3] if len(parts) > 3 else ""
        low = f"{comm} {args}".lower()
        if any(k in low for k in KEYWORDS):
            procs.append({"pid": pid, "ppid": ppid, "comm": comm, "args": args[:240]})
    return procs


def list_target_windows() -> list[dict]:
    opts = Quartz.kCGWindowListOptionAll | Quartz.kCGWindowListExcludeDesktopElements
    raw = Quartz.CGWindowListCopyWindowInfo(opts, Quartz.kCGNullWindowID) or []
    wins = []
    for z_idx, w in enumerate(raw):
        owner = str(w.get("kCGWindowOwnerName", ""))
        title = str(w.get("kCGWindowName", ""))
        low = f"{owner} {title}".lower()
        if not any(k in low for k in KEYWORDS):
            continue
        b = w.get("kCGWindowBounds", {})
        wins.append(
            {
                "z_index": z_idx,
                "window_id": int(w.get("kCGWindowNumber", 0)),
                "owner_name": owner,
                "owner_pid": int(w.get("kCGWindowOwnerPID", 0)),
                "title": title,
                "layer": int(w.get("kCGWindowLayer", 0)),
                "is_onscreen": bool(w.get("kCGWindowIsOnscreen", False)),
                "alpha": float(w.get("kCGWindowAlpha", 1.0)),
                "bounds_pt": {
                    "x": float(b.get("X", 0)),
                    "y": float(b.get("Y", 0)),
                    "w": float(b.get("Width", 0)),
                    "h": float(b.get("Height", 0)),
                },
            }
        )
    return wins


def get_scale_for_rect(x: float, y: float, w: float, h: float) -> float:
    cx = x + w / 2.0
    cy = y + h / 2.0
    screens = NSScreen.screens()
    if not screens:
        return 2.0
    primary_h = float(screens[0].frame().size.height)
    ns_y = primary_h - cy
    for s in screens:
        f = s.frame()
        if f.origin.x <= cx <= f.origin.x + f.size.width and f.origin.y <= ns_y <= f.origin.y + f.size.height:
            return float(s.backingScaleFactor())
    return float(screens[0].backingScaleFactor())


def capture_window_sck(window_id: int, out_path: Path | None = None) -> Image.Image:
    result: dict = {"image": None, "error": None}
    done = threading.Event()

    def on_content(content, error):
        if error is not None:
            result["error"] = f"getShareableContent: {error}"
            done.set()
            return

        target = None
        for win in content.windows():
            if int(win.windowID()) == int(window_id):
                target = win
                break
        if target is None:
            result["error"] = f"Window {window_id} not found in SCShareableContent"
            done.set()
            return

        frame = target.frame()
        scale = get_scale_for_rect(
            float(frame.origin.x),
            float(frame.origin.y),
            float(frame.size.width),
            float(frame.size.height),
        )
        flt = SCK.SCContentFilter.alloc().initWithDesktopIndependentWindow_(target)
        cfg = SCK.SCStreamConfiguration.alloc().init()
        cfg.setWidth_(max(1, int(round(float(frame.size.width) * scale))))
        cfg.setHeight_(max(1, int(round(float(frame.size.height) * scale))))
        cfg.setShowsCursor_(False)
        cfg.setCaptureResolution_(1) if hasattr(cfg, "setCaptureResolution_") else None

        def on_image(cg_image, img_err):
            if img_err is not None or cg_image is None:
                result["error"] = f"captureImage: {img_err}"
                done.set()
                return
            try:
                w = Quartz.CGImageGetWidth(cg_image)
                h = Quartz.CGImageGetHeight(cg_image)
                bpr = Quartz.CGImageGetBytesPerRow(cg_image)
                provider = Quartz.CGImageGetDataProvider(cg_image)
                data = Quartz.CGDataProviderCopyData(provider)
                buf = bytes(data)[: h * bpr]
                arr = np.frombuffer(buf, dtype=np.uint8).reshape((h, bpr // 4, 4))[:, :w, :]
                # BGRA -> RGB
                rgb = arr[:, :, [2, 1, 0]].copy()
                img = Image.fromarray(rgb, mode="RGB")
                result["image"] = img
                result["scale"] = scale
                result["logical_bounds_pt"] = [
                    float(frame.origin.x),
                    float(frame.origin.y),
                    float(frame.size.width),
                    float(frame.size.height),
                ]
            except Exception as exc:
                result["error"] = f"decode CGImage: {exc}"
            finally:
                done.set()

        SCK.SCScreenshotManager.captureImageWithFilter_configuration_completionHandler_(
            flt, cfg, on_image
        )

    SCK.SCShareableContent.getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler_(
        True, False, on_content
    )

    if not done.wait(timeout=8.0):
        raise RuntimeError("ScreenCaptureKit capture timed out")
    if result["error"] is not None:
        raise RuntimeError(result["error"])
    img: Image.Image = result["image"]
    if out_path is not None:
        img.save(out_path)
    return img


def capture_window_screencapture_cli(window_id: int, out_path: Path) -> Image.Image:
    subprocess.run(
        ["screencapture", "-l", str(window_id), "-x", "-o", str(out_path)],
        check=True,
        timeout=8,
    )
    return Image.open(out_path).convert("RGB")


def draw_grid(img: Image.Image, out_path: Path) -> None:
    canvas = img.copy()
    draw = ImageDraw.Draw(canvas)
    w, h = canvas.size
    for i in range(1, 10):
        x = int(round(w * i / 10.0))
        y = int(round(h * i / 10.0))
        draw.line([(x, 0), (x, h)], fill=(0, 255, 128), width=2 if i == 5 else 1)
        draw.line([(0, y), (w, y)], fill=(0, 255, 128), width=2 if i == 5 else 1)
        draw.text((x + 4, 4), f"{i/10:.1f}", fill=(255, 255, 0))
        draw.text((4, y + 4), f"{i/10:.1f}", fill=(255, 255, 0))
    for ix in range(10):
        for iy in range(10):
            cx = int(round(w * (ix + 0.5) / 10.0))
            cy = int(round(h * (iy + 0.5) / 10.0))
            draw.text((cx - 18, cy - 6), f"({ix/10+0.05:.2f},{iy/10+0.05:.2f})", fill=(255, 80, 80))
    canvas.save(out_path)


def frame_stats(img: Image.Image) -> dict:
    arr = np.asarray(img, dtype=np.float32)
    return {
        "mean": round(float(arr.mean()), 2),
        "std": round(float(arr.std()), 2),
        "min": int(arr.min()),
        "max": int(arr.max()),
        "size_px": [img.size[0], img.size[1]],
    }


def mse(a: Image.Image, b: Image.Image) -> float:
    aa = np.asarray(a, dtype=np.float32)
    bb = np.asarray(b, dtype=np.float32)
    if aa.shape != bb.shape:
        return -1.0
    return round(float(np.mean((aa - bb) ** 2)), 3)


def print_coord_check(win: dict, img: Image.Image) -> dict:
    b = win["bounds_pt"]
    scale_x = img.size[0] / b["w"] if b["w"] else 0
    scale_y = img.size[1] / b["h"] if b["h"] else 0
    screens = NSScreen.screens()
    primary_h = float(screens[0].frame().size.height) if screens else 0.0
    info = {
        "window_bounds_cg_top_left_pt": b,
        "capture_size_px": [img.size[0], img.size[1]],
        "effective_scale_x": round(scale_x, 4),
        "effective_scale_y": round(scale_y, 4),
        "primary_screen_height_pt": primary_h,
        "sample_center_cg_pt": [round(b["x"] + b["w"] / 2, 2), round(b["y"] + b["h"] / 2, 2)],
        "sample_center_ns_local_bottom_left_pt": [round(b["w"] / 2, 2), round(b["h"] / 2, 2)],
        "sample_center_px": [round(img.size[0] / 2, 1), round(img.size[1] / 2, 1)],
    }
    return info


def main() -> int:
    parser = argparse.ArgumentParser(description="WeChat mini-game window probe & ScreenCaptureKit grid")
    parser.add_argument("--window-id", type=int, default=0, help="Target CGWindowID to capture")
    parser.add_argument("--method", choices=["sck", "cli", "both"], default="both")
    parser.add_argument("--smoke-sec", type=int, default=0, help="Run occlusion keepalive smoke test for N seconds")
    parser.add_argument("--smoke-interval", type=float, default=3.0, help="Seconds between smoke frames")
    args = parser.parse_args()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    procs = list_target_processes()
    wins = list_target_windows()

    summary = {"processes": procs, "windows": wins}
    (OUT_DIR / "01_windows.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False))

    print("=== Matching Processes ===")
    for p in procs:
        print(f"  PID={p['pid']:6d} PPID={p['ppid']:6d} {p['comm']}  {p['args'][:100]}")

    print("\n=== Matching Windows (layer=0 & size>=100 first) ===")
    ordered = sorted(
        wins,
        key=lambda w: (0 if (w["layer"] == 0 and w["bounds_pt"]["w"] >= 100 and w["bounds_pt"]["h"] >= 100) else 1, w["z_index"]),
    )
    for w in ordered:
        b = w["bounds_pt"]
        print(
            f"  wid={w['window_id']:6d} pid={w['owner_pid']:6d} layer={w['layer']:4d} "
            f"z={w['z_index']:3d} on={int(w['is_onscreen'])} "
            f"({b['x']:.0f},{b['y']:.0f} {b['w']:.0f}x{b['h']:.0f}) "
            f"owner={w['owner_name']!r} title={w['title']!r}"
        )

    if not args.window_id:
        print("\nSaved window list to out/01_windows.json. Re-run with --window-id <ID> to capture grid.")
        return 0

    win = next((w for w in wins if w["window_id"] == args.window_id), None)
    if win is None:
        print(f"\n[ERROR] Window ID {args.window_id} not found.")
        return 1

    img = None
    if args.method in ("sck", "both"):
        try:
            img = capture_window_sck(args.window_id, OUT_DIR / "grid_raw_sck.png")
            print(f"\n[SCK] captured {img.size} stats={frame_stats(img)}")
        except Exception as exc:
            print(f"\n[SCK] failed: {exc}")

    if args.method in ("cli", "both"):
        try:
            cli_img = capture_window_screencapture_cli(args.window_id, OUT_DIR / "grid_raw_cli.png")
            print(f"[CLI] captured {cli_img.size} stats={frame_stats(cli_img)}")
            if img is None:
                img = cli_img
        except Exception as exc:
            print(f"[CLI] failed: {exc}")

    if img is None:
        print("[ERROR] All capture methods failed.")
        return 2

    draw_grid(img, OUT_DIR / "grid_ref.png")
    coord = print_coord_check(win, img)
    print("\n=== Coordinate Check ===")
    print(json.dumps(coord, indent=2, ensure_ascii=False))
    print(f"\nSaved grid: {OUT_DIR / 'grid_ref.png'}")

    if args.smoke_sec > 0:
        print(f"\n=== Occlusion Smoke Test ({args.smoke_sec}s, every {args.smoke_interval}s) ===")
        samples = []
        prev = None
        t0 = time.monotonic()
        idx = 0
        while True:
            elapsed = time.monotonic() - t0
            if elapsed > args.smoke_sec and idx >= 2:
                break
            try:
                frame = capture_window_sck(args.window_id)
                st = frame_stats(frame)
                diff = mse(prev, frame) if prev is not None else None
                sample = {"idx": idx, "t": round(elapsed, 2), "stats": st, "mse_prev": diff}
                samples.append(sample)
                print(f"  frame#{idx:02d} t={sample['t']:5.2f}s mean={st['mean']:6.2f} std={st['std']:6.2f} mse={diff}")
                if idx == 0:
                    frame.save(OUT_DIR / "smoke_first.png")
                frame.save(OUT_DIR / "smoke_last.png")
                prev = frame
            except Exception as exc:
                print(f"  frame#{idx:02d} ERROR: {exc}")
                samples.append({"idx": idx, "t": round(elapsed, 2), "error": str(exc)})
            idx += 1
            if time.monotonic() - t0 >= args.smoke_sec:
                break
            time.sleep(args.smoke_interval)
        (OUT_DIR / "01_smoke.json").write_text(json.dumps({"window_id": args.window_id, "coord": coord, "samples": samples}, indent=2))
        print(f"Saved smoke log: {OUT_DIR / '01_smoke.json'}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
