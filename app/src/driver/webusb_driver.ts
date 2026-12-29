import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import { ReadableStream, WritableStream } from "@yume-chan/stream-extra";
import type {
  DeviceInfo,
  DriverState,
  GuardReport,
  JoystickDirection,
  MovableTask,
  ShotResult,
} from "../types";
import {
  workerClearTimeout,
  workerSetTimeout,
  workerSleep,
} from "../utils/worker_timer";

// private-focus = BASE | STEAL_TOP_FOCUS_DISABLED (1<<16) -> 91594
export const PRIVATE_FOCUS_FLAGS =
  2 | 8 | 64 | 128 | 256 | 1024 | 8192 | 16384 | (1 << 16);

// Logical optical-flow reference space (9:16)
export const VD_WIDTH = 720;
export const VD_HEIGHT = 1280;
// Physical VirtualDisplay resolution (1080x1920@420dpi so WeChat capsule matches real phone proportions)
export const VD_TOUCH_W = 1080;
export const VD_TOUCH_H = 1920;

const MAGIC_FRAME = 0x45314652; // "E1FR"
const MAGIC_LOG = 0x45314c47; // "E1LG"

export interface DriverCallbacks {
  onLog: (level: "info" | "ok" | "warn" | "err", text: string) => void;
  onStateChange: (state: DriverState) => void;
  onShot?: (shot: ShotResult) => void;
  onFpsUpdate?: (fps: number) => void;
}

export class WebUsbDriver {
  private adb: Adb | null = null;
  private state: DriverState = "DISCONNECTED";
  private deviceInfo: DeviceInfo | null = null;
  private runName = "";
  private displayId = 0;
  private boundTask: MovableTask | null = null;
  private inputReady = false;

  private vdStdinWriter: {
    write(chunk: Uint8Array): Promise<void>;
    releaseLock(): void;
  } | null = null;
  private vdKill: (() => PromiseLike<void> | void) | null = null;

  private shotSeq = 0;
  private lastShot: ShotResult | null = null;
  private nextFrameWaiters: Array<(shot: ShotResult) => void> = [];
  private fpsCount = 0;
  private fpsWindowStart = performance.now();

  constructor(private cb: DriverCallbacks) {}

  getState(): DriverState {
    return this.state;
  }
  getDeviceInfo(): DeviceInfo | null {
    return this.deviceInfo;
  }
  getDisplayId(): number {
    return this.displayId;
  }
  getBoundTask(): MovableTask | null {
    return this.boundTask;
  }
  getLastShot(): ShotResult | null {
    return this.lastShot;
  }
  isFastInputReady(): boolean {
    return this.inputReady && this.vdStdinWriter !== null;
  }

  private setState(next: DriverState) {
    this.state = next;
    this.cb.onStateChange(next);
  }

  private randomRunName(): string {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return (
      "e1" +
      Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
    );
  }

  private toPx(nx: number, ny: number): [number, number] {
    const px = Math.round(Math.max(0, Math.min(1, nx)) * (VD_TOUCH_W - 1));
    const py = Math.round(Math.max(0, Math.min(1, ny)) * (VD_TOUCH_H - 1));
    return [px, py];
  }

  private async sendVdCmd(line: string): Promise<void> {
    if (!this.vdStdinWriter) throw new Error("虚拟副屏未运行");
    await this.vdStdinWriter.write(new TextEncoder().encode(line + "\n"));
  }

  async shellText(cmd: string): Promise<string> {
    if (!this.adb) throw new Error("ADB 未连接");
    if (this.adb.subprocess.shellProtocol) {
      const res = await this.adb.subprocess.shellProtocol.spawnWaitText(cmd);
      return (res.stdout + (res.stderr ? "\n" + res.stderr : "")).trim();
    }
    return (await this.adb.subprocess.noneProtocol.spawnWaitText(cmd)).trim();
  }

  private async pushAsset(url: string, remotePath: string) {
    if (!this.adb) throw new Error("ADB 未连接");
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`拉取静态资源失败 ${url}: ${resp.status}`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    const sync = await this.adb.sync();
    try {
      await sync.write({
        filename: remotePath,
        file: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(buf);
            controller.close();
          },
        }),
        permission: 0o644,
      });
    } finally {
      await sync.dispose();
    }
  }

  async connect(): Promise<DeviceInfo> {
    const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
    if (!manager) {
      throw new Error("当前浏览器不支持 WebUSB，请使用最新版 Chrome 或 Edge。");
    }
    this.cb.onLog("info", "等待选择 USB 设备...");
    const device = await manager.requestDevice();
    if (!device) {
      throw new Error("已取消选择 USB 设备");
    }
    this.cb.onLog(
      "info",
      `已选中 ${device.name} (${device.serial})，正在建立连接（若手机弹窗请点「允许 USB 调试」）...`,
    );

    // Fix classic WebUSB stale bulk-endpoint transferIn / Connection closed error on 1st connect:
    // reset USB device, wait for OS re-enumeration, re-acquire handle via getDevices() (no 2nd popup!), and retry.
    const openTransport = async (dev: typeof device) => {
      const connection = await dev.connect();
      const credentialStore = new AdbWebCredentialStore("GameCopilot-Web");
      return await AdbDaemonTransport.authenticate({
        serial: dev.serial,
        connection,
        credentialStore,
      });
    };

    let activeDevice = device;
    let transport: AdbDaemonTransport;
    try {
      transport = await openTransport(activeDevice);
    } catch (firstErr) {
      const msg = String(firstErr);
      if (
        msg.includes("transferIn") ||
        msg.includes("transferOut") ||
        msg.includes("NetworkError") ||
        msg.includes("Connection closed") ||
        msg.includes("NotFoundError")
      ) {
        this.cb.onLog("info", "检测到残留 USB 管道状态，自动重置并重新获取句柄（无需二次弹窗）...");
        try {
          if (!activeDevice.raw.opened) {
            await activeDevice.raw.open().catch(() => {});
          }
          await activeDevice.raw.reset().catch(() => {});
          await activeDevice.raw.close().catch(() => {});
        } catch {
          // ignore reset errors
        }
        // Wait for macOS/Windows to re-enumerate the reset USB device, then re-fetch via getDevices()
        let reacquired: typeof device | undefined;
        for (let attempt = 0; attempt < 6; attempt++) {
          await new Promise((r) => setTimeout(r, 250));
          const list = await manager.getDevices();
          reacquired = list.find((d) => d.serial === device.serial) ?? list[0];
          if (reacquired) break;
        }
        if (reacquired) {
          activeDevice = reacquired;
        }
        transport = await openTransport(activeDevice);
      } else {
        throw firstErr;
      }
    }
    this.adb = new Adb(transport);

    transport.disconnected.then(() => {
      this.cb.onLog("warn", "USB 设备已断开连接，已熔断全部输入。");
      this.adb = null;
      this.displayId = 0;
      this.boundTask = null;
      this.inputReady = false;
      this.vdStdinWriter = null;
      this.vdKill = null;
      this.setState("DISCONNECTED");
    });

    const model = await this.shellText("getprop ro.product.model");
    const sdk = await this.shellText("getprop ro.build.version.sdk");
    this.deviceInfo = {
      serial: device.serial,
      model: model || device.name,
      sdk: sdk || "?",
      name: device.name,
    };
    this.setState("CONNECTED");
    this.cb.onLog(
      "ok",
      `WebUSB 连接成功：${this.deviceInfo.model} (Android API ${this.deviceInfo.sdk})`,
    );
    return this.deviceInfo;
  }

  async startVirtualDisplay(seconds = 3600): Promise<number> {
    if (!this.adb) throw new Error("请先连接手机");
    if (this.displayId > 0) return this.displayId;

    this.runName = this.randomRunName();
    this.shotSeq = 0;
    this.lastShot = null;
    this.inputReady = false;
    this.fpsCount = 0;
    this.fpsWindowStart = performance.now();

    const base = `/data/local/tmp/${this.runName}`;
    await this.pushAsset("/assets/e1.jar", `${base}.jar`);
    await this.pushAsset("/assets/scrcpy-server.jar", `${base}-sc.jar`);
    this.cb.onLog("info", `已推送虚拟屏组件 v2（12fps 内存流 + 低延迟手势注入）...`);

    const cmd = `CLASSPATH=${base}.jar:${base}-sc.jar app_process / E1Display ${this.runName} ${PRIVATE_FOCUS_FLAGS} ${seconds}`;
    const spawner =
      this.adb.subprocess.shellProtocol ?? this.adb.subprocess.noneProtocol;
    const proc = await spawner.spawn(cmd);
    this.vdStdinWriter = proc.stdin.getWriter();
    this.vdKill = () => proc.kill();

    const outStream = "stdout" in proc ? proc.stdout : proc.output;
    const decoder = new TextDecoder();

    // Framed binary stream parser
    let rx = new Uint8Array(0);
    const appendRx = (chunk: Uint8Array) => {
      const next = new Uint8Array(rx.length + chunk.length);
      next.set(rx, 0);
      next.set(chunk, rx.length);
      rx = next;
    };

    const ready = new Promise<number>((resolve, reject) => {
      const timer = window.setTimeout(
        () => reject(new Error("等待虚拟副屏创建超时")),
        8000,
      );

      outStream
        .pipeTo(
          new WritableStream<Uint8Array>({
            write: (chunk) => {
              appendRx(chunk);
              while (rx.length >= 8) {
                const dv = new DataView(rx.buffer, rx.byteOffset, rx.byteLength);
                const magic = dv.getUint32(0, false);
                if (magic !== MAGIC_FRAME && magic !== MAGIC_LOG) {
                  // Resync byte-by-byte if any non-framed prefix appeared
                  rx = rx.subarray(1);
                  continue;
                }
                const len = dv.getUint32(4, false);
                if (len > 8 * 1024 * 1024) {
                  rx = rx.subarray(4);
                  continue;
                }
                if (rx.length < 8 + len) break;

                const payload = rx.slice(8, 8 + len);
                rx = rx.subarray(8 + len);

                if (magic === MAGIC_LOG) {
                  const text = decoder.decode(payload).trim();
                  if (text === "INPUT_READY") {
                    this.inputReady = true;
                  } else if (text.startsWith("READY id=")) {
                    window.clearTimeout(timer);
                    resolve(Number(text.slice("READY id=".length)));
                  } else if (text.startsWith("ERR") || text.startsWith("WARN")) {
                    this.cb.onLog("warn", `[E1Display] ${text}`);
                  }
                } else if (magic === MAGIC_FRAME && payload.length > 16) {
                  const pdv = new DataView(
                    payload.buffer,
                    payload.byteOffset,
                    payload.byteLength,
                  );
                  const frame = Number(pdv.getBigInt64(0, false));
                  const ts = Number(pdv.getBigInt64(8, false));
                  const jpeg = payload.subarray(16);
                  this.shotSeq += 1;
                  const shot: ShotResult = {
                    seq: this.shotSeq,
                    frame,
                    ts,
                    bytes: jpeg,
                    capturedAt: Date.now(),
                  };
                  this.lastShot = shot;
                  this.cb.onShot?.(shot);

                  if (this.nextFrameWaiters.length > 0) {
                    const waiters = this.nextFrameWaiters;
                    this.nextFrameWaiters = [];
                    for (const w of waiters) w(shot);
                  }

                  this.fpsCount += 1;
                  const now = performance.now();
                  if (now - this.fpsWindowStart >= 1000) {
                    const fps = Math.round(
                      (this.fpsCount * 1000) / (now - this.fpsWindowStart),
                    );
                    this.fpsCount = 0;
                    this.fpsWindowStart = now;
                    this.cb.onFpsUpdate?.(fps);
                  }
                }
              }
            },
          }),
        )
        .catch(() => {});
    });

    this.displayId = await ready;
    this.setState("VD_READY");
    this.cb.onLog(
      "ok",
      `private-focus 副屏已就绪：displayId=${this.displayId}，低延迟注入=${this.inputReady ? "已启用 (<3ms)" : "回退命令行"}`,
    );
    return this.displayId;
  }

  async setFps(fps: number): Promise<void> {
    if (!this.vdStdinWriter) return;
    await this.sendVdCmd(`F ${Math.max(1, Math.min(30, Math.round(fps)))}`);
  }

  async listMovableTasks(): Promise<MovableTask[]> {
    const combined = await this.shellText(
      'am stack list; echo "===TASKDESC==="; dumpsys activity activities | grep -E "Task\\{|taskDescription|label=" | head -n 120',
    );
    const [stack = "", descSection = ""] = combined.split("===TASKDESC===");

    // Try extracting Android TaskDescription label per taskId (exposes WeChat Mini-Game real title!)
    const titleByTaskId = new Map<number, string>();
    let curDescTaskId = -1;
    for (const line of descSection.split(/\r?\n/)) {
      const tm = line.match(/Task\{[^#]*#(\d+)/);
      if (tm) curDescTaskId = Number(tm[1]);
      const lm = line.match(/label="([^"]+)"/);
      if (lm && curDescTaskId > 0) {
        const lbl = lm[1].trim();
        if (lbl && lbl !== "null" && lbl !== "微信" && lbl !== "WeChat") {
          titleByTaskId.set(curDescTaskId, lbl);
        }
      }
    }

    const tasks: MovableTask[] = [];
    const seen = new Set<number>();
    const re =
      /^RootTask id=(\d+) .*displayId=0 .*\n(?: +configuration=.*\n)? +taskId=\1: ([a-zA-Z0-9._]+)\/([a-zA-Z0-9._$]+) .*visible=true /gm;
    for (const m of stack.matchAll(re)) {
      const taskId = Number(m[1]);
      const pkg = m[2];
      const activity = m[3];
      if (seen.has(taskId)) continue;
      if (
        pkg === "com.android.systemui" ||
        pkg.includes("launcher") ||
        pkg === "com.android.launcher"
      ) {
        continue;
      }
      seen.add(taskId);
      const isWeChatMiniGame =
        pkg === "com.tencent.mm" && activity.includes("AppBrandUI");
      const shortAct = activity.split(".").pop() || activity;
      const detectedTitle = titleByTaskId.get(taskId) || "";
      const gameTitle = detectedTitle || (isWeChatMiniGame ? "微信小游戏" : pkg);
      const gameId = isWeChatMiniGame
        ? detectedTitle
          ? `wx:${detectedTitle}`
          : "wx:wechat_minigame"
        : `apk:${pkg}`;

      tasks.push({
        taskId,
        pkg,
        activity,
        isWeChatMiniGame,
        gameId,
        gameTitle,
        label: isWeChatMiniGame
          ? `${detectedTitle ? `小游戏「${detectedTitle}」` : "微信小游戏"} (task #${taskId} · ${shortAct})`
          : `${detectedTitle ? `${detectedTitle} (${pkg})` : pkg} (task #${taskId} · ${shortAct})`,
      });
    }
    tasks.sort((a, b) => Number(b.isWeChatMiniGame) - Number(a.isWeChatMiniGame));
    return tasks;
  }

  async bindTask(task: MovableTask): Promise<void> {
    if (!this.adb || this.displayId <= 0) {
      throw new Error("请先拉起虚拟副屏");
    }
    this.cb.onLog("info", `正在迁移 ${task.label} → 副屏 ${this.displayId}...`);
    await this.shellText(`am display move-stack ${task.taskId} ${this.displayId}`);
    this.boundTask = task;
    await new Promise((r) => setTimeout(r, 1200));
    this.setState("GAME_BOUND");
    const report = await this.guard();
    this.cb.onLog(
      report.ok ? "ok" : "warn",
      `迁移完成：topFocus=${report.topFocusedDisplayId}, taskOnVd=${report.taskOnVd}, focused=${report.targetFocusedOnVd}`,
    );
  }

  async guard(): Promise<GuardReport> {
    if (!this.adb || this.displayId <= 0) {
      return {
        ok: false,
        reason: "未连接或副屏未就绪",
        topFocusedDisplayId: "?",
        inputRestricted: true,
        vdPowerOn: false,
        taskOnVd: false,
        targetFocusedOnVd: false,
      };
    }

    const combined = await this.shellText(
      `dumpsys window policy | grep -E "inputRestricted="; echo "===WIN==="; dumpsys window | grep -E "mTopFocusedDisplayId=|Display: mDisplayId=|mCurrentFocus="; echo "===DISP==="; dumpsys display | grep -E 'mBaseDisplayInfo=DisplayInfo\\{"${this.runName}"'; echo "===STACK==="; am stack list | grep -E "RootTask id=|taskId="`,
    );

    const inputRestricted = /inputRestricted=true/.test(combined);
    const topFocusedDisplayId =
      combined.match(/mTopFocusedDisplayId=(\d+)/)?.[1] ?? "?";
    const vdPowerOn = new RegExp(
      `DisplayInfo\\{"${this.runName}", displayId ${this.displayId},.*\\bstate ON\\b`,
    ).test(combined);

    let taskOnVd = false;
    let targetFocusedOnVd = false;
    if (this.boundTask) {
      taskOnVd = new RegExp(
        `RootTask id=${this.boundTask.taskId} .*displayId=${this.displayId}\\b`,
      ).test(combined);

      const winSection =
        combined.split("===WIN===")[1]?.split("===DISP===")[0] ?? "";
      const dispRe = new RegExp(
        `Display: mDisplayId=${this.displayId}\\b([\\s\\S]*?)(?=Display: mDisplayId=|$)`,
      );
      const block = winSection.match(dispRe)?.[1] ?? "";
      targetFocusedOnVd = block.includes(`${this.boundTask.pkg}/`);
    }

    if (inputRestricted) {
      if (this.state === "GAME_BOUND") this.setState("PAUSED_LOCKED");
      return {
        ok: false,
        reason: "手机已锁屏（inputRestricted=true），输入已自动熔断",
        topFocusedDisplayId,
        inputRestricted,
        vdPowerOn,
        taskOnVd,
        targetFocusedOnVd,
      };
    }

    if (this.state === "PAUSED_LOCKED" && vdPowerOn && taskOnVd) {
      this.setState("GAME_BOUND");
    }

    if (!vdPowerOn) {
      return {
        ok: false,
        reason: `副屏 ${this.displayId} 电源未开启或已消失`,
        topFocusedDisplayId,
        inputRestricted,
        vdPowerOn,
        taskOnVd,
        targetFocusedOnVd,
      };
    }
    if (!this.boundTask || !taskOnVd) {
      return {
        ok: false,
        reason: `绑定任务已脱离副屏 ${this.displayId}`,
        topFocusedDisplayId,
        inputRestricted,
        vdPowerOn,
        taskOnVd,
        targetFocusedOnVd,
      };
    }
    if (!targetFocusedOnVd) {
      return {
        ok: false,
        reason: `副屏 ${this.displayId} 焦点不在目标应用上`,
        topFocusedDisplayId,
        inputRestricted,
        vdPowerOn,
        taskOnVd,
        targetFocusedOnVd,
      };
    }

    return {
      ok: true,
      topFocusedDisplayId,
      inputRestricted,
      vdPowerOn,
      taskOnVd,
      targetFocusedOnVd,
    };
  }

  /** Wait for the next WebUSB streamed frame (event-driven, immune to background setTimeout throttling). */
  async waitNextFrame(
    timeoutMs = 110,
    afterSeq?: number,
  ): Promise<ShotResult | null> {
    if (
      afterSeq !== undefined &&
      this.lastShot &&
      this.lastShot.seq > afterSeq
    ) {
      return this.lastShot;
    }
    return await new Promise<ShotResult | null>((resolve) => {
      let settled = false;
      const waiter = (shot: ShotResult) => {
        if (settled) return;
        if (afterSeq !== undefined && shot.seq <= afterSeq) return;
        settled = true;
        workerClearTimeout(timer);
        resolve(shot);
      };
      const timer = workerSetTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.nextFrameWaiters.indexOf(waiter);
        if (idx >= 0) this.nextFrameWaiters.splice(idx, 1);
        resolve(
          this.lastShot && (afterSeq === undefined || this.lastShot.seq > afterSeq)
            ? this.lastShot
            : null,
        );
      }, Math.max(15, timeoutMs));
      this.nextFrameWaiters.push(waiter);
    });
  }

  /** Returns freshest in-memory streamed frame (waits up to 2.5s if no recent frame). */
  async captureShot(maxAgeMs = 500): Promise<ShotResult> {
    if (this.lastShot && Date.now() - this.lastShot.capturedAt <= maxAgeMs) {
      return this.lastShot;
    }
    const shot = await this.waitNextFrame(2500);
    if (shot) return shot;
    if (this.lastShot) return this.lastShot;
    throw new Error("等待副屏首帧超时");
  }

  // Real-time pointer streaming for manual mouse drag / hold on canvas & PiP
  async pointerDown(nx: number, ny: number): Promise<void> {
    if (this.displayId <= 0 || !this.isFastInputReady()) return;
    const [px, py] = this.toPx(nx, ny);
    await this.sendVdCmd(`D ${px} ${py}`);
  }

  async pointerMove(nx: number, ny: number): Promise<void> {
    if (this.displayId <= 0 || !this.isFastInputReady()) return;
    const [px, py] = this.toPx(nx, ny);
    await this.sendVdCmd(`M ${px} ${py}`);
  }

  async pointerUp(nx: number, ny: number): Promise<void> {
    if (this.displayId <= 0 || !this.isFastInputReady()) return;
    const [px, py] = this.toPx(nx, ny);
    await this.sendVdCmd(`U ${px} ${py}`);
  }

  async tap(nx: number, ny: number): Promise<{ ms: number; guard: GuardReport }> {
    if (this.displayId <= 0) throw new Error("安全熔断：禁止向 0 号主屏发输入");
    const g = await this.guard();
    if (!g.ok) throw new Error(`守卫拦截：${g.reason}`);

    const [px, py] = this.toPx(nx, ny);
    const t0 = performance.now();
    if (this.isFastInputReady()) {
      await this.sendVdCmd(`T ${px} ${py}`);
    } else {
      await this.shellText(`input touchscreen -d ${this.displayId} tap ${px} ${py}`);
    }
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    return { ms, guard: g };
  }

  async longPress(
    nx: number,
    ny: number,
    durationMs = 800,
  ): Promise<{ ms: number; guard: GuardReport }> {
    if (this.displayId <= 0) throw new Error("安全熔断：禁止向 0 号主屏发输入");
    const g = await this.guard();
    if (!g.ok) throw new Error(`守卫拦截：${g.reason}`);

    const [px, py] = this.toPx(nx, ny);
    const dur = Math.max(200, Math.min(5000, Math.round(durationMs)));
    const t0 = performance.now();
    if (this.isFastInputReady()) {
      await this.sendVdCmd(`L ${px} ${py} ${dur}`);
    } else {
      await this.shellText(
        `input touchscreen -d ${this.displayId} swipe ${px} ${py} ${px} ${py} ${dur}`,
      );
    }
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    return { ms, guard: g };
  }

  async swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs = 350,
  ): Promise<{ ms: number; guard: GuardReport }> {
    if (this.displayId <= 0) throw new Error("安全熔断：禁止向 0 号主屏发输入");
    const g = await this.guard();
    if (!g.ok) throw new Error(`守卫拦截：${g.reason}`);

    const [p1x, p1y] = this.toPx(x1, y1);
    const [p2x, p2y] = this.toPx(x2, y2);
    const dur = Math.max(80, Math.min(3000, Math.round(durationMs)));
    const t0 = performance.now();
    if (this.isFastInputReady()) {
      await this.sendVdCmd(`W ${p1x} ${p1y} ${p2x} ${p2y} ${dur}`);
    } else {
      await this.shellText(
        `input touchscreen -d ${this.displayId} swipe ${p1x} ${p1y} ${p2x} ${p2y} ${dur}`,
      );
    }
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    return { ms, guard: g };
  }

  /** Continuous 360-degree joystick drag along vector (dx, dy) for durationMs. */
  async joystickVectorMove(
    dx: number,
    dy: number,
    durationMs = 500,
  ): Promise<{ ms: number; guard: GuardReport }> {
    if (this.displayId <= 0) throw new Error("安全熔断：禁止向 0 号主屏发输入");
    const g = await this.guard();
    if (!g.ok) throw new Error(`守卫拦截：${g.reason}`);

    // Convert normalized screen delta (720x1280) to isotropic pixel direction
    const pxDx = dx * VD_WIDTH;
    const pxDy = dy * VD_HEIGHT;
    const mag = Math.hypot(pxDx, pxDy) || 1;
    const ux = pxDx / mag;
    const uy = pxDy / mag;

    const ax = 0.5;
    const ay = 0.68;
    // Pull radius ~155px in isotropic pixel space
    const tx = Math.max(0.08, Math.min(0.92, ax + (ux * 155) / VD_WIDTH));
    const ty = Math.max(0.15, Math.min(0.88, ay + (uy * 155) / VD_HEIGHT));
    const dur = Math.max(160, Math.min(1800, Math.round(durationMs)));

    const t0 = performance.now();
    if (this.isFastInputReady()) {
      await this.pointerDown(ax, ay);
      for (let i = 1; i <= 2; i++) {
        await workerSleep(18);
        await this.pointerMove(ax + ((tx - ax) * i) / 2, ay + ((ty - ay) * i) / 2);
      }
      const holdUntil = performance.now() + dur;
      while (performance.now() < holdUntil) {
        await workerSleep(
          Math.min(100, Math.max(20, holdUntil - performance.now())),
        );
        await this.pointerMove(tx, ty);
      }
      await this.pointerUp(tx, ty);
    } else {
      await this.swipe(ax, ay, tx, ty, dur);
    }
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    return { ms, guard: g };
  }

  async joystickMove(
    direction: JoystickDirection,
    durationMs = 900,
  ): Promise<{ ms: number; guard: GuardReport }> {
    const vectors: Record<JoystickDirection, [number, number]> = {
      up: [0, -1],
      down: [0, 1],
      left: [-1, 0],
      right: [1, 0],
      "up-left": [-0.707, -0.707],
      "up-right": [0.707, -0.707],
      "down-left": [-0.707, 0.707],
      "down-right": [0.707, 0.707],
    };
    const [vx, vy] = vectors[direction] ?? [0, -1];
    return this.joystickVectorMove(vx / VD_WIDTH, vy / VD_HEIGHT, durationMs);
  }

  async stopVirtualDisplay(): Promise<void> {
    try {
      if (this.vdStdinWriter) {
        await this.sendVdCmd("Q");
        this.vdStdinWriter.releaseLock();
        this.vdStdinWriter = null;
      }
      if (this.vdKill) {
        await this.vdKill();
        this.vdKill = null;
      }
      if (this.adb && this.runName) {
        await this.shellText(`rm -f /data/local/tmp/${this.runName}*`);
        this.cb.onLog("info", `已清理手机端临时文件 /data/local/tmp/${this.runName}*`);
      }
    } catch (err) {
      this.cb.onLog("warn", `清理副屏时提示：${String(err)}`);
    } finally {
      this.displayId = 0;
      this.boundTask = null;
      this.lastShot = null;
      this.inputReady = false;
      this.setState(this.adb ? "CONNECTED" : "DISCONNECTED");
    }
  }
}
