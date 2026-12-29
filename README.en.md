<div align="center">

# Game Copilot

[中文](README.md) | **English**

**Cross-Platform Pure-Web Background Mobile & WeChat Mini-Game AI Copilot**

*Zero Desktop Popups · Zero Mouse/Keyboard Hijacking · Zero Phone Focus Stealing · Scriptless Cross-Genre Generalization · Shared Cloud Skill Hub*

[![Platform](https://img.shields.io/badge/Host-macOS%20%7C%20Windows%20%7C%20Linux-0ea5e9?style=flat-square)](#platform-support--status)
[![Browser](https://img.shields.io/badge/Client-Chrome%20%2F%20Edge%20WebUSB-22c55e?style=flat-square)](#quick-start)
[![Device](https://img.shields.io/badge/Device-Android%20Private%20VirtualDisplay-8b5cf6?style=flat-square)](#system-architecture)
[![Model](https://img.shields.io/badge/AI-BYOK%20Multimodal%20VLM%20%2B%20L0%2FL1%2FL2-f59e0b?style=flat-square)](#four-tier-hybrid-agent-engine)
[![Safety](https://img.shields.io/badge/Security-Zero%20Injection%20%7C%20Zero%20Root-ef4444?style=flat-square)](#safety--privacy-guarantees)

</div>

---

## Why Game Copilot?

Traditional game automation tools either force the game window to the foreground (hijacking your desktop cursor, keyboard, and IME) or rely on brittle game-specific scripts and risky process injection.

**Game Copilot** takes a fundamentally different engineering path:
- **Zero Desktop Disruption**: Pure browser app across Windows, macOS, and Linux — **no desktop game windows, zero physical cursor movement, zero keyboard/IME hijacking**. Includes a resizable Document Picture-in-Picture (PiP) floating console for casual monitoring and instant manual takeover.
- **True Phone-Side Concurrency**: Moves WeChat Mini-Games or native Android APKs onto an invisible Android `private-focus` Virtual Display, keeping the phone's main screen at **`mTopFocusedDisplayId=0`** — chat, type, and scroll on your phone while the game runs silently in the background.
- **Scriptless Cross-Genre Generalization**: Combines **L0 local visual servo + L1 self-learning visual template cache + L2 fast VLM orchestration + HD System 2 macro reflection**. Verified with zero hardcoded game scripts across two completely distinct genres: **top-down tycoon/walking simulation** and **tower-defense auto-merge roguelike**.
- **Self-Evolving Cloud Skill Hub**: Standardizing every game on a `1080×1920 @ 420dpi` virtual display makes learned dynamics, UI templates, and gameplay playbooks portable across phones and users — **skills learned by User A are automatically reused by User B on Step 1**.

---

## Demo Showcase

### Main Dashboard (WebUSB Private Virtual Display + Real-Time L0/L1/L2 Logs + Auto Cloud Sync)

<div align="center">
  <img src="docs/media/dashboard.png" alt="Game Copilot Dashboard" width="96%" />
</div>

<br/>

### Document PiP Floating Console & Cross-Genre Live Demos

| Document PiP Console | Top-Down Tycoon / Walking | Tower Defense & Auto-Merge |
| :---: | :---: | :---: |
| <img src="docs/media/pip_concurrency.png" alt="PiP Floating Console" width="240" /> | <img src="docs/media/demo_tycoon.gif" alt="Tycoon Gameplay Demo" width="240" /> | <img src="docs/media/demo_td.gif" alt="Tower Defense Gameplay Demo" width="240" /> |
| *Resizable floating console with live path overlay & zero focus stealing (`topFocus=0`)* | *12Hz optical-flow waypoint steering + 125ms L1 reflex + HD System 2 recovery* | *Zero-script cold start, hero drag-merge, roguelike talent picks & boss clear* |

---

## System Architecture

```mermaid
flowchart LR
    subgraph Phone["Android Device (No Root / Ephemeral Cleanup)"]
        VD["E1Display.java<br/>private-focus VirtualDisplay<br/>1080×1920 @ 420dpi"]
        Game["WeChat Mini-Game / Native APK<br/>displayId > 0 (Zero Main-Screen Focus Steal)"]
        Input["InputManager.injectInputEvent<br/><3ms Tap / Long-Press / Swipe / Joystick"]
        Game --- VD
        Input --> Game
    end

    subgraph Web["Chrome / Edge Web App (Win / Mac / Linux)"]
        USB["WebUSB ADB Driver<br/>12–18fps In-Memory JPEG Stream"]
        L0["L0 Local Micro-Skills (<2ms)<br/>Frame-Driven Optical Flow · Dialogue Reflex · Smart Wait"]
        L1["L1 Visual Skill Cache (~130ms)<br/>21×21 NCC Self-Learning · Oscillation Breaker"]
        L2["L2 Fast Tactical VLM (360×640)<br/>BYOK Multimodal VLM · SSE Early-Stop"]
        S2["System 2 Macro Reflection (540×960 HD)<br/>Gameplay-Loop Discovery · Stage Subgoals"]
        Ledger["Unified Episode Ledger + Web Worker Anti-Throttle"]
        USB <--> L0
        L0 <--> L1
        L1 <--> L2
        L2 <--> S2
        L0 -.-> Ledger
        L1 -.-> Ledger
        L2 -.-> Ledger
    end

    subgraph Server["Lightweight Server (Zero-Dep Node 22)"]
        Proxy["/_llm_proxy<br/>Stateless CORS Pass-Through (No Key Storage)"]
        Hub["/api/skills<br/>Cross-User Game Skill Hub (Merge & Self-Heal)"]
    end

    VD -- "USB Frame Stream" --> USB
    USB -- "Touch Events" --> Input
    L2 <--> Proxy
    S2 <--> Proxy
    L1 <--> Hub
    S2 <--> Hub
```

---

## Four-Tier Hybrid Agent Engine

To balance precision, responsiveness, token efficiency, and cross-game adaptability, the agent operates across four tiers sharing a single unified `EpisodeLedger`:

| Tier | Role | Latency | Key Mechanisms |
|---|---|---|---|
| **L0 Local Micro-Skills** | High-frequency continuous control & reflexes | `< 2 ms` / 12Hz | **WebUSB frame-driven loop + Web Worker timers** (immune to Chrome's 1000ms background tab throttling); 6-patch median global optical-flow multi-waypoint steering; zero-crossing braking & soft-landing deceleration; 320ms wall-block detection; 0.4ms dialogue burst reflex; smart loading-screen wake-up |
| **L1 Visual Skill Cache** | Zero-VLM instant UI button clicks | `~130 ms` (0 Tokens) | Automatically captures `21×21` normalized grayscale patches when an L2 safe tap causes **both global change and local button disappearance**; matches at `NCC >= 0.93`; includes **A↔B oscillation circuit breaker** and **self-healing eviction** |
| **L2 Fast Tactical VLM** | Standard decision-making & grounding | `3–4 s` | `360×640` frame with `10×10` coordinate ruler grid; SSE streaming early-stop on first valid JSON; supports `tap`, `repeat_tap`, `swipe`, `long_press`, `move_towards(waypoints)`, and `wait`; automatic dead-tap blacklisting |
| **System 2 HD Reflection** | Gameplay-loop understanding & unblocking | `6–10 s` (On Demand) | Triggered automatically on unknown games, macro wandering loops, repeated dead taps, or stale subgoals; inspects a crisp **`540×960` HD frame** to read small counters, carried items, and discard bins; emits prioritized `subgoal` and distills reusable playbooks |

---

## Cross-User Cloud Skill Hub

- **Cross-Device Portability by Design**: Every game renders on a standardized `1080×1920 @ 420dpi` virtual display, keeping normalized UI coordinates and button pixel scales consistent across phone models so `21×21` templates transfer directly between users.
- **Automatic Game Identification**: Native APKs resolve cleanly to `apk:<package>`; WeChat Mini-Games automatically extract their real display title from Android `TaskDescription` (`wx:<title>`), with complete memory isolation when switching games.
- **Zero-Click Sync & Reuse**: Calibrated dynamics, verified safe visual buttons, and System 2 playbooks automatically sync to `/api/skills/:gameId/contribute` (with `.gcskill.json` offline export/import). Future users binding the same game **skip 1.2s calibration and inherit veteran gameplay knowledge immediately**.
- **Server-Side Safety & Self-Healing**: High-risk labels (payments, top-ups, premium currency, gacha, logout) and WeChat's top-right capsule region are hard-blocked; **no screenshots, user credentials, or API keys are ever uploaded**. Stale templates from game UI updates automatically decay via client `/evict` reports.

---

## Real-Device Verification

Test setup: **Apple M5 Pro (macOS) · Chrome WebUSB · OPPO Find X8 (Android API 37) · WeChat 8.0.80**

| Metric | Observed Result |
|---|---|
| **Main-Screen Focus Isolation** | **100% `mTopFocusedDisplayId=0`** across hundreds of steps; uninterrupted main-screen chat, Chinese IME typing, and scrolling |
| **Touch Injection Latency** | Resident `E1Display` process calling `InputManager` directly: **`0.3–1.5 ms`** per tap |
| **Background Tab Servo Rate** | Steady **11–13 Hz** optical-flow steering even with browser tab hidden and PiP closed |
| **Top-Down Tycoon / Walking** (*《我在古代有座城》*) | 10-minute continuous autonomous run across multi-stage quests, construction, battles, and upgrades; HD System 2 read exact `20`-coin upgrade prices; L1 hit recurring buttons in **139 ms** (`NCC=1.00`) |
| **Tower Defense / Auto-Merge** (*《指尖王国》*) | Zero-script cold start: auto-identified tower-defense mechanics, recruited heroes, dragged/merged units on grid, picked roguelike talents, cleared boss, and collected rewards |

---

## Quick Start

### 1. Prerequisites
- **Browser**: Chrome or Edge (WebUSB required; v116+ recommended for Document PiP).
- **Android Phone**: Enable **USB Debugging** in Developer Options (on OPPO / Xiaomi devices, also enable *USB Debugging (Security Settings)* / *Allow simulated input*).
- **Release USB Interface**: If a local `adb` daemon is running on your computer, stop it first:
  ```bash
  adb kill-server
  ```

### 2. Local Development
```bash
cd app
npm install
npm run dev
```
Open `http://localhost:5178/` in Chrome/Edge and follow steps **1 → 4**:
1. Click **Connect via WebUSB** and approve USB debugging on your phone → click **Start Virtual Display**;
2. Open your target WeChat Mini-Game or Android APK on the phone's main screen → click **Scan Visible Games** → **Move to Virtual Display** (auto-detects the game and loads any existing Cloud Skill Pack);
3. Configure your personal **BYOK Model** (`Base URL`, model ID such as `gpt-4o` / `qwen-vl-max` / `gemini-2.5-flash`, and your personal API Key stored strictly in browser `localStorage`);
4. Pick or customize a safe goal and click **Start Copilot** (optionally open **Picture-in-Picture (PiP)** or click/drag directly on the live canvas anytime).

### 3. Production Server Deployment (Zero External Server Dependencies)
```bash
cd app
npm install
npm run build
PORT=5178 npm start
```
`app/server/index.mjs` uses Node 22's built-in `http` module to serve:
- Static frontend bundle from `dist/`;
- `/_llm_proxy`: stateless streaming CORS pass-through (never logs or persists user API keys);
- `/api/skills`: shared cross-user Game Skill Hub REST API (persisted under `app/server/data/skills/`).

> **Deployment Note**: Chrome enforces **HTTPS** for WebUSB on non-`localhost` origins. Put Nginx, Caddy, or Cloudflare TLS termination in front when hosting remotely.

---

## Safety & Privacy Guarantees

- **Strictly Non-Invasive**: Zero process injection, zero Frida/dylib hooking, zero protocol reverse engineering, no root, and no disabling macOS SIP. Stopping or unplugging cleans up ephemeral `/data/local/tmp/` files on the phone automatically.
- **BYOK Privacy**: Personal API keys remain solely in browser `localStorage`; the Cloud Skill Hub never stores raw screenshots, account info, or credentials.
- **Three-Layer Safety Guardrails**:
  1. **Display Isolation Guard**: Every touch event strictly verifies `displayId > 0` and never falls back to Display `0`;
  2. **Lock-Screen Auto-Pause**: Automatically halts input on `inputRestricted=true` or USB disconnect and resumes safely after unlock verification;
  3. **High-Risk Interception**: Any payment, top-up, premium currency spend, gacha pull, or account logout triggers a mandatory confirmation banner and is excluded from L1 caching and cloud sync.

---

## Platform Support & Status

| Target / Capability | Status | Notes |
|---|---|---|
| **macOS / Windows / Linux Web + Android USB Device** | ✅ Verified | Primary workflow: zero-install browser client, zero main-screen focus stealing, cross-genre generalization |
| **Shared Cloud Skill Hub** | ✅ Live | Automatic game recognition, dynamics/template/playbook merging, self-healing stale eviction |
| **True Lock-Screen Execution** | ⏸️ Deferred | `NEVER_BLANK` keeps virtual display power ON, but Android `KeyguardController` sleeps game Activities while locked |

---

## Project Structure

```text
.
├── app/                              # Cross-platform Web App + Production Server
│   ├── android/E1Display.java        # Android private VirtualDisplay + JPEG stream + <3ms touch injection
│   ├── public/assets/                # Compiled e1.jar & scrcpy-server.jar
│   ├── server/
│   │   ├── index.mjs                 # Zero-dep Node 22 server (static dist + /_llm_proxy + /api/skills)
│   │   └── skill_store.mjs           # Shared Skill Hub storage, merging, safety blocklist & eviction
│   └── src/
│       ├── driver/webusb_driver.ts   # WebUSB ADB driver, game auto-detection, guards & frame streaming
│       ├── agent/                    # L0 optical-flow servo / L1 skill cache / L2+S2 loop / ledger / Skill Hub client
│       ├── llm/                      # Downsampler & grid overlay / streaming VLM client / dual-brain prompts
│       ├── ui/                       # Document PiP floating console / local BYOK config storage
│       └── utils/worker_timer.ts     # Web Worker timer immune to Chrome background tab throttling
├── docs/media/                       # README showcase screenshots & gameplay GIFs
├── spikes/                           # Phase 0 feasibility probes & research archive (read-only)
│   ├── mac_skylight_probe/           # macOS SkyLight background click probes (falsified)
│   ├── mac_t05_cua_audit/            # cua-driver audit & keymap tests (falsified)
│   ├── e1_android_vdisplay/          # Android VirtualDisplay L5 control experiments
│   └── e2_webusb_probe/              # Minimal Chrome WebUSB verification spike
├── Game-Copilot-Phase-0.md           # Phase 0 technical decision log
└── Game-Copilot-Handoff.md           # Project handoff notes
```
