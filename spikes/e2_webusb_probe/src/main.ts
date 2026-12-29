import { Adb, AdbDaemonTransport } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import { ReadableStream, WritableStream } from "@yume-chan/stream-extra";

const PRIVATE_FOCUS_FLAGS = 2 | 8 | 64 | 128 | 256 | 1024 | 8192 | 16384 | (1 << 16); // 91594
const VD_W = 720;
const VD_H = 1280;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const logEl = $<HTMLPreElement>("log");
const canvas = $<HTMLCanvasElement>("preview");
const ctx = canvas.getContext("2d")!;

const btnConnect = $<HTMLButtonElement>("btnConnect");
const btnStartVD = $<HTMLButtonElement>("btnStartVD");
const btnMoveGame = $<HTMLButtonElement>("btnMoveGame");
const btnShot = $<HTMLButtonElement>("btnShot");
const btnTapContinue = $<HTMLButtonElement>("btnTapContinue");
const btnPip = $<HTMLButtonElement>("btnPip");
const btnStop = $<HTMLButtonElement>("btnStop");

const bConn = $<HTMLSpanElement>("bConn");
const bVD = $<HTMLSpanElement>("bVD");
const bFocus = $<HTMLSpanElement>("bFocus");
const bTask = $<HTMLSpanElement>("bTask");

let adb: Adb | null = null;
let runName = "";
let displayId = 0;
let gameTaskId = 0;
let vdStdinWriter: { write(chunk: Uint8Array): Promise<void>; releaseLock(): void } | null = null;
let vdKill: (() => PromiseLike<void> | void) | null = null;
let shotSeq = 0;
let pendingShotResolve: ((meta: { seq: number; frame: number; ts: number }) => void) | null = null;
let lastShotAt = 0;
let pipWindow: Window | null = null;
let pipCanvas: HTMLCanvasElement | null = null;
let pipStatusEl: HTMLElement | null = null;
let autoPollTimer: number | null = null;

function log(msg: string) {
  const ts = new Date().toTimeString().slice(0, 8);
  logEl.textContent += `[${ts}] ${msg}\n`;
  logEl.scrollTop = logEl.scrollHeight;
  if (pipStatusEl) pipStatusEl.textContent = msg;
}

function setBadge(el: HTMLSpanElement, text: string, cls?: "ok" | "warn") {
  el.textContent = text;
  el.className = "badge" + (cls ? ` ${cls}` : "");
}

function randomRunName(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return "e1" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function shellText(cmd: string): Promise<string> {
  if (!adb) throw new Error("ADB not connected");
  if (adb.subprocess.shellProtocol) {
    const res = await adb.subprocess.shellProtocol.spawnWaitText(cmd);
    return (res.stdout + (res.stderr ? "\n" + res.stderr : "")).trim();
  }
  return (await adb.subprocess.noneProtocol.spawnWaitText(cmd)).trim();
}

async function pushAsset(url: string, remotePath: string) {
  if (!adb) throw new Error("ADB not connected");
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Fetch ${url} failed: ${resp.status}`);
  const buf = new Uint8Array(await resp.arrayBuffer());
  const sync = await adb.sync();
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
  log(`Pushed ${url} (${buf.byteLength} B) -> ${remotePath}`);
}

async function pullBytes(remotePath: string): Promise<Uint8Array> {
  if (!adb) throw new Error("ADB not connected");
  const sync = await adb.sync();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const reader = sync.read(remotePath).getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await sync.dispose();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function renderJpeg(bytes: Uint8Array) {
  const blob = new Blob([bytes.slice().buffer], { type: "image/jpeg" });
  const bmp = await createImageBitmap(blob);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  if (pipCanvas) {
    const pctx = pipCanvas.getContext("2d");
    pctx?.drawImage(bmp, 0, 0, pipCanvas.width, pipCanvas.height);
  }
  bmp.close();
}

async function connectWebUsb() {
  const manager = AdbDaemonWebUsbDeviceManager.BROWSER;
  if (!manager) {
    log("ERROR: 当前浏览器不支持 WebUSB，请使用 Chrome 或 Edge。");
    return;
  }
  try {
    log("请求选择 USB 设备...");
    const device = await manager.requestDevice();
    if (!device) {
      log("已取消选择设备。");
      return;
    }
    log(`已选择设备: ${device.name} (serial=${device.serial})，正在建立连接与 RSA 鉴权（请在手机上点允许）...`);
    const connection = await device.connect();
    const credentialStore = new AdbWebCredentialStore("GameCopilot-E2");
    const transport = await AdbDaemonTransport.authenticate({
      serial: device.serial,
      connection,
      credentialStore,
    });
    adb = new Adb(transport);
    const model = await shellText("getprop ro.product.model");
    const sdk = await shellText("getprop ro.build.version.sdk");
    setBadge(bConn, `已连接: ${model} (API ${sdk})`, "ok");
    log(`WebUSB ADB 连接成功！model=${model}, API=${sdk}`);
    btnStartVD.disabled = false;
    btnStop.disabled = false;
  } catch (err) {
    log(`连接失败: ${String(err)}`);
    log("若提示 Unable to claim interface / Access denied，请在终端运行 adb kill-server 后重试。");
  }
}

async function startVirtualDisplay() {
  if (!adb) return;
  btnStartVD.disabled = true;
  runName = randomRunName();
  displayId = 0;
  gameTaskId = 0;
  shotSeq = 0;
  const base = `/data/local/tmp/${runName}`;
  try {
    await pushAsset("/assets/e1.jar", `${base}.jar`);
    await pushAsset("/assets/scrcpy-server.jar", `${base}-sc.jar`);

    const cmd = `CLASSPATH=${base}.jar:${base}-sc.jar app_process / E1Display ${runName} ${PRIVATE_FOCUS_FLAGS} 600 empty`;
    log(`启动 E1Display (private-focus, flags=${PRIVATE_FOCUS_FLAGS})...`);

    const spawner = adb.subprocess.shellProtocol ?? adb.subprocess.noneProtocol;
    const proc = await spawner.spawn(cmd);
    vdStdinWriter = proc.stdin.getWriter();
    vdKill = () => proc.kill();

    const outStream = "stdout" in proc ? proc.stdout : proc.output;
    const decoder = new TextDecoder();
    let buf = "";

    const displayReady = new Promise<number>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("等待虚拟副屏创建超时")), 8000);
      outStream.pipeTo(
        new WritableStream<Uint8Array>({
          write(chunk) {
            buf += decoder.decode(chunk, { stream: true });
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.trim()) continue;
              const mDisp = line.match(/New display: 720x1280\/320 \(id=(\d+)\)/);
              if (mDisp) {
                window.clearTimeout(timer);
                resolve(Number(mDisp[1]));
              }
              const mShot = line.match(/^shot (\d+) frame=(\d+) ts=(\d+) elapsed=(\d+)$/);
              if (mShot && pendingShotResolve) {
                const fn = pendingShotResolve;
                pendingShotResolve = null;
                fn({ seq: Number(mShot[1]), frame: Number(mShot[2]), ts: Number(mShot[3]) });
              }
              if (!line.startsWith("tick ")) {
                log(`[E1Display] ${line}`);
              }
            }
          },
        }),
      ).catch((e) => log(`[E1Display stream ended] ${String(e)}`));
    });

    displayId = await displayReady;
    setBadge(bVD, `副屏: id=${displayId} (ON)`, "ok");
    log(`虚拟副屏已就绪: displayId=${displayId}, run=${runName}`);
    btnMoveGame.disabled = false;
    btnShot.disabled = false;
    btnPip.disabled = false;
    await checkFocus("创建副屏后");
  } catch (err) {
    log(`拉起副屏失败: ${String(err)}`);
    btnStartVD.disabled = false;
  }
}

async function checkFocus(tag: string) {
  const out = await shellText(
    'dumpsys window | grep -E "mTopFocusedDisplayId=|Display: mDisplayId=|mCurrentFocus="; dumpsys window policy | grep -E "inputRestricted="'
  );
  const top = out.match(/mTopFocusedDisplayId=(\d+)/)?.[1] ?? "?";
  const locked = out.match(/inputRestricted=(\w+)/)?.[1] ?? "?";
  setBadge(bFocus, `顶层焦点: ${top} | 锁屏: ${locked}`, top === "0" && locked === "false" ? "ok" : "warn");
  log(`[Focus ${tag}] top=${top}, inputRestricted=${locked}`);
  return { top, locked, raw: out };
}

async function moveGameToVD() {
  if (!adb || !displayId) return;
  try {
    const stack = await shellText("am stack list");
    const re = /^RootTask id=(\d+) .*displayId=0 .*\n(?: +configuration=.*\n)? +taskId=\1: com\.tencent\.mm\/com\.tencent\.mm\.plugin\.appbrand\.ui\.AppBrandUI[0-9]* .*visible=true /gm;
    const matches = [...stack.matchAll(re)];
    if (matches.length !== 1) {
      log(`未找到唯一可见的微信小游戏任务（找到 ${matches.length} 个）。请先在手机主屏打开《我在古代有座城》再试。`);
      return;
    }
    gameTaskId = Number(matches[0][1]);
    setBadge(bTask, `任务: ${gameTaskId}`, "ok");
    log(`识别到小游戏任务 taskId=${gameTaskId}，正在迁移至副屏 ${displayId}...`);
    await shellText(`am display move-stack ${gameTaskId} ${displayId}`);
    await new Promise((r) => setTimeout(r, 1500));
    await checkFocus("迁移后");
    await requestShot();
    btnTapContinue.disabled = false;
  } catch (err) {
    log(`迁移失败: ${String(err)}`);
  }
}

async function requestShot(): Promise<boolean> {
  if (!vdStdinWriter || !runName) return false;
  shotSeq += 1;
  const expected = shotSeq;
  const waitShot = new Promise<{ seq: number; frame: number; ts: number }>((resolve, reject) => {
    const t = window.setTimeout(() => {
      pendingShotResolve = null;
      reject(new Error(`抓帧 #${expected} 超时`));
    }, 3500);
    pendingShotResolve = (meta) => {
      window.clearTimeout(t);
      resolve(meta);
    };
  });
  await vdStdinWriter.write(new TextEncoder().encode("s"));
  const meta = await waitShot;
  const remote = `/data/local/tmp/${runName}_${meta.seq}.jpg`;
  const bytes = await pullBytes(remote);
  await shellText(`rm -f ${remote} ${remote}.tmp`);
  await renderJpeg(bytes);
  lastShotAt = Date.now();
  log(`抓帧 #${meta.seq} 成功 (frame=${meta.frame}, ${bytes.byteLength} B)`);
  return true;
}

async function guardedTap(nx: number, ny: number) {
  if (!adb || !displayId || !gameTaskId) {
    log("拒绝点击：尚未绑定副屏或游戏任务。");
    return;
  }
  const { top, locked, raw } = await checkFocus("点击前守卫");
  if (locked === "true") {
    log("守卫拦截：手机处于锁屏状态，禁止发送点击。");
    return;
  }
  if (!raw.includes("AppBrandUI")) {
    log("守卫拦截：未在窗口焦点中检测到 AppBrandUI，禁止发送点击。");
    return;
  }
  if (Date.now() - lastShotAt > 2500) {
    await requestShot();
  }
  const px = Math.round(nx * (VD_W - 1));
  const py = Math.round(ny * (VD_H - 1));
  const t0 = performance.now();
  const res = await shellText(`input touchscreen -d ${displayId} tap ${px} ${py}`);
  const ms = (performance.now() - t0).toFixed(1);
  log(`发送副屏点击 d=${displayId} (${nx.toFixed(2)}, ${ny.toFixed(2)}) -> (${px}, ${py})，耗时 ${ms} ms，输出=${res || "<empty>"}`);
  await checkFocus("点击后守卫");
  await new Promise((r) => setTimeout(r, 800));
  await requestShot();
}

async function openPiP() {
  const docPip = (window as unknown as { documentPictureInPicture?: { requestWindow: (opts: { width: number; height: number }) => Promise<Window> } }).documentPictureInPicture;
  if (docPip) {
    pipWindow = await docPip.requestWindow({ width: 280, height: 520 });
    pipWindow.document.body.style.cssText = "margin:0;padding:8px;background:#0f1115;color:#e5e7eb;font-family:sans-serif;display:flex;flex-direction:column;gap:6px;";
    pipCanvas = pipWindow.document.createElement("canvas");
    pipCanvas.width = 264;
    pipCanvas.height = 469;
    pipCanvas.style.cssText = "width:100%;border-radius:6px;background:#000;";
    pipCanvas.getContext("2d")?.drawImage(canvas, 0, 0, 264, 469);
    pipStatusEl = pipWindow.document.createElement("div");
    pipStatusEl.style.cssText = "font-size:11px;color:#9ca3af;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    pipStatusEl.textContent = "画中画小窗保活中...";
    pipWindow.document.body.append(pipCanvas, pipStatusEl);
    pipWindow.addEventListener("pagehide", () => {
      pipWindow = null;
      pipCanvas = null;
      pipStatusEl = null;
      if (autoPollTimer) { clearInterval(autoPollTimer); autoPollTimer = null; }
      log("画中画小窗已关闭。");
    });
    if (!autoPollTimer) {
      autoPollTimer = window.setInterval(() => {
        if (vdStdinWriter && !pendingShotResolve) {
          requestShot().catch(() => {});
        }
      }, 2000);
    }
    log("已打开 Document PiP 可调大小画中画小窗（每 2s 自动刷新画面保活）。");
  } else {
    log("当前浏览器不支持 Document PiP，请使用 Chrome/Edge 116+。");
  }
}

async function stopAll() {
  if (autoPollTimer) { clearInterval(autoPollTimer); autoPollTimer = null; }
  if (pipWindow) { pipWindow.close(); pipWindow = null; }
  try {
    if (vdStdinWriter) {
      await vdStdinWriter.write(new TextEncoder().encode("q"));
      vdStdinWriter.releaseLock();
      vdStdinWriter = null;
    }
    if (vdKill) {
      await vdKill();
      vdKill = null;
    }
    if (adb && runName) {
      await shellText(`rm -f /data/local/tmp/${runName}*`);
      log(`已清理手机端临时文件 /data/local/tmp/${runName}*`);
    }
  } catch (err) {
    log(`清理时提示: ${String(err)}`);
  }
  displayId = 0;
  gameTaskId = 0;
  setBadge(bVD, "副屏: 已停止");
  setBadge(bTask, "任务: -");
  btnStartVD.disabled = !adb;
  btnMoveGame.disabled = true;
  btnShot.disabled = true;
  btnTapContinue.disabled = true;
  btnPip.disabled = true;
  log("副屏已停止并完成清理。");
}

btnConnect.onclick = connectWebUsb;
btnStartVD.onclick = startVirtualDisplay;
btnMoveGame.onclick = moveGameToVD;
btnShot.onclick = () => requestShot().catch((e) => log(String(e)));
btnTapContinue.onclick = () => guardedTap(0.81, 0.94).catch((e) => log(String(e)));
btnPip.onclick = () => openPiP().catch((e) => log(String(e)));
btnStop.onclick = stopAll;

canvas.onclick = (ev) => {
  const rect = canvas.getBoundingClientRect();
  const nx = (ev.clientX - rect.left) / rect.width;
  const ny = (ev.clientY - rect.top) / rect.height;
  guardedTap(nx, ny).catch((e) => log(String(e)));
};

log("就绪。请点击「1. WebUSB 连接手机」。");
