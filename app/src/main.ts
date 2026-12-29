import { CopilotAgent, type CrosshairOverlay } from "./agent/loop";
import {
  contributeSkillPack,
  fetchCloudSkillPack,
  listCloudSkillPacks,
  loadLocalSkillPack,
  makeGameId,
  saveLocalSkillPack,
} from "./agent/skill_hub";
import { WebUsbDriver } from "./driver/webusb_driver";
import { prepareVlmFrame } from "./llm/image_prep";
import { PRESET_GOALS } from "./llm/prompts";
import { decideFastPlan } from "./llm/vlm_client";
import type {
  AgentAction,
  AgentState,
  DriverState,
  GameSkillPack,
  ModelConfig,
  MovableTask,
  VisualSkillSummary,
} from "./types";
import { PipController } from "./ui/pip";
import { loadModelConfig, saveModelConfig } from "./ui/storage";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const badgeDriver = $<HTMLSpanElement>("badgeDriver");
const badgeAgent = $<HTMLSpanElement>("badgeAgent");
const badgeFocus = $<HTMLSpanElement>("badgeFocus");
const badgeFps = $<HTMLSpanElement>("badgeFps");

const btnConnect = $<HTMLButtonElement>("btnConnect");
const btnStartVD = $<HTMLButtonElement>("btnStartVD");
const btnScanTasks = $<HTMLButtonElement>("btnScanTasks");
const btnBindTask = $<HTMLButtonElement>("btnBindTask");
const btnRecGif = $<HTMLButtonElement>("btnRecGif");
const selFps = $<HTMLSelectElement>("selFps");
const btnPip = $<HTMLButtonElement>("btnPip");
const btnStopAll = $<HTMLButtonElement>("btnStopAll");
const btnSaveCfg = $<HTMLButtonElement>("btnSaveCfg");
const btnBenchModels = $<HTMLButtonElement>("btnBenchModels");
const btnAgentStart = $<HTMLButtonElement>("btnAgentStart");
const btnAgentPause = $<HTMLButtonElement>("btnAgentPause");
const btnCalibrate = $<HTMLButtonElement>("btnCalibrate");
const btnRiskApprove = $<HTMLButtonElement>("btnRiskApprove");
const btnRiskSkip = $<HTMLButtonElement>("btnRiskSkip");
const btnCopyLog = $<HTMLButtonElement>("btnCopyLog");
const btnClearLog = $<HTMLButtonElement>("btnClearLog");

const selTask = $<HTMLSelectElement>("selTask");
const selGoal = $<HTMLSelectElement>("selGoal");
const txtGoal = $<HTMLTextAreaElement>("txtGoal");
const txtMechanics = $<HTMLTextAreaElement>("txtMechanics");
const dynamicsBox = $<HTMLDivElement>("dynamicsBox");
const subgoalBox = $<HTMLDivElement>("subgoalBox");

const cfgProvider = $<HTMLSelectElement>("cfgProvider");
const cfgBaseUrl = $<HTMLInputElement>("cfgBaseUrl");
const cfgModel = $<HTMLInputElement>("cfgModel");
const cfgPlannerModel = $<HTMLInputElement>("cfgPlannerModel");
const cfgApiKey = $<HTMLInputElement>("cfgApiKey");
const cfgInterval = $<HTMLInputElement>("cfgInterval");
const cfgSkillCache = $<HTMLInputElement>("cfgSkillCache");
const cfgDisableThink = $<HTMLInputElement>("cfgDisableThink");
const skillCount = $<HTMLElement>("skillCount");
const skillList = $<HTMLDivElement>("skillList");
const btnClearSkills = $<HTMLButtonElement>("btnClearSkills");
const txtGameTitle = $<HTMLInputElement>("txtGameTitle");
const btnPullPack = $<HTMLButtonElement>("btnPullPack");
const btnExportPack = $<HTMLButtonElement>("btnExportPack");
const btnImportPack = $<HTMLButtonElement>("btnImportPack");
const fileImportPack = $<HTMLInputElement>("fileImportPack");

const riskBanner = $<HTMLDivElement>("riskBanner");
const riskDesc = $<HTMLDivElement>("riskDesc");
const logList = $<HTMLDivElement>("logList");
const canvas = $<HTMLCanvasElement>("preview");
const ctx = canvas.getContext("2d")!;

let scannedTasks: MovableTask[] = [];
let lastBitmap: ImageBitmap | null = null;
let crosshair: CrosshairOverlay | null = null;
let lastMoveSentAt = 0;
let manualActive = false;
let autoSyncTimer: number | null = null;
let lastSyncedSig = "";
let hydratingPack = false;

const pip = new PipController();

function appendLog(level: "info" | "ok" | "warn" | "err", text: string) {
  const ts = new Date().toTimeString().slice(0, 8);
  const div = document.createElement("div");
  div.className = `log-line ${level}`;
  div.textContent = `[${ts}] ${text}`;
  logList.appendChild(div);
  logList.scrollTop = logList.scrollHeight;
  pip.setStatus(text);
}

function setBadge(el: HTMLSpanElement, text: string, cls?: "ok" | "warn" | "err") {
  el.textContent = text;
  el.className = "badge" + (cls ? ` ${cls}` : "");
}

function redrawCanvas() {
  if (lastBitmap) {
    ctx.drawImage(lastBitmap, 0, 0, canvas.width, canvas.height);
  }
  if (crosshair) {
    const px = crosshair.x * canvas.width;
    const py = crosshair.y * canvas.height;
    const color =
      crosshair.risk === "high_risk"
        ? "#ef4444"
        : crosshair.fromX !== undefined
          ? "#22c55e"
          : "#38bdf8";
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 4;
    if (crosshair.fromX !== undefined && crosshair.fromY !== undefined) {
      const fx = crosshair.fromX * canvas.width;
      const fy = crosshair.fromY * canvas.height;
      ctx.beginPath();
      ctx.arc(fx, fy, 11, 0, Math.PI * 2);
      ctx.moveTo(fx, fy);
      if (crosshair.waypoints && crosshair.waypoints.length > 0) {
        for (const [wx, wy] of crosshair.waypoints) {
          const wpx = wx * canvas.width;
          const wpy = wy * canvas.height;
          ctx.lineTo(wpx, wpy);
        }
        ctx.stroke();
        for (let i = 0; i < crosshair.waypoints.length - 1; i++) {
          const [wx, wy] = crosshair.waypoints[i];
          ctx.beginPath();
          ctx.arc(wx * canvas.width, wy * canvas.height, 8, 0, Math.PI * 2);
          ctx.stroke();
        }
      } else {
        ctx.lineTo(px, py);
        ctx.stroke();
      }
    }
    ctx.beginPath();
    ctx.arc(px, py, 24, 0, Math.PI * 2);
    ctx.moveTo(px - 36, py);
    ctx.lineTo(px + 36, py);
    ctx.moveTo(px, py - 36);
    ctx.lineTo(px, py + 36);
    ctx.stroke();
    ctx.restore();
  }
  pip.mirror(canvas);
}

async function renderShotBytes(bytes: Uint8Array) {
  const blob = new Blob([bytes.slice().buffer], { type: "image/jpeg" });
  const bmp = await createImageBitmap(blob);
  lastBitmap?.close();
  lastBitmap = bmp;
  redrawCanvas();
}

const driver = new WebUsbDriver({
  onLog: appendLog,
  onStateChange: updateDriverUI,
  onShot: (shot) => {
    void renderShotBytes(shot.bytes);
  },
  onFpsUpdate: (fps) => {
    setBadge(badgeFps, `${fps} fps`, fps >= 6 ? "ok" : "warn");
  },
});

const agent = new CopilotAgent(
  driver,
  readModelConfigFromForm,
  () => txtGoal.value,
  () => txtMechanics.value,
  {
    onStateChange: updateAgentUI,
    onLog: appendLog,
    onPendingRisk: showRiskBanner,
    onCrosshair: (pt) => {
      crosshair = pt;
      redrawCanvas();
    },
    onMemoryChange: (notes, subgoal) => {
      txtMechanics.value = notes;
      subgoalBox.textContent = subgoal ? `当前战略子目标：${subgoal}` : "";
      scheduleAutoSync();
    },
    onDynamicsChange: (dyn) => {
      dynamicsBox.textContent = `动力学模型：${dyn.summary}`;
      if (dyn.calibrated) scheduleAutoSync();
    },
    onSkillsChange: (skills) => {
      renderSkillList(skills);
      if (skills.length > 0) scheduleAutoSync();
    },
  },
);

function renderSkillList(skills: VisualSkillSummary[]) {
  skillCount.textContent = String(skills.length);
  skillList.innerHTML = "";
  if (skills.length === 0) {
    const empty = document.createElement("span");
    empty.className = "hint";
    empty.style.margin = "0";
    empty.textContent = "运行中自动沉淀已生效的安全按钮...";
    skillList.appendChild(empty);
    return;
  }
  for (const sk of skills) {
    const pill = document.createElement("span");
    pill.className = "skill-pill";
    const label = document.createElement("span");
    const cloudTag = sk.fromCloud ? "☁ " : "";
    label.textContent = `${cloudTag}${sk.label}${sk.hits > 0 ? ` ×${sk.hits}` : ""}`;
    const rm = document.createElement("button");
    rm.textContent = "×";
    rm.title = "移出 L1 缓存";
    rm.onclick = () => agent.removeSkill(sk.id);
    pill.append(label, rm);
    skillList.appendChild(pill);
  }
}

function resolveCurrentGameIdentity(): { gameId: string; gameTitle: string; pkg: string } {
  const bound = driver.getBoundTask();
  const titleInput = txtGameTitle.value.trim();
  const pkg = bound?.pkg || "com.tencent.mm";
  const isWx = bound ? bound.isWeChatMiniGame : true;
  const gameTitle = titleInput || bound?.gameTitle || "微信小游戏";
  const gameId = makeGameId(pkg, isWx, gameTitle);
  agent.setActiveGameId(gameId);
  return { gameId, gameTitle, pkg };
}

function applySkillPackToRuntime(pack: GameSkillPack, sourceLabel: string) {
  hydratingPack = true;
  try {
    const { loadedSkills, loadedDynamics } = agent.hydrateSkillPack(pack);
    if (pack.mechanicsNotes && !txtMechanics.value.trim()) {
      txtMechanics.value = pack.mechanicsNotes;
    }
    const parts: string[] = [];
    if (loadedDynamics) parts.push("动力学指纹(跳过1.2s标定)");
    if (loadedSkills > 0) parts.push(`${loadedSkills}个L1视觉按钮`);
    if (pack.mechanicsNotes) parts.push("机制笔记");
    appendLog(
      "ok",
      `[${sourceLabel}] 已加载「${pack.gameTitle}」技能包：${parts.join(" + ") || "基础配置"}（累计 ${pack.contributors} 次沉淀）`,
    );
  } finally {
    hydratingPack = false;
    lastSyncedSig = computeSyncSignature();
  }
}

async function pullSkillPackForCurrentGame(quietIfMissing = false) {
  const { gameId, gameTitle } = resolveCurrentGameIdentity();
  const cloud = await fetchCloudSkillPack(gameId);
  if (cloud) {
    applySkillPackToRuntime(cloud, "云端技能库");
    return;
  }
  const local = loadLocalSkillPack(gameId);
  if (local) {
    applySkillPackToRuntime(local, "本地技能库");
    return;
  }
  if (!quietIfMissing) {
    appendLog("info", `云端与本地暂未找到「${gameTitle}」(${gameId}) 的历史技能包，本局将自动学习沉淀。`);
  }
}

function computeSyncSignature(): string {
  const { gameId } = resolveCurrentGameIdentity();
  const dyn = agent.getDynamics();
  const skills = agent.getSkills();
  return JSON.stringify({
    gameId,
    cal: dyn.calibrated,
    vx: Math.round(dyn.speedX / 15),
    vy: Math.round(dyn.speedY / 15),
    notes: txtMechanics.value.trim(),
    skills: skills.map((s) => `${s.id}:${s.label}:${Math.floor(s.hits / 3)}`),
  });
}

function scheduleAutoSync(delayMs = 2000) {
  if (hydratingPack) return;
  if (!agent.hasContributableKnowledge()) return;
  if (autoSyncTimer !== null) window.clearTimeout(autoSyncTimer);
  autoSyncTimer = window.setTimeout(() => {
    autoSyncTimer = null;
    void syncSkillPackAuto();
  }, delayMs);
}

async function syncSkillPackAuto(force = false) {
  if (hydratingPack) return;
  if (!agent.hasContributableKnowledge()) return;
  const sig = computeSyncSignature();
  if (!force && sig === lastSyncedSig) return;
  lastSyncedSig = sig;

  const { gameId, gameTitle, pkg } = resolveCurrentGameIdentity();
  const exported = agent.exportSkillPack(gameId, gameTitle, pkg);
  const { pack, syncedCloud } = await contributeSkillPack({
    gameId,
    gameTitle,
    pkg,
    dynamics: exported.dynamics,
    mechanicsNotes: exported.mechanicsNotes,
    visualSkills: exported.visualSkills,
  });
  if (syncedCloud) {
    appendLog(
      "ok",
      `[云端自动沉淀] 已同步「${pack.gameTitle}」（${pack.dynamics?.calibrated ? "动力学 + " : ""}${pack.visualSkills.length}个按钮 · 累计 ${pack.contributors} 次贡献）`,
    );
  }
}

function updateDriverUI(state: DriverState) {
  const labels: Record<DriverState, [string, "ok" | "warn" | "err" | undefined]> = {
    DISCONNECTED: ["未连接", undefined],
    CONNECTED: [`已连接: ${driver.getDeviceInfo()?.model ?? ""}`, "ok"],
    VD_READY: [`副屏 id=${driver.getDisplayId()} 就绪`, "ok"],
    GAME_BOUND: [`已绑定: 副屏 ${driver.getDisplayId()}`, "ok"],
    PAUSED_LOCKED: ["手机已锁屏（自动暂停）", "warn"],
    ERROR: ["异常", "err"],
  };
  const [text, cls] = labels[state];
  setBadge(badgeDriver, text, cls);

  const connected = state !== "DISCONNECTED";
  const vdUp = state === "VD_READY" || state === "GAME_BOUND" || state === "PAUSED_LOCKED";
  const bound = state === "GAME_BOUND" || state === "PAUSED_LOCKED";

  btnStartVD.disabled = !connected || vdUp;
  btnScanTasks.disabled = !vdUp;
  btnBindTask.disabled = !vdUp || scannedTasks.length === 0;
  selFps.disabled = !vdUp;
  btnRecGif.disabled = !bound;
  btnPip.disabled = !vdUp;
  btnStopAll.disabled = !vdUp;
  btnCalibrate.disabled = !bound;
  btnAgentStart.disabled = !bound || agent.getState() === "RUNNING";

  if (!vdUp) {
    setBadge(badgeFps, "0 fps");
  }
  if (state === "DISCONNECTED") {
    agent.stop();
    pip.close();
  }
}

function updateAgentUI(state: AgentState) {
  const labels: Record<AgentState, [string, "ok" | "warn" | "err" | undefined]> = {
    IDLE: ["Agent: 待机", undefined],
    RUNNING: ["Agent: 自动托管中", "ok"],
    PAUSED_USER: ["Agent: 已暂停", "warn"],
    PAUSED_LOCKED: ["Agent: 锁屏等待解锁", "warn"],
    CONFIRM_RISK: ["Agent: 高危待确认", "err"],
  };
  const [text, cls] = labels[state];
  setBadge(badgeAgent, text, cls);

  const running = state === "RUNNING" || state === "PAUSED_LOCKED";
  btnAgentStart.disabled = running || driver.getState() !== "GAME_BOUND";
  btnAgentPause.disabled = !running && state !== "CONFIRM_RISK";
  pip.setStatus(text, running);
}

function showRiskBanner(action: AgentAction | null) {
  if (!action) {
    riskBanner.classList.add("hidden");
    return;
  }
  riskDesc.textContent = `${action.action} (${action.x?.toFixed(2) ?? "-"}, ${action.y?.toFixed(2) ?? "-"}) — ${action.riskReason || action.reason}`;
  riskBanner.classList.remove("hidden");
}

function readModelConfigFromForm(): ModelConfig {
  return {
    provider: cfgProvider.value === "gemini" ? "gemini" : "openai_compatible",
    baseUrl: cfgBaseUrl.value.trim(),
    apiKey: cfgApiKey.value.trim(),
    model: cfgModel.value.trim(),
    plannerModel: cfgPlannerModel.value.trim(),
    intervalMs: Math.max(250, Number(cfgInterval.value) || 600),
    disableThinking: cfgDisableThink.checked,
    enableSkillCache: cfgSkillCache.checked,
  };
}

function initForms() {
  const cfg = loadModelConfig();
  cfgProvider.value = cfg.provider;
  cfgBaseUrl.value = cfg.baseUrl;
  cfgModel.value = cfg.model;
  cfgPlannerModel.value = cfg.plannerModel;
  cfgApiKey.value = cfg.apiKey;
  cfgInterval.value = String(cfg.intervalMs);
  cfgSkillCache.checked = cfg.enableSkillCache;
  cfgDisableThink.checked = cfg.disableThinking;

  cfgProvider.onchange = () => {
    if (cfgProvider.value === "gemini") {
      cfgBaseUrl.value = "https://generativelanguage.googleapis.com/v1beta";
      cfgModel.value = "gemini-2.5-flash";
      cfgPlannerModel.value = "";
    } else {
      cfgBaseUrl.value = "https://api.openai.com/v1";
      cfgModel.value = "";
      cfgPlannerModel.value = "";
    }
  };

  for (const g of PRESET_GOALS) {
    const opt = document.createElement("option");
    opt.value = g.id;
    opt.textContent = g.title;
    selGoal.appendChild(opt);
  }
  txtGoal.value = PRESET_GOALS[0].prompt;
  selGoal.onchange = () => {
    const found = PRESET_GOALS.find((g) => g.id === selGoal.value);
    if (found && found.prompt) txtGoal.value = found.prompt;
  };
}

async function handlePointerDown(nx: number, ny: number) {
  if (driver.getState() !== "GAME_BOUND") return;
  manualActive = true;
  crosshair = { x: nx, y: ny, risk: "safe" };
  redrawCanvas();
  if (driver.isFastInputReady()) {
    await driver.pointerDown(nx, ny);
  }
}

async function handlePointerMove(nx: number, ny: number) {
  if (!manualActive || !driver.isFastInputReady()) return;
  const now = performance.now();
  if (now - lastMoveSentAt < 16) return;
  lastMoveSentAt = now;
  crosshair = { x: nx, y: ny, risk: "safe" };
  redrawCanvas();
  await driver.pointerMove(nx, ny);
}

async function handlePointerUp(nx: number, ny: number) {
  if (!manualActive) return;
  manualActive = false;
  crosshair = { x: nx, y: ny, risk: "safe" };
  redrawCanvas();
  if (driver.isFastInputReady()) {
    await driver.pointerUp(nx, ny);
  } else {
    try {
      const res = await driver.tap(nx, ny);
      appendLog("ok", `手动点击 (${nx.toFixed(2)}, ${ny.toFixed(2)}) · ${res.ms}ms`);
    } catch (err) {
      appendLog("err", String(err));
    }
  }
}

// Event bindings
btnConnect.onclick = async () => {
  try {
    await driver.connect();
  } catch (err) {
    appendLog("err", String(err));
  }
};

btnStartVD.onclick = async () => {
  try {
    await driver.startVirtualDisplay(1200);
    const g = await driver.guard();
    setBadge(
      badgeFocus,
      `顶层焦点: ${g.topFocusedDisplayId}`,
      g.topFocusedDisplayId === "0" ? "ok" : "warn",
    );
  } catch (err) {
    appendLog("err", String(err));
  }
};

btnScanTasks.onclick = async () => {
  try {
    scannedTasks = await driver.listMovableTasks();
    selTask.innerHTML = "";
    if (scannedTasks.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "-- 未发现可见游戏，请先在手机主屏打开游戏 --";
      selTask.appendChild(opt);
      selTask.disabled = true;
      btnBindTask.disabled = true;
      appendLog("warn", "未在主屏发现可迁移的应用任务。");
      return;
    }
    for (const t of scannedTasks) {
      const opt = document.createElement("option");
      opt.value = String(t.taskId);
      opt.textContent = t.label;
      selTask.appendChild(opt);
    }
    selTask.disabled = false;
    btnBindTask.disabled = false;
    appendLog("ok", `扫描到 ${scannedTasks.length} 个可迁移任务。`);
  } catch (err) {
    appendLog("err", `扫描失败：${String(err)}`);
  }
};

btnBindTask.onclick = async () => {
  const tid = Number(selTask.value);
  const task = scannedTasks.find((t) => t.taskId === tid);
  if (!task) return;
  try {
    await driver.bindTask(task);
    const g = await driver.guard();
    setBadge(
      badgeFocus,
      `顶层焦点: ${g.topFocusedDisplayId}`,
      g.topFocusedDisplayId === "0" ? "ok" : "warn",
    );
    await driver.captureShot();
    // Always update game title to the newly bound task so switching games cleanly isolates skill packs!
    txtGameTitle.value = task.gameTitle;
    txtMechanics.value = "";
    subgoalBox.textContent = "";
    agent.setActiveGameId(resolveCurrentGameIdentity().gameId);
    await pullSkillPackForCurrentGame(false);
  } catch (err) {
    appendLog("err", `迁移失败：${String(err)}`);
  }
};

selFps.onchange = () => {
  const fps = Number(selFps.value) || 12;
  driver.setFps(fps).catch((err) => appendLog("err", String(err)));
  appendLog("info", `已调整实时流目标帧率：${fps} fps`);
};

btnSaveCfg.onclick = () => {
  const cfg = readModelConfigFromForm();
  saveModelConfig(cfg);
  appendLog("ok", `已保存本地模型配置（${cfg.provider} / ${cfg.model}）。`);
};

btnBenchModels.onclick = async () => {
  const cfg = readModelConfigFromForm();
  saveModelConfig(cfg);
  if (!cfg.apiKey) {
    appendLog("warn", "请先填写个人 API Key 再测速。");
    return;
  }
  btnBenchModels.disabled = true;
  try {
    // Use current live game frame if available, otherwise synthesize a 360x640 test JPEG
    let jpegBytes: Uint8Array;
    const last = driver.getLastShot();
    if (last) {
      jpegBytes = last.bytes;
    } else {
      const c = document.createElement("canvas");
      c.width = 360;
      c.height = 640;
      const g = c.getContext("2d")!;
      g.fillStyle = "#1e293b";
      g.fillRect(0, 0, 360, 640);
      g.fillStyle = "#facc15";
      g.fillRect(110, 540, 140, 48);
      g.fillStyle = "#000";
      g.font = "20px sans-serif";
      g.fillText("点击继续", 140, 572);
      const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), "image/jpeg", 0.7));
      jpegBytes = new Uint8Array(await blob.arrayBuffer());
    }
    const frame = await prepareVlmFrame(jpegBytes);
    const baseCandidates =
      cfg.provider === "gemini"
        ? ["gemini-2.5-flash", "gemini-2.5-pro"]
        : ["gpt-4o-mini", "gpt-4o", "qwen-vl-max"];
    const candidates = Array.from(
      new Set(
        [cfg.model, cfg.plannerModel, ...baseCandidates]
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );

    appendLog("info", `=== 开始并行视觉推理测速 (${cfg.provider} · ${(frame.bytesLen / 1024).toFixed(0)}KB 图) ===`);
    await Promise.all(
      candidates.map(async (m) => {
        try {
          const { decision, latencyMs } = await decideFastPlan(
            { ...cfg, model: m },
            {
              goalPrompt: "点击画面中的按钮推进剧情",
              subgoal: "",
              mechanicsNotes: "",
              dynamicsSummary: "",
              ledgerSummary: "无",
              learnedSkillsSummary: "",
              stuckHint: "",
              prevFrame: null,
              currFrame: frame,
            },
          );
          const a0 = decision.actions[0];
          appendLog(
            "ok",
            `[测速 PASS] ${m.padEnd(22)} ${String(latencyMs).padStart(5)} ms → ${a0.action} (${a0.reason})`,
          );
        } catch (err) {
          appendLog("err", `[测速 FAIL] ${m.padEnd(22)} → ${String(err).slice(0, 120)}`);
        }
      }),
    );
    appendLog("info", "=== 测速完成：建议将最快的 PASS 模型填入快脑 (System 1) ===");
  } finally {
    btnBenchModels.disabled = false;
  }
};

btnAgentStart.onclick = () => {
  saveModelConfig(readModelConfigFromForm());
  agent.start();
};

btnAgentPause.onclick = () => {
  agent.pause();
  void syncSkillPackAuto();
};
btnCalibrate.onclick = async () => {
  btnCalibrate.disabled = true;
  try {
    await agent.runCalibration();
  } catch (err) {
    appendLog("err", `动力学标定失败：${String(err)}`);
  } finally {
    btnCalibrate.disabled = driver.getState() !== "GAME_BOUND";
  }
};
btnRiskApprove.onclick = () => void agent.approveRiskAction();
btnRiskSkip.onclick = () => agent.skipRiskAction();

btnPip.onclick = async () => {
  const ok = await pip.open(canvas, {
    onTogglePause: () => {
      if (agent.getState() === "RUNNING" || agent.getState() === "PAUSED_LOCKED") {
        agent.pause();
      } else {
        agent.start();
      }
    },
    onStop: () => {
      agent.stop();
      void driver.stopVirtualDisplay();
      pip.close();
    },
    onPointerDown: (nx, ny) => void handlePointerDown(nx, ny),
    onPointerMove: (nx, ny) => void handlePointerMove(nx, ny),
    onPointerUp: (nx, ny) => void handlePointerUp(nx, ny),
    onClose: () => {
      appendLog("info", "画中画小窗已关闭。");
    },
  });
  if (!ok) {
    appendLog("warn", "当前浏览器不支持 Document PiP，请使用 Chrome/Edge 116+。");
    return;
  }
  appendLog("ok", "已打开可调大小画中画悬浮控台（实时流保活，支持直接拖拽与长按）。");
};

btnStopAll.onclick = async () => {
  await syncSkillPackAuto();
  agent.stop();
  pip.close();
  await driver.stopVirtualDisplay();
};

btnClearSkills.onclick = () => agent.clearSkills();
btnPullPack.onclick = () => void pullSkillPackForCurrentGame(false);
txtGameTitle.onchange = () => void pullSkillPackForCurrentGame(false);
txtMechanics.onchange = () => scheduleAutoSync(1200);

btnExportPack.onclick = () => {
  const { gameId, gameTitle, pkg } = resolveCurrentGameIdentity();
  const pack = agent.exportSkillPack(gameId, gameTitle, pkg);
  const blob = new Blob([JSON.stringify(pack, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${gameTitle.replace(/[^\w\u4e00-\u9fa5-]+/g, "_")}.gcskill.json`;
  a.click();
  URL.revokeObjectURL(url);
  appendLog("ok", `已导出技能包文件：${a.download}`);
};

btnImportPack.onclick = () => fileImportPack.click();
fileImportPack.onchange = async () => {
  const file = fileImportPack.files?.[0];
  fileImportPack.value = "";
  if (!file) return;
  try {
    const pack = JSON.parse(await file.text()) as GameSkillPack;
    if (!pack || pack.schemaVersion !== 1) {
      throw new Error("无效的 .gcskill.json 文件格式");
    }
    txtGameTitle.value = pack.gameTitle || txtGameTitle.value;
    saveLocalSkillPack(pack);
    applySkillPackToRuntime(pack, "导入技能包");
  } catch (err) {
    appendLog("err", `导入技能包失败：${String(err)}`);
  }
};
btnRecGif.onclick = async () => {
  if (btnRecGif.disabled) return;
  btnRecGif.disabled = true;
  const title = txtGameTitle.value.trim();
  const filename = title.includes("有座城")
    ? "demo_tycoon.gif"
    : title.includes("指尖王国")
      ? "demo_td.gif"
      : `demo_${Date.now()}.gif`;
  const fps = 8;
  const totalFrames = 96; // 12 seconds @ 8 fps
  const recCanvas = document.createElement("canvas");
  recCanvas.width = 300;
  recCanvas.height = 533;
  const rctx = recCanvas.getContext("2d")!;
  const frames: string[] = [];

  appendLog("info", `[素材采集] 开始录制 12 秒动图 → docs/media/${filename}...`);
  try {
    for (let i = 0; i < totalFrames; i++) {
      btnRecGif.textContent = `录制中 ${Math.ceil(((totalFrames - i) / fps))}s`;
      rctx.drawImage(canvas, 0, 0, recCanvas.width, recCanvas.height);
      const url = recCanvas.toDataURL("image/jpeg", 0.78);
      frames.push(url.slice(url.indexOf(",") + 1));
      await new Promise((r) => window.setTimeout(r, Math.round(1000 / fps)));
    }
    btnRecGif.textContent = "生成 GIF...";
    const resp = await fetch("/_dev/save_gif", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename, fps, frames }),
    });
    if (!resp.ok) throw new Error(await resp.text());
    const res = (await resp.json()) as { path: string; sizeKB: number; frames: number };
    appendLog("ok", `[素材采集] 已生成 docs/media/${filename}（${res.frames}帧 · ${res.sizeKB} KB）！`);
  } catch (err) {
    appendLog("err", `[素材采集] 录制失败：${String(err)}`);
  } finally {
    btnRecGif.textContent = "录12s动图";
    btnRecGif.disabled = driver.getState() !== "GAME_BOUND";
  }
};

btnCopyLog.onclick = async () => {
  const lines = Array.from(logList.querySelectorAll(".log-line"))
    .map((el) => el.textContent || "")
    .filter(Boolean)
    .join("\n");
  if (!lines) return;
  try {
    await navigator.clipboard.writeText(lines);
    const old = btnCopyLog.textContent;
    btnCopyLog.textContent = "已复制 ✓";
    window.setTimeout(() => {
      btnCopyLog.textContent = old || "复制日志";
    }, 1500);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = lines;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    btnCopyLog.textContent = "已复制 ✓";
    window.setTimeout(() => {
      btnCopyLog.textContent = "复制日志";
    }, 1500);
  }
};

btnClearLog.onclick = () => {
  logList.innerHTML = "";
};

const toCanvasNorm = (ev: PointerEvent): [number, number] => {
  const rect = canvas.getBoundingClientRect();
  return [
    Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)),
    Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)),
  ];
};

canvas.addEventListener("pointerdown", (ev) => {
  canvas.setPointerCapture(ev.pointerId);
  const [nx, ny] = toCanvasNorm(ev);
  void handlePointerDown(nx, ny);
});
canvas.addEventListener("pointermove", (ev) => {
  const [nx, ny] = toCanvasNorm(ev);
  void handlePointerMove(nx, ny);
});
const onCanvasUp = (ev: PointerEvent) => {
  const [nx, ny] = toCanvasNorm(ev);
  void handlePointerUp(nx, ny);
};
canvas.addEventListener("pointerup", onCanvasUp);
canvas.addEventListener("pointercancel", onCanvasUp);

window.addEventListener("beforeunload", () => {
  if (agent.hasContributableKnowledge() && navigator.sendBeacon) {
    const { gameId, gameTitle, pkg } = resolveCurrentGameIdentity();
    const exported = agent.exportSkillPack(gameId, gameTitle, pkg);
    const blob = new Blob([JSON.stringify(exported)], { type: "application/json" });
    navigator.sendBeacon(`/api/skills/${encodeURIComponent(gameId)}/contribute`, blob);
  }
  agent.stop();
  pip.close();
  void driver.stopVirtualDisplay();
});

initForms();
updateDriverUI("DISCONNECTED");
updateAgentUI("IDLE");
appendLog("info", "Game Copilot 网页端已就绪。请按左侧步骤 1 → 4 操作。");
void listCloudSkillPacks().then((packs) => {
  if (packs.length > 0) {
    const names = packs.slice(0, 5).map((p) => `${p.gameTitle}(${p.skillCount}技)`).join("、");
    appendLog("info", `[云端技能库] 已就绪，当前已沉淀 ${packs.length} 款游戏：${names}`);
  }
});
