import type {
  AgentAction,
  JoystickDirection,
  ModelConfig,
  PlannerOutput,
  VlmDecision,
} from "../types";
import { workerClearTimeout, workerSetTimeout } from "../utils/worker_timer";
import type { PreparedFrame } from "./image_prep";
import { SYSTEM1_FAST_PROMPT, SYSTEM2_PLANNER_PROMPT } from "./prompts";

const VALID_DIRS = new Set<JoystickDirection>([
  "up",
  "down",
  "left",
  "right",
  "up-left",
  "up-right",
  "down-left",
  "down-right",
]);

/** Fast balanced-brace extractor for streaming JSON early-stop. */
function tryExtractCompleteJson(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\" && inStr) {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (!inStr) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            JSON.parse(candidate);
            return candidate;
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

function extractJsonObject(rawText: string): Record<string, unknown> {
  const complete = tryExtractCompleteJson(rawText);
  if (complete) return JSON.parse(complete) as Record<string, unknown>;
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`模型未返回合法 JSON：${rawText.slice(0, 140)}`);
  }
  return JSON.parse(match[0]) as Record<string, unknown>;
}

function parseSingleAction(obj: Record<string, unknown>): AgentAction {
  const act = obj.action;
  if (
    act !== "tap" &&
    act !== "repeat_tap" &&
    act !== "long_press" &&
    act !== "swipe" &&
    act !== "move_towards" &&
    act !== "joystick_move" &&
    act !== "wait" &&
    act !== "done"
  ) {
    throw new Error(`非法 action: ${String(act)}`);
  }
  const dir =
    typeof obj.direction === "string" &&
    VALID_DIRS.has(obj.direction as JoystickDirection)
      ? (obj.direction as JoystickDirection)
      : undefined;

  let waypoints: Array<[number, number]> | undefined;
  if (Array.isArray(obj.waypoints)) {
    const parsed = obj.waypoints
      .filter(
        (p): p is [number, number] =>
          Array.isArray(p) &&
          p.length >= 2 &&
          typeof p[0] === "number" &&
          typeof p[1] === "number",
      )
      .map(([wx, wy]): [number, number] => [wx, wy]);
    if (parsed.length > 0) waypoints = parsed.slice(0, 4);
  }

  const risk = obj.risk === "high_risk" ? "high_risk" : "safe";
  return {
    action: act,
    x: typeof obj.x === "number" ? obj.x : undefined,
    y: typeof obj.y === "number" ? obj.y : undefined,
    x2: typeof obj.x2 === "number" ? obj.x2 : undefined,
    y2: typeof obj.y2 === "number" ? obj.y2 : undefined,
    maxTimes: typeof obj.maxTimes === "number" ? obj.maxTimes : undefined,
    fromX: typeof obj.fromX === "number" ? obj.fromX : undefined,
    fromY: typeof obj.fromY === "number" ? obj.fromY : undefined,
    toX: typeof obj.toX === "number" ? obj.toX : undefined,
    toY: typeof obj.toY === "number" ? obj.toY : undefined,
    waypoints,
    direction: dir,
    durationMs: typeof obj.durationMs === "number" ? obj.durationMs : undefined,
    reason: String(obj.reason || "无说明"),
    risk,
    riskReason: obj.riskReason ? String(obj.riskReason) : undefined,
    cacheable: risk === "safe" && obj.cacheable === true,
    memoryUpdate:
      typeof obj.memoryUpdate === "string" && obj.memoryUpdate.trim()
        ? obj.memoryUpdate.trim()
        : undefined,
  };
}

function parseDecisionJson(rawText: string): VlmDecision {
  const obj = extractJsonObject(rawText);
  const memoryUpdate =
    typeof obj.memoryUpdate === "string" && obj.memoryUpdate.trim()
      ? obj.memoryUpdate.trim()
      : undefined;
  const subgoalDone = obj.subgoalDone === true;

  if (Array.isArray(obj.actions) && obj.actions.length > 0) {
    const actions = obj.actions
      .slice(0, 3)
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      .map(parseSingleAction);
    if (actions.length === 0) {
      throw new Error("模型返回了空的 actions 列表");
    }
    return {
      actions,
      memoryUpdate: memoryUpdate || actions[0].memoryUpdate,
      subgoalDone,
    };
  }

  const single = parseSingleAction(obj);
  return {
    actions: [single],
    memoryUpdate: memoryUpdate || single.memoryUpdate,
    subgoalDone,
  };
}

const corsProxyOrigins = new Set<string>();

async function postJsonWithCorsFallback(
  url: string,
  headers: Record<string, string>,
  payload: unknown,
  timeoutMs = 20000,
): Promise<{ resp: Response; ctrl: AbortController; clear: () => void }> {
  const body = JSON.stringify(payload);
  const ctrl = new AbortController();
  const timer = workerSetTimeout(
    () => ctrl.abort(new Error(`模型请求超时 (>${Math.round(timeoutMs / 1000)}s)`)),
    timeoutMs,
  );
  const clear = () => workerClearTimeout(timer);

  let origin = "";
  try {
    origin = new URL(url).origin;
  } catch {
    origin = "";
  }

  const viaProxy = () =>
    fetch("/_llm_proxy", {
      method: "POST",
      headers: { ...headers, "x-target-url": url },
      body,
      signal: ctrl.signal,
    });

  try {
    if (origin && corsProxyOrigins.has(origin)) {
      const resp = await viaProxy();
      return { resp, ctrl, clear };
    }
    try {
      const resp = await fetch(url, { method: "POST", headers, body, signal: ctrl.signal });
      return { resp, ctrl, clear };
    } catch (err) {
      if (err instanceof TypeError && !ctrl.signal.aborted) {
        if (origin) corsProxyOrigins.add(origin);
        const resp = await viaProxy();
        return { resp, ctrl, clear };
      }
      clear();
      if (ctrl.signal.aborted) {
        throw new Error(`模型请求超时 (>${Math.round(timeoutMs / 1000)}s, 尚未收到响应头/上游排队)`);
      }
      throw err;
    }
  } catch (err) {
    clear();
    if (ctrl.signal.aborted) {
      throw new Error(`模型请求超时 (>${Math.round(timeoutMs / 1000)}s, 尚未收到响应头/上游排队)`);
    }
    throw err;
  }
}

/** Stream OpenAI SSE response and stop immediately once a complete JSON object `{...}` is received! */
async function readOpenAiStreamWithEarlyStop(
  resp: Response,
  ctrl: AbortController,
  timeoutMs: number,
): Promise<{ text: string; reasoningChars: number }> {
  const ct = (resp.headers.get("content-type") || "").toLowerCase();
  if (!resp.body || !ct.includes("text/event-stream")) {
    const data = (await resp.json()) as {
      choices?: Array<{
        finish_reason?: string;
        message?: { content?: string | null; reasoning_content?: string | null };
      }>;
    };
    const msg = data.choices?.[0]?.message;
    const reasoningChars = (msg?.reasoning_content ?? "").length;
    const text = (msg?.content ?? "").trim() || (msg?.reasoning_content ?? "").trim();
    if (!text) {
      throw new Error(
        `模型返回空内容 (finish_reason=${data.choices?.[0]?.finish_reason ?? ""})`,
      );
    }
    return { text, reasoningChars };
  }

  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let sseBuf = "";
  let contentAcc = "";
  let reasoningAcc = "";
  let chunksGot = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunksGot++;
      sseBuf += dec.decode(value, { stream: true });
      const lines = sseBuf.split(/\r?\n/);
      sseBuf = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const obj = JSON.parse(payload) as {
            choices?: Array<{
              delta?: { content?: string | null; reasoning_content?: string | null };
            }>;
          };
          const d = obj.choices?.[0]?.delta;
          if (d?.content) {
            contentAcc += d.content;
            const early = tryExtractCompleteJson(contentAcc);
            if (early) {
              ctrl.abort();
              return { text: early, reasoningChars: reasoningAcc.length };
            }
          } else if (d?.reasoning_content) {
            reasoningAcc += d.reasoning_content;
          }
        } catch {
          // ignore partial SSE JSON
        }
      }
    }
  } catch (err) {
    const early = tryExtractCompleteJson(contentAcc);
    if (early) return { text: early, reasoningChars: reasoningAcc.length };
    if (ctrl.signal.aborted) {
      const sec = Math.round(timeoutMs / 1000);
      if (reasoningAcc.length > 0 || contentAcc.length > 0) {
        throw new Error(
          `模型请求超时 (>${sec}s, 已收到思考${reasoningAcc.length}字/正文${contentAcc.length}字)`,
        );
      }
      throw new Error(
        `模型请求超时 (>${sec}s, 首包未返回/chunks=${chunksGot})`,
      );
    }
    throw err;
  } finally {
    reader.releaseLock();
  }

  return {
    text: contentAcc.trim() || reasoningAcc.trim(),
    reasoningChars: reasoningAcc.length,
  };
}

function extractGeminiTextFromBody(rawBody: string): string {
  const trimmed = rawBody.trim();
  if (trimmed.startsWith("data:")) {
    let out = "";
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s.startsWith("data:")) continue;
      const jsonStr = s.slice(5).trim();
      if (!jsonStr || jsonStr === "[DONE]") continue;
      try {
        const obj = JSON.parse(jsonStr) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        for (const p of obj.candidates?.[0]?.content?.parts ?? []) {
          if (p.text) out += p.text;
        }
      } catch {
        // ignore
      }
    }
    return out;
  }
  const parsed = JSON.parse(trimmed) as
    | Array<{ candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }>
    | { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  const items = Array.isArray(parsed) ? parsed : [parsed];
  let out = "";
  for (const item of items) {
    for (const p of item.candidates?.[0]?.content?.parts ?? []) {
      if (p.text) out += p.text;
    }
  }
  return out;
}

let geminiThinkingUnsupported = false;
const openAiExtraParamUnsupported = new Set<string>();

async function callVlmRaw(
  cfg: ModelConfig,
  modelOverride: string,
  systemPrompt: string,
  userText: string,
  frames: PreparedFrame[],
  timeoutMs = 20000,
  isFastSystem1 = true,
): Promise<{ text: string; latencyMs: number; reasoningChars: number }> {
  if (!cfg.apiKey.trim()) {
    throw new Error("请先在「模型配置」中填写个人 API Key");
  }
  const model = modelOverride.trim() || cfg.model.trim();
  const t0 = performance.now();

  if (cfg.provider === "gemini") {
    const base = (
      cfg.baseUrl.trim() || "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
    const isGoogleOfficial = base.includes("googleapis.com");
    const url = isGoogleOfficial
      ? `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.apiKey.trim())}`
      : `${base}/${encodeURIComponent(model)}:streamGenerateContent`;

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (!isGoogleOfficial) {
      headers.Authorization = `Bearer ${cfg.apiKey.trim()}`;
    }

    const parts: Array<Record<string, unknown>> = [{ text: userText }];
    for (const f of frames) {
      parts.push({ inlineData: { mimeType: "image/jpeg", data: f.base64Jpeg } });
    }

    const buildBody = (withThinkingCap: boolean) => ({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        ...(withThinkingCap ? { thinkingConfig: { thinkingBudget: 256 } } : {}),
      },
    });

    const tryCap = isFastSystem1 && cfg.disableThinking && !geminiThinkingUnsupported;
    let req = await postJsonWithCorsFallback(url, headers, buildBody(tryCap), timeoutMs);
    try {
      if (!req.resp.ok && tryCap && req.resp.status === 400) {
        req.clear();
        geminiThinkingUnsupported = true;
        req = await postJsonWithCorsFallback(url, headers, buildBody(false), timeoutMs);
      }
      if (!req.resp.ok) {
        const errText = await req.resp.text();
        throw new Error(`Gemini API ${req.resp.status}: ${errText.slice(0, 220)}`);
      }
      const rawBody = await req.resp.text();
      return {
        text: extractGeminiTextFromBody(rawBody),
        latencyMs: Math.round(performance.now() - t0),
        reasoningChars: 0,
      };
    } finally {
      req.clear();
    }
  }

  // OpenAI-compatible with SSE streaming + JSON early-stop + 4096 token ceiling (prevents reasoning truncation!)
  const base = (
    cfg.baseUrl.trim() || "https://openrouter.ai/api/v1"
  ).replace(/\/+$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;

  const content: Array<Record<string, unknown>> = [{ type: "text", text: userText }];
  for (const f of frames) {
    content.push({
      type: "image_url",
      image_url: {
        url: `data:image/jpeg;base64,${f.base64Jpeg}`,
        detail: "low",
      },
    });
  }

  const tokenLimitField = /^gpt-[56]/i.test(model)
    ? { max_completion_tokens: 4096 }
    : { max_tokens: 4096 };

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${cfg.apiKey.trim()}`,
  };

  const getExtraThinkParams = (): Record<string, unknown> => {
    if (!isFastSystem1 || openAiExtraParamUnsupported.has(model)) return {};
    if (cfg.disableThinking && /qwen|glm|deepseek/i.test(model)) {
      return { enable_thinking: false };
    }
    // Bounded light thinking: keeps spatial accuracy while preventing 2000-char thinking timeouts!
    if (/^qwen/i.test(model)) {
      return { thinking_budget: 200 };
    }
    if (/^gpt-[56]/i.test(model)) {
      return { reasoning_effort: "low" };
    }
    return {};
  };

  const extraParams = getExtraThinkParams();
  const hasExtraParams = Object.keys(extraParams).length > 0;

  const buildPayload = (includeExtra: boolean) => ({
    model,
    temperature: 0.1,
    stream: true,
    ...tokenLimitField,
    ...(includeExtra ? extraParams : {}),
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content },
    ],
  });

  let req = await postJsonWithCorsFallback(url, headers, buildPayload(hasExtraParams), timeoutMs);
  try {
    if (!req.resp.ok && hasExtraParams && req.resp.status === 400) {
      req.clear();
      openAiExtraParamUnsupported.add(model);
      req = await postJsonWithCorsFallback(url, headers, buildPayload(false), timeoutMs);
    }
    if (!req.resp.ok) {
      const errText = await req.resp.text();
      throw new Error(`Model API ${req.resp.status}: ${errText.slice(0, 220)}`);
    }
    const { text, reasoningChars } = await readOpenAiStreamWithEarlyStop(
      req.resp,
      req.ctrl,
      timeoutMs,
    );
    return {
      text,
      latencyMs: Math.round(performance.now() - t0),
      reasoningChars,
    };
  } finally {
    req.clear();
  }
}

export async function decideFastPlan(
  cfg: ModelConfig,
  params: {
    goalPrompt: string;
    subgoal: string;
    mechanicsNotes: string;
    dynamicsSummary: string;
    ledgerSummary: string;
    learnedSkillsSummary: string;
    deadTapsSummary?: string;
    stuckHint: string;
    prevFrame: PreparedFrame | null;
    currFrame: PreparedFrame;
  },
): Promise<{ decision: VlmDecision; latencyMs: number; reasoningChars: number }> {
  const frames = params.prevFrame
    ? [params.prevFrame, params.currFrame]
    : [params.currFrame];

  const userText = [
    `目标:${params.goalPrompt}`,
    params.subgoal ? `【当前必须优先执行的子目标】:${params.subgoal}` : "",
    `动力学:${params.dynamicsSummary}`,
    params.mechanicsNotes ? `游戏玩法攻略:${params.mechanicsNotes}` : "",
    params.learnedSkillsSummary ? `L1已学按钮:${params.learnedSkillsSummary}` : "",
    params.deadTapsSummary ? `本局无效点击黑名单(严禁再点):${params.deadTapsSummary}` : "",
    `统一账本(L0/L1/L2):${params.ledgerSummary}`,
    params.stuckHint ? `纠错:${params.stuckHint}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const { text, latencyMs, reasoningChars } = await callVlmRaw(
    cfg,
    cfg.model,
    SYSTEM1_FAST_PROMPT,
    userText,
    frames,
    20000,
    true,
  );
  return { decision: parseDecisionJson(text), latencyMs, reasoningChars };
}

export async function runSlowPlanner(
  cfg: ModelConfig,
  params: {
    goalPrompt: string;
    currentSubgoal: string;
    mechanicsNotes: string;
    ledgerSummary: string;
    deadTapsSummary: string;
    reasonForPlanning: string;
    prevFrame: PreparedFrame | null;
    currFrame: PreparedFrame;
  },
): Promise<{ plan: PlannerOutput; latencyMs: number }> {
  const plannerModel = cfg.plannerModel.trim() || cfg.model.trim();
  const frames = params.prevFrame
    ? [params.prevFrame, params.currFrame]
    : [params.currFrame];

  const userText = [
    `触发原因:${params.reasonForPlanning}`,
    `总目标:${params.goalPrompt}`,
    params.currentSubgoal ? `上一阶段子目标:${params.currentSubgoal}` : "",
    `当前已记录玩法攻略:${params.mechanicsNotes || "暂无（请根据画面首次总结核心玩法与资源循环）"}`,
    params.deadTapsSummary ? `已验证无效的点击位置:${params.deadTapsSummary}` : "",
    `最近完整行动账本:${params.ledgerSummary}`,
  ]
    .filter(Boolean)
    .join("\n");

  const { text, latencyMs } = await callVlmRaw(
    cfg,
    plannerModel,
    SYSTEM2_PLANNER_PROMPT,
    userText,
    frames,
    32000,
    false,
  );
  const obj = extractJsonObject(text);
  return {
    plan: {
      subgoal: String(obj.subgoal || ""),
      mechanicsNotes: String(obj.mechanicsNotes || params.mechanicsNotes),
      reasoning: String(obj.reasoning || ""),
    },
    latencyMs,
  };
}
