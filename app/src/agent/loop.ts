import type { WebUsbDriver } from "../driver/webusb_driver";
import { frameDiffMae, prepareVlmFrame, type PreparedFrame } from "../llm/image_prep";
import { decideFastPlan, runSlowPlanner } from "../llm/vlm_client";
import type {
  AgentAction,
  AgentState,
  DynamicsModel,
  GameSkillPack,
  ModelConfig,
  VisualSkillSummary,
} from "../types";
import {
  workerClearTimeout,
  workerSetTimeout,
  workerSleep,
} from "../utils/worker_timer";
import { EpisodeLedger } from "./ledger";
import {
  calibrateDynamics,
  DEFAULT_DYNAMICS,
  hasBrightBottomDialogue,
  jpegToGray,
} from "./optical_flow";
import { VisualSkillCache } from "./skill_cache";
import { reportStaleCloudSkill } from "./skill_hub";
import { runVisualServoWalk } from "./visual_servo";

export interface CrosshairOverlay {
  x: number;
  y: number;
  risk: "safe" | "high_risk";
  fromX?: number;
  fromY?: number;
  waypoints?: Array<[number, number]>;
}

export interface AgentCallbacks {
  onStateChange: (state: AgentState) => void;
  onLog: (level: "info" | "ok" | "warn" | "err", text: string) => void;
  onPendingRisk: (action: AgentAction | null) => void;
  onCrosshair: (pt: CrosshairOverlay | null) => void;
  onMemoryChange: (notes: string, subgoal: string) => void;
  onDynamicsChange?: (dyn: DynamicsModel) => void;
  onSkillsChange?: (skills: VisualSkillSummary[]) => void;
}

const CACHEABLE_UI_HINT = /继续|对话|剧情|确定|确认|领取|收取|关闭|跳过|完成|返回|知道了|建造|治疗|爱心|任务/;
const NON_CACHEABLE_HINT = /引导|手指|菜单|关闭菜单|微信|胶囊|对白|对话/;

export class CopilotAgent {
  private state: AgentState = "IDLE";
  private timer: number | null = null;
  private busy = false;
  private pendingRiskAction: AgentAction | null = null;

  private ledger = new EpisodeLedger();
  private skillCache = new VisualSkillCache();
  private macroQueue: AgentAction[] = [];
  private recentL1Hits: Array<{ id: string; label: string }> = [];

  private prevFrame: PreparedFrame | null = null;
  private lastAction: AgentAction | null = null;
  private stuckCount = 0;
  private microMoveStreak = 0;
  private parseErrors = 0;
  private stepCount = 0;
  private stepsSincePlan = 0;
  private subgoalAgeSteps = 0;
  private didInitialAnalysis = false;
  private recentActionKinds: Array<{ kind: string; effective: boolean }> = [];
  private deadTapMap = new Map<string, { x: number; y: number; label: string; fails: number }>();
  private currentSubgoal = "";
  private lastBlockedHint = "";

  private dynamics: DynamicsModel = { ...DEFAULT_DYNAMICS };
  private triedAutoCalibrate = false;
  private activeGameId = "";

  constructor(
    private driver: WebUsbDriver,
    private getConfig: () => ModelConfig,
    private getGoal: () => string,
    private getMechanicsNotes: () => string,
    private cb: AgentCallbacks,
  ) {}

  getState(): AgentState {
    return this.state;
  }

  getDynamics(): DynamicsModel {
    return this.dynamics;
  }

  getSkills(): VisualSkillSummary[] {
    return this.skillCache.list();
  }

  removeSkill(id: string) {
    if (this.skillCache.remove(id)) {
      this.cb.onSkillsChange?.(this.skillCache.list());
    }
  }

  clearSkills() {
    this.skillCache.clear();
    this.recentL1Hits = [];
    this.cb.onSkillsChange?.([]);
    this.cb.onLog("info", "已清空 L1 本局视觉技能缓存。");
  }

  setActiveGameId(gameId: string) {
    if (this.activeGameId && this.activeGameId !== gameId) {
      // Switching to a different game: isolate skills, dynamics, and reflections completely!
      this.skillCache.clear();
      this.recentL1Hits = [];
      this.ledger.clear();
      this.deadTapMap.clear();
      this.recentActionKinds = [];
      this.currentSubgoal = "";
      this.subgoalAgeSteps = 0;
      this.stepsSincePlan = 0;
      this.didInitialAnalysis = false;
      this.triedAutoCalibrate = false;
      this.dynamics = { ...DEFAULT_DYNAMICS };
      this.cb.onDynamicsChange?.(this.dynamics);
      this.cb.onSkillsChange?.([]);
      this.cb.onMemoryChange("", "");
    }
    this.activeGameId = gameId;
  }

  hydrateSkillPack(pack: GameSkillPack): {
    loadedSkills: number;
    loadedDynamics: boolean;
  } {
    let loadedDynamics = false;
    if (pack.dynamics && pack.dynamics.calibrated) {
      this.dynamics = { ...pack.dynamics };
      this.triedAutoCalibrate = true;
      this.cb.onDynamicsChange?.(this.dynamics);
      loadedDynamics = true;
    }
    const loadedSkills = Array.isArray(pack.visualSkills)
      ? this.skillCache.hydrate(pack.visualSkills, true)
      : 0;
    if (loadedSkills > 0) {
      this.cb.onSkillsChange?.(this.skillCache.list());
    }
    return { loadedSkills, loadedDynamics };
  }

  exportSkillPack(gameId: string, gameTitle: string, pkg: string): GameSkillPack {
    return {
      schemaVersion: 1,
      gameId,
      gameTitle,
      pkg,
      contributors: 1,
      updatedAt: new Date().toISOString(),
      dynamics: this.dynamics.calibrated ? { ...this.dynamics } : null,
      mechanicsNotes: this.getMechanicsNotes().trim(),
      visualSkills: this.skillCache.exportSerialized(),
    };
  }

  hasContributableKnowledge(): boolean {
    return (
      this.dynamics.calibrated ||
      this.skillCache.list().length > 0 ||
      this.getMechanicsNotes().trim().length >= 8
    );
  }

  async runCalibration(): Promise<DynamicsModel> {
    const dyn = await calibrateDynamics(this.driver, (m) => this.cb.onLog("info", m));
    this.dynamics = dyn;
    this.triedAutoCalibrate = true;
    this.cb.onDynamicsChange?.(dyn);
    this.cb.onLog(dyn.calibrated ? "ok" : "warn", `[动力学建模] ${dyn.summary}`);
    return dyn;
  }

  private setState(next: AgentState) {
    this.state = next;
    this.cb.onStateChange(next);
  }

  start() {
    if (this.driver.getState() !== "GAME_BOUND") {
      this.cb.onLog("warn", "请先连接手机、拉起副屏并绑定游戏任务后再启动自动托管。");
      return;
    }
    this.pendingRiskAction = null;
    this.macroQueue = [];
    this.cb.onPendingRisk(null);
    this.stuckCount = 0;
    this.microMoveStreak = 0;
    this.recentL1Hits = [];
    this.stepsSincePlan = 0;
    this.recentActionKinds = [];
    this.lastBlockedHint = "";
    this.setState("RUNNING");
    this.cb.onLog(
      "ok",
      "Agent 自动托管已启动（L0 通用微技能 + L1 视觉模板自学习 + L2 强模型宏编排 + 统一状态账本）。",
    );
    this.scheduleNext(150);
  }

  pause() {
    this.clearTimer();
    this.pendingRiskAction = null;
    this.macroQueue = [];
    this.cb.onPendingRisk(null);
    this.cb.onCrosshair(null);
    this.setState("PAUSED_USER");
    this.cb.onLog("info", "Agent 已暂停（可随时手动操作画面或点击继续）。");
  }

  stop() {
    this.clearTimer();
    this.pendingRiskAction = null;
    this.macroQueue = [];
    this.ledger.clear();
    this.cb.onPendingRisk(null);
    this.cb.onCrosshair(null);
    this.prevFrame = null;
    this.lastAction = null;
    this.stuckCount = 0;
    this.microMoveStreak = 0;
    this.recentL1Hits = [];
    this.parseErrors = 0;
    this.stepCount = 0;
    this.stepsSincePlan = 0;
    this.subgoalAgeSteps = 0;
    this.didInitialAnalysis = false;
    this.recentActionKinds = [];
    this.deadTapMap.clear();
    this.currentSubgoal = "";
    this.lastBlockedHint = "";
    this.triedAutoCalibrate = false;
    this.dynamics = { ...DEFAULT_DYNAMICS };
    this.cb.onDynamicsChange?.(this.dynamics);
    this.setState("IDLE");
  }

  async approveRiskAction() {
    const act = this.pendingRiskAction;
    if (!act || this.state !== "CONFIRM_RISK") return;
    this.pendingRiskAction = null;
    this.cb.onPendingRisk(null);
    this.setState("RUNNING");
    try {
      await this.executeAction(act, null, null);
    } catch (err) {
      this.cb.onLog("err", `执行已确认动作失败：${String(err)}`);
    }
    this.scheduleNext(this.getConfig().intervalMs);
  }

  skipRiskAction() {
    if (this.state !== "CONFIRM_RISK") return;
    this.pendingRiskAction = null;
    this.macroQueue = [];
    this.cb.onPendingRisk(null);
    this.cb.onCrosshair(null);
    this.setState("PAUSED_USER");
    this.cb.onLog("warn", "已跳过高危操作并保持暂停。");
  }

  private clearTimer() {
    if (this.timer !== null) {
      workerClearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number) {
    this.clearTimer();
    if (this.state !== "RUNNING" && this.state !== "PAUSED_LOCKED") return;
    this.timer = workerSetTimeout(() => void this.step(), Math.max(180, delayMs));
  }

  private async step() {
    if (this.busy) return;
    if (this.state !== "RUNNING" && this.state !== "PAUSED_LOCKED") return;
    this.busy = true;
    const cfg = this.getConfig();

    try {
      // 1. Pre-flight guard
      const g = await this.driver.guard();
      if (g.inputRestricted) {
        if (this.state !== "PAUSED_LOCKED") {
          this.setState("PAUSED_LOCKED");
          this.macroQueue = [];
          this.cb.onLog("warn", "检测到手机锁屏：已自动暂停托管，解锁后将重新验真续跑。");
        }
        this.scheduleNext(3000);
        return;
      }
      if (!g.ok) {
        this.cb.onLog("warn", `守卫未通过（${g.reason}），暂停托管。`);
        this.macroQueue = [];
        this.setState("PAUSED_USER");
        return;
      }
      if (this.state === "PAUSED_LOCKED") {
        this.setState("RUNNING");
        this.cb.onLog("ok", "手机已解锁且副屏验真通过，自动恢复托管。");
      }

      // 2. Capture frame & compute diff
      const shot = await this.driver.captureShot(600);
      if (this.state !== "RUNNING") return;
      const currFrame = await prepareVlmFrame(shot.bytes);
      const currGray = await jpegToGray(shot.bytes);
      const mae = frameDiffMae(this.prevFrame?.lumaGrid ?? null, currFrame.lumaGrid);

      // 2.5 L1 Runtime Visual Skill Cache fast-path (<5ms, 0 VLM calls!)
      // Only run L1 when macroQueue is empty and skill cache is enabled
      if (cfg.enableSkillCache && this.macroQueue.length === 0) {
        const hit = this.skillCache.match(currGray);
        if (hit) {
          // Circuit breaker: detect A↔B ping-pong loop (e.g. open menu <-> close menu) or A-A-A-A spam!
          const len = this.recentL1Hits.length;
          const isPingPong =
            len >= 3 &&
            this.recentL1Hits[len - 2].id === hit.skill.id &&
            this.recentL1Hits[len - 1].id !== hit.skill.id &&
            this.recentL1Hits[len - 3].id === this.recentL1Hits[len - 1].id;
          const isSameSpam =
            len >= 3 &&
            this.recentL1Hits[len - 1].id === hit.skill.id &&
            this.recentL1Hits[len - 2].id === hit.skill.id &&
            this.recentL1Hits[len - 3].id === hit.skill.id;

          if (isPingPong || isSameSpam) {
            const other = this.recentL1Hits[len - 1];
            if (hit.skill.fromCloud && this.activeGameId) {
              void reportStaleCloudSkill(this.activeGameId, hit.skill.id);
            }
            this.skillCache.remove(hit.skill.id);
            if (isPingPong && other && other.id !== hit.skill.id) {
              const otherMeta = this.skillCache.getById(other.id);
              if (otherMeta?.fromCloud && this.activeGameId) {
                void reportStaleCloudSkill(this.activeGameId, other.id);
              }
              this.skillCache.remove(other.id);
            }
            this.recentL1Hits = [];
            this.cb.onSkillsChange?.(this.skillCache.list());
            const msg = isPingPong
              ? `检测到「${hit.skill.label}」↔「${other.label}」循环震荡，已双双移出 L1 缓存并交回 L2 重新规划！`
              : `检测到「${hit.skill.label}」连续 4 次重复触发，已移出 L1 缓存并交回 L2 核查！`;
            this.ledger.record("L1", `震荡熔断:${hit.skill.label}`);
            this.lastBlockedHint = `警告：刚才自动重复点击「${hit.skill.label}」陷入死循环（可能误触了常驻栏或菜单），切勿再点该位置！`;
            this.cb.onLog("warn", `[L1 震荡熔断] ${msg}`);
          } else {
            this.cb.onCrosshair({ x: hit.x, y: hit.y, risk: "safe" });
            const t0 = performance.now();
            const res = await this.driver.tap(hit.x, hit.y);
            const ms = Math.round((performance.now() - t0) * 10) / 10;

            // Verify BOTH global change AND local button disappearance; self-evict if no-op or persistent HUD!
            await workerSleep(480);
            if (this.state !== "RUNNING") return;
            const afterShot = this.driver.getLastShot();
            let verifyMae = 0;
            let localBtnDiff = 0;
            if (afterShot) {
              const af = await prepareVlmFrame(afterShot.bytes);
              const afterGray = await jpegToGray(afterShot.bytes);
              verifyMae = frameDiffMae(currFrame.lumaGrid, af.lumaGrid);
              localBtnDiff = VisualSkillCache.regionMae(currGray, afterGray, hit.x, hit.y);
              this.prevFrame = af;
            }

            if (verifyMae >= 2.2 && localBtnDiff >= 14) {
              this.skillCache.recordHit(hit.skill.id, hit.score);
              this.recentL1Hits.push({ id: hit.skill.id, label: hit.skill.label });
              if (this.recentL1Hits.length > 6) this.recentL1Hits.shift();
              this.cb.onSkillsChange?.(this.skillCache.list());
              this.stuckCount = 0;
              const summary = `L1命中「${hit.skill.label}」(NCC=${hit.score.toFixed(2)})→点击(${hit.x.toFixed(2)},${hit.y.toFixed(2)}) 生效Δ=${verifyMae}`;
              this.ledger.record("L1", summary);
              this.cb.onLog("ok", `[L1 模板快命中 ${ms}ms] ${summary} · topFocus=${res.guard.topFocusedDisplayId}`);
              this.scheduleNext(260);
              return;
            } else {
              if (hit.skill.fromCloud && this.activeGameId) {
                void reportStaleCloudSkill(this.activeGameId, hit.skill.id);
              }
              this.skillCache.remove(hit.skill.id);
              this.recentL1Hits = [];
              this.cb.onSkillsChange?.(this.skillCache.list());
              this.cb.onLog(
                "warn",
                `[L1 自愈淘汰] 「${hit.skill.label}」点击后 Δ=${verifyMae} / 局部变化=${Math.round(localBtnDiff)}（无变化或属常驻栏），已自动移出缓存并交由 L2 VLM 处理。`,
              );
            }
          }
        }
      }

      // 2.8 Consume next action from L2 Macro Queue if present (0 extra VLM calls!)
      if (this.macroQueue.length > 0) {
        // Safety gate: if previous step unexpectedly caused a huge jump or wall block, flush queue and re-ask L2
        if (this.lastBlockedHint) {
          this.macroQueue = [];
          this.cb.onLog("info", "[宏队列中止] 检测到撞墙或异常，清空剩余宏动作交由 L2 重新规划。");
        } else {
          const nextQueued = this.macroQueue.shift()!;
          this.cb.onLog(
            "info",
            `[L2 宏队列续跑 剩余${this.macroQueue.length}步]: ${nextQueued.action} · ${nextQueued.reason}`,
          );
          if (nextQueued.risk === "high_risk") {
            this.pendingRiskAction = nextQueued;
            this.setState("CONFIRM_RISK");
            this.cb.onPendingRisk(nextQueued);
            return;
          }
          this.prevFrame = currFrame;
          this.lastAction = nextQueued;
          await this.executeAction(nextQueued, currFrame, currGray);
          this.scheduleNext(220);
          return;
        }
      }

      // 3. Stuck detection, Dead-Tap Blacklist & System 2 Macro Reflection!
      let stuckHint = this.lastBlockedHint;
      this.lastBlockedHint = "";

      if (
        this.lastAction?.action === "tap" &&
        this.lastAction.x !== undefined &&
        this.lastAction.y !== undefined
      ) {
        const tapEffective = mae >= 2.2;
        this.recentActionKinds.push({ kind: "tap", effective: tapEffective });
        if (!tapEffective) {
          const bx = Math.round(this.lastAction.x * 20) / 20;
          const by = Math.round(this.lastAction.y * 20) / 20;
          const key = `${bx.toFixed(2)},${by.toFixed(2)}`;
          const prev = this.deadTapMap.get(key);
          const fails = (prev?.fails ?? 0) + 1;
          this.deadTapMap.set(key, {
            x: this.lastAction.x,
            y: this.lastAction.y,
            label: this.lastAction.reason,
            fails,
          });
          if (fails >= 2) {
            this.cb.onLog(
              "warn",
              `[无效点击拉黑] (${this.lastAction.x.toFixed(2)}, ${this.lastAction.y.toFixed(2)})「${this.lastAction.reason}」连续 ${fails} 次点击无效，已禁止再点。`,
            );
          }
        }
      } else if (this.lastAction) {
        this.recentActionKinds.push({
          kind: this.lastAction.action,
          effective: mae >= 2.2,
        });
      }
      if (this.recentActionKinds.length > 14) {
        this.recentActionKinds.shift();
      }

      if (mae >= 15) {
        this.stuckCount = 0;
      } else if (this.lastAction && this.lastAction.action !== "wait" && mae < 2.2) {
        this.stuckCount += 1;
        stuckHint =
          (stuckHint ? stuckHint + " " : "") +
          `上一步 ${this.lastAction.action} 后画面几乎无变化（MAE=${mae}）！请更换策略，切勿重复无效点击。`;
      } else if (this.lastAction?.action === "wait") {
        this.stuckCount += 1;
        if (this.stuckCount >= 3) {
          stuckHint = "已连续 wait 多次且画面静止，请立刻采取有效动作。";
        }
      } else {
        this.stuckCount = 0;
      }

      const goal = this.getGoal().trim();
      if (!goal) {
        this.cb.onLog("warn", "任务目标为空，已暂停。");
        this.setState("PAUSED_USER");
        return;
      }

      const deadTapsSummary = Array.from(this.deadTapMap.values())
        .filter((d) => d.fails >= 2)
        .slice(0, 6)
        .map((d) => `(${d.x.toFixed(2)},${d.y.toFixed(2)})「${d.label}」无效×${d.fails}`)
        .join("；");

      let notes = this.getMechanicsNotes().trim();

      // Macro stagnation check (catches wandering loops even when Δ=45 and pixel stuckCount=0!)
      const last10 = this.recentActionKinds.slice(-10);
      const wanderingCount = last10.filter((a) => a.kind === "move_towards").length;
      const effectiveTaps = last10.filter((a) => a.kind === "tap" && a.effective).length;
      const failedTaps = last10.filter((a) => a.kind === "tap" && !a.effective).length;

      let planTrigger = "";
      if (!notes && !this.didInitialAnalysis && this.stepCount >= 3 && mae < 200) {
        planTrigger = "首次进入新游戏（云端暂无玩法攻略），建立核心玩法循环与资源理解";
        this.didInitialAnalysis = true;
      } else if (this.currentSubgoal && this.subgoalAgeSteps >= 12) {
        planTrigger = `当前阶段子目标已持续 ${this.subgoalAgeSteps} 步未结（可能已跨场景或已完成），重新核查并更新子目标`;
      } else if (this.stepsSincePlan >= 7) {
        if (failedTaps >= 2) {
          planTrigger = `近 10 步出现 ${failedTaps} 次无效点击（可能资源不足或误点非按钮图标）`;
        } else if (last10.length >= 10 && wanderingCount >= 9 && effectiveTaps === 0) {
          planTrigger = "连续 10 步仅在地图来回走位未推进交互或弹窗，疑似陷入宏观任务/资源循环";
        } else if (this.stuckCount >= 2) {
          planTrigger = `连续 ${this.stuckCount} 步卡住（MAE=${mae}）`;
        }
      }

      if (planTrigger) {
        this.stepsSincePlan = 0;
        this.subgoalAgeSteps = 0;
        this.cb.onLog("info", `[System 2 宏观反思] 触发：${planTrigger}...`);
        try {
          // Give System 2 a crisp 540x960 HD frame so it can inspect small carried items, recipe bubbles & trash bins!
          const hdCurrFrame = await prepareVlmFrame(shot.bytes, 540, 960, 0.82);
          const { plan, latencyMs } = await runSlowPlanner(cfg, {
            goalPrompt: goal,
            currentSubgoal: this.currentSubgoal,
            mechanicsNotes: notes,
            ledgerSummary: this.ledger.formatRecent(14),
            deadTapsSummary,
            reasonForPlanning: planTrigger,
            prevFrame: this.prevFrame,
            currFrame: hdCurrFrame,
          });
          if (plan.subgoal) this.currentSubgoal = plan.subgoal;
          if (plan.mechanicsNotes) notes = plan.mechanicsNotes;
          this.cb.onMemoryChange(notes, this.currentSubgoal);
          this.ledger.record("L2", `战略规划:${this.currentSubgoal}`);
          this.cb.onLog(
            "ok",
            `[System 2 ${latencyMs}ms · HD] 阶段子目标：${this.currentSubgoal}（洞察：${plan.reasoning}）`,
          );
          this.stuckCount = 0;
          this.microMoveStreak = 0;
        } catch (err) {
          this.cb.onLog("warn", `[System 2] 超时或失败，继续执行：${String(err)}`);
          this.stuckCount = 0;
        }
      }

      // 4. L2 Primary VLM Orchestrator
      if (this.state !== "RUNNING") return;
      const attachPrev = this.parseErrors === 0 && (this.stuckCount > 0 || mae < 8);
      const learnedLabels = this.skillCache
        .list()
        .map((s) => s.label)
        .slice(0, 6)
        .join(",");

      const { decision, latencyMs, reasoningChars } = await decideFastPlan(cfg, {
        goalPrompt: goal,
        subgoal: this.currentSubgoal,
        mechanicsNotes: notes,
        dynamicsSummary: this.dynamics.summary,
        ledgerSummary: this.ledger.formatRecent(8),
        learnedSkillsSummary: learnedLabels,
        deadTapsSummary,
        stuckHint,
        prevFrame: attachPrev ? this.prevFrame : null,
        currFrame,
      });

      if (this.state !== "RUNNING") return;

      this.stepCount += 1;
      this.stepsSincePlan += 1;
      if (this.currentSubgoal) this.subgoalAgeSteps += 1;
      this.parseErrors = 0;

      if (decision.subgoalDone && this.currentSubgoal) {
        this.cb.onLog("ok", `[阶段子目标达成] 已完成：${this.currentSubgoal}`);
        this.ledger.record("L2", `达成子目标:${this.currentSubgoal}`);
        this.currentSubgoal = "";
        this.subgoalAgeSteps = 0;
        this.cb.onMemoryChange(notes, "");
      }

      if (decision.memoryUpdate) {
        const merged = notes ? `${notes}；${decision.memoryUpdate}` : decision.memoryUpdate;
        this.cb.onMemoryChange(merged.slice(-160), this.currentSubgoal);
      }

      const [action, ...restActions] = decision.actions;
      this.macroQueue = restActions;

      const wps = this.resolveWaypoints(action);
      const wpTag =
        action.action === "move_towards"
          ? ` (${action.fromX?.toFixed(2)},${action.fromY?.toFixed(2)})→[${wps.map(([wx, wy]) => `${wx.toFixed(2)},${wy.toFixed(2)}`).join(";")}]`
          : action.action === "repeat_tap"
            ? `(x${action.maxTimes ?? 4})`
            : "";
      const queueTag = restActions.length > 0 ? ` [+${restActions.length}步宏]` : "";
      const thinkTag = reasoningChars > 0 ? ` | 思考${reasoningChars}字` : "";
      this.cb.onLog(
        "info",
        `[L2 ${latencyMs}ms${thinkTag} | ${(currFrame.bytesLen / 1024).toFixed(0)}KB | Δ=${mae}]: ${action.action}${wpTag}${queueTag} · ${action.reason} [${action.risk}]`,
      );

      this.updateCrosshairForAction(action, wps);
      this.prevFrame = currFrame;
      this.lastAction = action;

      // 5. High-risk interception
      if (action.risk === "high_risk") {
        this.macroQueue = [];
        this.pendingRiskAction = action;
        this.setState("CONFIRM_RISK");
        this.cb.onPendingRisk(action);
        this.cb.onLog(
          "warn",
          `拦截高危动作（${action.riskReason || action.reason}），等待人工确认。`,
        );
        return;
      }

      // 6. Execute safe action via L0
      await this.executeAction(action, currFrame, currGray);

      if (action.action === "done") {
        this.macroQueue = [];
        if (decision.subgoalDone) {
          // L2 used "done" to signal subgoal completion — keep running for the next quest!
          this.cb.onLog("info", `阶段目标已达成（${action.reason}），继续推进后续任务...`);
          this.scheduleNext(350);
          return;
        }
        this.setState("PAUSED_USER");
        this.cb.onLog("ok", `目标已完成：${action.reason}`);
        return;
      }

      const nextDelay =
        this.macroQueue.length > 0
          ? 240
          : action.action === "move_towards"
            ? 180
            : Math.min(cfg.intervalMs, 420);
      this.scheduleNext(nextDelay);
    } catch (err) {
      const msg = String(err);
      if (
        (msg.includes("未返回合法 JSON") ||
          msg.includes("AbortError") ||
          msg.includes("超时")) &&
        this.parseErrors < 2
      ) {
        this.parseErrors += 1;
        this.cb.onLog("warn", `模型响应异常（${msg}，第 ${this.parseErrors} 次），自动重试...`);
        this.scheduleNext(350);
        return;
      }
      this.cb.onLog("err", `托管循环异常：${msg}`);
      this.setState("PAUSED_USER");
    } finally {
      this.busy = false;
    }
  }

  private resolveWaypoints(action: AgentAction): Array<[number, number]> {
    if (action.waypoints && action.waypoints.length > 0) return action.waypoints;
    if (action.toX !== undefined && action.toY !== undefined) {
      return [[action.toX, action.toY]];
    }
    return [];
  }

  private updateCrosshairForAction(action: AgentAction, wps: Array<[number, number]>) {
    if (
      action.action === "move_towards" &&
      action.fromX !== undefined &&
      action.fromY !== undefined &&
      wps.length > 0
    ) {
      const lastWp = wps[wps.length - 1];
      this.cb.onCrosshair({
        x: lastWp[0],
        y: lastWp[1],
        fromX: action.fromX,
        fromY: action.fromY,
        waypoints: wps,
        risk: action.risk,
      });
    } else if (action.x !== undefined && action.y !== undefined) {
      this.cb.onCrosshair({ x: action.x, y: action.y, risk: action.risk });
    } else {
      this.cb.onCrosshair(null);
    }
  }

  private async executeAction(
    action: AgentAction,
    preFrame: PreparedFrame | null,
    preGray: Uint8Array | null,
  ) {
    const cfg = this.getConfig();
    const wps = this.resolveWaypoints(action);

    // L0 Micro-Skill: 10Hz Global Optical Flow Multi-Waypoint Walk
    if (
      action.action === "move_towards" &&
      action.fromX !== undefined &&
      action.fromY !== undefined &&
      wps.length > 0
    ) {
      if (!this.dynamics.calibrated && !this.triedAutoCalibrate) {
        try {
          await this.runCalibration();
        } catch (err) {
          this.cb.onLog("warn", `自动标定跳过：${String(err)}`);
        }
      }

      const g = await this.driver.guard();
      if (!g.ok) throw new Error(`守卫拦截：${g.reason}`);

      const servo = await runVisualServoWalk(this.driver, {
        fromX: action.fromX,
        fromY: action.fromY,
        waypoints: wps,
        dynamics: this.dynamics,
        shouldAbort: () => this.state !== "RUNNING",
        onTrackUpdate: ([px, py], remaining) => {
          if (remaining.length > 0) {
            const last = remaining[remaining.length - 1];
            this.cb.onCrosshair({
              x: last[0],
              y: last[1],
              fromX: px,
              fromY: py,
              waypoints: remaining,
              risk: "safe",
            });
          }
        },
      });

      // Only update online velocity EMA on long unobstructed moves (avoid startup-lag bias from short nudges)
      if (servo.totalMovedPx > 140 && servo.durationMs > 700) {
        const activeSec = Math.max(0.4, (servo.durationMs - this.dynamics.startupLagMs) / 1000);
        const obs = servo.totalMovedPx / activeSec;
        const clamped = Math.max(120, Math.min(550, obs));
        this.dynamics.speedX = Math.round(this.dynamics.speedX * 0.75 + clamped * 0.25);
        this.dynamics.speedY = Math.round(this.dynamics.speedY * 0.75 + clamped * 0.25);
        if (!this.dynamics.calibrated && servo.totalMovedPx > 160) {
          this.dynamics.calibrated = true;
          this.dynamics.cameraFollowsPlayer = true;
          this.dynamics.summary = `在线自标定：镜头跟随地图，移速≈${this.dynamics.speedX}px/s`;
          this.cb.onDynamicsChange?.(this.dynamics);
        }
      }

      if (servo.stopReason === "wall_blocked") {
        this.lastBlockedHint = `刚才往${servo.blockedAngleDesc ?? "前方"}推进时撞墙（wall_blocked），请改用 waypoints 大幅绕开！`;
      }

      if (servo.totalMovedPx < 95) {
        this.microMoveStreak += 1;
        if (this.microMoveStreak >= 4) {
          this.stuckCount += 1;
          this.lastBlockedHint =
            `警告：已连续 ${this.microMoveStreak} 次在原地小范围来回微调（<95px）仍未推进！请立刻停止左右来回微调：1) 检查是否被桌子/障碍隔开，需用大跨度 waypoints（偏移>0.20）绕到另一侧光圈；2) 检查是否已在触发圈内只需 wait 等进度条；3) 或尝试点击界面上的引导/任务入口。`;
        }
      } else {
        this.microMoveStreak = 0;
      }

      const moveText = `光流走位(${servo.waypointsCompleted}/${servo.totalWaypoints}点,${servo.totalMovedPx}px,${servo.stopReason})`;
      this.ledger.record("L0", moveText);
      this.cb.onLog(
        servo.stopReason === "wall_blocked" ? "warn" : "ok",
        `[L0 光流伺服] 实移=${servo.totalMovedPx}px · 过点=${servo.waypointsCompleted}/${servo.totalWaypoints} · ticks=${servo.ticks} · ${servo.durationMs}ms (${servo.stopReason}${servo.blockedAngleDesc ? ":" + servo.blockedAngleDesc : ""}, topFocus=${g.topFocusedDisplayId})`,
      );
      return;
    }

    // L0 Micro-Skill: Repeat Tap until button disappears or scene changes
    if (action.action === "repeat_tap" && action.x !== undefined && action.y !== undefined) {
      const maxTimes = Math.max(2, Math.min(8, Math.round(action.maxTimes ?? 4)));
      let count = 0;
      let prevG = preGray;
      for (let i = 1; i <= maxTimes; i++) {
        if (this.state !== "RUNNING") break;
        await this.driver.tap(action.x, action.y);
        count++;
        await workerSleep(320);
        const curShot = this.driver.getLastShot();
        if (curShot && prevG) {
          const cg = await jpegToGray(curShot.bytes);
          const btnDiff = VisualSkillCache.regionMae(prevG, cg, action.x, action.y);
          prevG = cg;
          if (btnDiff > 28) break; // Button disappeared / disabled
        }
      }
      this.ledger.record("L0", `连点(${action.x.toFixed(2)},${action.y.toFixed(2)})×${count}:${action.reason}`);
      this.cb.onLog("ok", `[L0 连点微技能] 点击 (${action.x.toFixed(2)}, ${action.y.toFixed(2)}) × ${count} 次 (${action.reason})`);
      return;
    }

    // Standard Tap + L0 Dialogue Fast-Reflex + L1 Auto-Learning!
    if (action.action === "tap" && action.x !== undefined && action.y !== undefined) {
      this.microMoveStreak = 0;
      const res = await this.driver.tap(action.x, action.y);
      this.ledger.record(
        "L2",
        `点击(${action.x.toFixed(2)},${action.y.toFixed(2)}):${action.reason}`,
      );
      this.cb.onLog(
        "ok",
        `已点击 (${action.x.toFixed(2)}, ${action.y.toFixed(2)}) · ${res.ms}ms · topFocus=${res.guard.topFocusedDisplayId}`,
      );

      // L0 Dialogue Fast-Reflex (clear consecutive story lines locally!)
      const isDialogueTap =
        action.y >= 0.78 && /继续|对话|对白|剧情|加速|点击/.test(action.reason);
      if (isDialogueTap) {
        let burstCount = 0;
        let prevShot = this.driver.getLastShot();
        for (let burst = 1; burst <= 5; burst++) {
          if (this.state !== "RUNNING") break;
          await workerSleep(380);
          const curShot = this.driver.getLastShot();
          if (!curShot || (prevShot && curShot.seq === prevShot.seq)) break;
          const gray = await jpegToGray(curShot.bytes);
          if (!hasBrightBottomDialogue(gray)) break;
          const r2 = await this.driver.tap(action.x, action.y);
          prevShot = curShot;
          burstCount++;
          this.cb.onLog(
            "ok",
            `[L0 对话快反射 #${burst}] 毫秒连点 (${action.x.toFixed(2)}, ${action.y.toFixed(2)}) · ${r2.ms}ms（跳过 VLM）`,
          );
        }
        if (burstCount > 0) {
          this.ledger.record("L0", `快反射连清 ${burstCount} 句对话`);
        }
      }

      // L1 Auto-Learning: if safe UI button & verified effective -> cache template!
      // Exclude WeChat top-right capsule/status bar and transient tutorial/menu actions!
      const inWeChatCapsuleZone = action.y < 0.06 || (action.y < 0.11 && action.x > 0.62);
      const shouldTryLearn =
        cfg.enableSkillCache &&
        action.risk === "safe" &&
        preGray &&
        preFrame &&
        !isDialogueTap &&
        !inWeChatCapsuleZone &&
        !NON_CACHEABLE_HINT.test(action.reason) &&
        (action.cacheable === true || CACHEABLE_UI_HINT.test(action.reason));

      if (shouldTryLearn) {
        await workerSleep(450);
        const afterShot = this.driver.getLastShot();
        if (afterShot) {
          const af = await prepareVlmFrame(afterShot.bytes);
          const afterGray = await jpegToGray(afterShot.bytes);
          const verifyMae = frameDiffMae(preFrame.lumaGrid, af.lumaGrid);
          const localBtnDiff = VisualSkillCache.regionMae(
            preGray,
            afterGray,
            action.x,
            action.y,
          );
          // Require BOTH global transition AND local button disappearance so persistent HUD banners
          // (like top quest bars that only pan the camera) are NEVER falsely cached!
          if (verifyMae >= 10 && localBtnDiff >= 18) {
            const learned = this.skillCache.learn(
              preGray,
              action.x,
              action.y,
              action.reason,
            );
            if (learned) {
              this.cb.onSkillsChange?.(this.skillCache.list());
              this.cb.onLog(
                "info",
                `[L1 自动学会按钮] 「${learned.label}」(${action.x.toFixed(2)}, ${action.y.toFixed(2)})，下次出现将 5ms 直接点击！`,
              );
            }
          }
        }
      }
    } else if (action.action === "joystick_move" && action.direction) {
      const dur = action.durationMs ?? 900;
      const res = await this.driver.joystickMove(action.direction, dur);
      this.ledger.record("L0", `摇杆(${action.direction},${dur}ms)`);
      this.cb.onLog(
        "ok",
        `摇杆移动 ${action.direction} (${dur}ms) · topFocus=${res.guard.topFocusedDisplayId}`,
      );
    } else if (
      action.action === "long_press" &&
      action.x !== undefined &&
      action.y !== undefined
    ) {
      const dur = action.durationMs ?? 800;
      const res = await this.driver.longPress(action.x, action.y, dur);
      this.ledger.record("L0", `长按(${action.x.toFixed(2)},${action.y.toFixed(2)},${dur}ms)`);
      this.cb.onLog(
        "ok",
        `已长按 ${dur}ms (${action.x.toFixed(2)}, ${action.y.toFixed(2)}) · topFocus=${res.guard.topFocusedDisplayId}`,
      );
    } else if (action.action === "swipe") {
      if (
        action.x === undefined ||
        action.y === undefined ||
        action.x2 === undefined ||
        action.y2 === undefined
      ) {
        this.cb.onLog("warn", `跳过不完整的 swipe（缺少起点或终点坐标）：${action.reason}`);
        this.lastBlockedHint = "上一步 swipe 缺少 x/y/x2/y2 四个坐标被跳过，若需拖动必须完整提供 x,y,x2,y2！";
        return;
      }
      const dur = action.durationMs ?? 420;
      const res = await this.driver.swipe(
        action.x,
        action.y,
        action.x2,
        action.y2,
        dur,
      );
      this.ledger.record("L0", `滑动(${dur}ms):${action.reason}`);
      this.cb.onLog(
        "ok",
        `已滑动/拖动 ${dur}ms (${action.x.toFixed(2)},${action.y.toFixed(2)}→${action.x2.toFixed(2)},${action.y2.toFixed(2)}) · topFocus=${res.guard.topFocusedDisplayId}`,
      );
    } else if (action.action === "wait") {
      this.ledger.record("L0", `等待:${action.reason}`);
      const baseShot = this.driver.getLastShot();
      const baseFrame = baseShot ? await prepareVlmFrame(baseShot.bytes) : null;
      const waitEnd = performance.now() + 2600;
      while (performance.now() < waitEnd && this.state === "RUNNING") {
        await workerSleep(350);
        const cur = this.driver.getLastShot();
        if (baseFrame && cur && cur.seq !== baseShot?.seq) {
          const cf = await prepareVlmFrame(cur.bytes);
          if (frameDiffMae(baseFrame.lumaGrid, cf.lumaGrid) >= 18) {
            this.cb.onLog("info", "[L0 智能等待] 检测到读条/过场切换，提前进入下一步。");
            break;
          }
        }
      }
    }
  }
}
