export type DriverState =
  | "DISCONNECTED"
  | "CONNECTED"
  | "VD_READY"
  | "GAME_BOUND"
  | "PAUSED_LOCKED"
  | "ERROR";

export type AgentState =
  | "IDLE"
  | "RUNNING"
  | "PAUSED_USER"
  | "PAUSED_LOCKED"
  | "CONFIRM_RISK";

export interface DeviceInfo {
  serial: string;
  model: string;
  sdk: string;
  name: string;
}

export interface MovableTask {
  taskId: number;
  pkg: string;
  activity: string;
  isWeChatMiniGame: boolean;
  gameId: string;
  gameTitle: string;
  label: string;
}

export interface GuardReport {
  ok: boolean;
  reason?: string;
  topFocusedDisplayId: string;
  inputRestricted: boolean;
  vdPowerOn: boolean;
  taskOnVd: boolean;
  targetFocusedOnVd: boolean;
}

export interface ShotResult {
  seq: number;
  frame: number;
  ts: number;
  bytes: Uint8Array;
  capturedAt: number;
}

export type ModelProvider = "openai_compatible" | "gemini";

export interface ModelConfig {
  provider: ModelProvider;
  baseUrl: string;
  apiKey: string;
  /** System 1 / L2 Primary VLM */
  model: string;
  /** System 2: Optional slow strategic planner on stuck */
  plannerModel: string;
  intervalMs: number;
  /** Optional: pass enable_thinking:false on Qwen/GLM/DeepSeek (faster, may lower spatial accuracy) */
  disableThinking: boolean;
  /** Enable L1 runtime visual template skill cache */
  enableSkillCache: boolean;
}

export type JoystickDirection =
  | "up"
  | "down"
  | "left"
  | "right"
  | "up-left"
  | "up-right"
  | "down-left"
  | "down-right";

export interface DynamicsModel {
  calibrated: boolean;
  cameraFollowsPlayer: boolean;
  speedX: number; // px/sec on 720x1280
  speedY: number; // px/sec on 720x1280
  startupLagMs: number;
  summary: string;
}

export interface AgentAction {
  action:
    | "tap"
    | "repeat_tap"
    | "long_press"
    | "swipe"
    | "move_towards"
    | "joystick_move"
    | "wait"
    | "done";
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  /** For repeat_tap */
  maxTimes?: number;
  /** For move_towards: current player position (fromX, fromY) -> target or polyline waypoints */
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  waypoints?: Array<[number, number]>;
  direction?: JoystickDirection;
  durationMs?: number;
  reason: string;
  risk: "safe" | "high_risk";
  riskReason?: string;
  /** Whether this safe UI button can be learned into L1 Visual Skill Cache */
  cacheable?: boolean;
  /** Optional incremental note about learned game mechanics */
  memoryUpdate?: string;
}

export interface VlmDecision {
  actions: AgentAction[];
  memoryUpdate?: string;
  subgoalDone?: boolean;
}

export interface PlannerOutput {
  subgoal: string;
  mechanicsNotes: string;
  reasoning: string;
}

export interface VisualSkillSummary {
  id: string;
  label: string;
  x: number;
  y: number;
  hits: number;
  lastScore?: number;
  fromCloud?: boolean;
  verifiedCount?: number;
}

export interface SerializedVisualSkill {
  id: string;
  label: string;
  x: number;
  y: number;
  mean: number;
  std: number;
  patchB64: string;
  hits: number;
  verifiedCount?: number;
}

export interface GameSkillPack {
  schemaVersion: 1;
  gameId: string;
  gameTitle: string;
  pkg: string;
  contributors: number;
  updatedAt: string;
  dynamics: DynamicsModel | null;
  mechanicsNotes: string;
  visualSkills: SerializedVisualSkill[];
}

export interface SkillPackSummary {
  gameId: string;
  gameTitle: string;
  pkg: string;
  skillCount: number;
  hasDynamics: boolean;
  contributors: number;
  updatedAt: string;
}

export interface LogEntry {
  time: string;
  level: "info" | "ok" | "warn" | "err";
  text: string;
}
