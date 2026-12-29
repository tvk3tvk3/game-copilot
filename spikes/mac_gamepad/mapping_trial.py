"""Capture the game window and send only a bounded pair of native gamepad buttons."""
from contextlib import suppress
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import time

from AppKit import NSWorkspace
from Quartz import (
    CGWindowListCopyWindowInfo,
    kCGNullWindowID,
    kCGWindowListExcludeDesktopElements,
    kCGWindowListOptionOnScreenOnly,
)

FOLDER = Path(__file__).resolve().parent
capture_path = FOLDER.parent / "mac_skylight_probe" / "01_probe_and_grid.py"
spec = importlib.util.spec_from_file_location("previous_capture", capture_path)
capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capture)


def foreground_game():
    windows = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    ) or []
    front = NSWorkspace.sharedWorkspace().frontmostApplication()
    if front is None:
        return None
    for window in windows:
        title = window.get("kCGWindowName") or ""
        if (
            window.get("kCGWindowLayer") == 0
            and int(window.get("kCGWindowOwnerPID", -1)) == front.processIdentifier()
            and "古代" in title
        ):
            return int(window["kCGWindowNumber"])
    return None


def wait_for_game():
    deadline = time.monotonic() + 38
    while time.monotonic() < deadline:
        window_id = foreground_game()
        if window_id is not None:
            time.sleep(0.75)
            if foreground_game() == window_id:
                return window_id
        time.sleep(0.2)
    raise SystemExit("Game was not foreground during the setup interval")


def send_frame(feed, **frame):
    feed.stdin.write(json.dumps(frame) + "\n")
    feed.stdin.flush()


def main():
    profile = sys.argv[1]
    window_id = wait_for_game()
    print(f"Foreground WeChat game confirmed, wid={window_id}, profile={profile}", flush=True)
    capture.capture_window_sck(window_id, FOLDER / ".work" / f"{profile}-front-before.png")
    with (
        (FOLDER / ".work" / f"{profile}-front-observer.log").open("w") as observer_log,
        subprocess.Popen([FOLDER / "gamepad-observer", "9"], stdout=observer_log) as observer,
        subprocess.Popen(
            [FOLDER / ".work/ojd", "virtual", "feed", "--as", profile],
            text=True,
            stdin=subprocess.PIPE,
        ) as feed,
    ):
        try:
            send_frame(feed, holdMilliseconds=1800)
            time.sleep(2.2)
            for button in ("South", "East"):
                if foreground_game() != window_id:
                    raise RuntimeError("Target lost foreground before pulse")
                send_frame(feed, buttons=[button], holdMilliseconds=220)
                send_frame(feed, holdMilliseconds=800)
                print(f"Sent {button} while target was foreground", flush=True)
                time.sleep(1.1)
            capture.capture_window_sck(
                window_id, FOLDER / ".work" / f"{profile}-front-after.png"
            )
        finally:
            with suppress(BrokenPipeError):
                feed.stdin.close()
        if feed.wait(timeout=4):
            raise SystemExit("OJD virtual feed failed")
        observer.wait(timeout=10)
    print((FOLDER / ".work" / f"{profile}-front-observer.log").read_text())


if __name__ == "__main__":
    main()
