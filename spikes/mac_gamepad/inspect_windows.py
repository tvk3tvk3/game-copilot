"""Read-only window identification for the hand-operated test setup."""
from AppKit import NSWorkspace
from Quartz import (
    CGWindowListCopyWindowInfo,
    kCGNullWindowID,
    kCGWindowListExcludeDesktopElements,
    kCGWindowListOptionOnScreenOnly,
)

front = NSWorkspace.sharedWorkspace().frontmostApplication()
print("Foreground app:", front.localizedName(), flush=True)
windows = CGWindowListCopyWindowInfo(
    kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
    kCGNullWindowID,
) or []
for index, window in enumerate(windows):
    if window.get("kCGWindowLayer") != 0:
        continue
    name = window["kCGWindowOwnerName"]
    if "wechat" not in name.lower() and "微信" not in name:
        continue
    number = window["kCGWindowNumber"]
    bounds = window["kCGWindowBounds"]
    title_matches = "古代" in (window.get("kCGWindowName") or "")
    print(f"z={index} wid={number} {name} target={title_matches} bounds={dict(bounds)}")
