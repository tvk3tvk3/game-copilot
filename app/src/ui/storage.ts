import type { ModelConfig } from "../types";

const STORAGE_KEY = "game_copilot_byok_config_v3";

export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  provider: "openai_compatible",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "",
  plannerModel: "",
  intervalMs: 600,
  disableThinking: false,
  enableSkillCache: true,
};

export function loadModelConfig(): ModelConfig {
  try {
    const raw =
      localStorage.getItem(STORAGE_KEY) ||
      localStorage.getItem("game_copilot_byok_config_v2") ||
      localStorage.getItem("game_copilot_byok_config_v1");
    if (!raw) return { ...DEFAULT_MODEL_CONFIG };
    const parsed = JSON.parse(raw) as Partial<ModelConfig>;
    return {
      provider:
        parsed.provider === "gemini" ? "gemini" : "openai_compatible",
      baseUrl:
        typeof parsed.baseUrl === "string"
          ? parsed.baseUrl
          : DEFAULT_MODEL_CONFIG.baseUrl,
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
      model:
        typeof parsed.model === "string"
          ? parsed.model
          : DEFAULT_MODEL_CONFIG.model,
      plannerModel:
        typeof parsed.plannerModel === "string" ? parsed.plannerModel : "",
      intervalMs:
        typeof parsed.intervalMs === "number" && parsed.intervalMs >= 250
          ? parsed.intervalMs
          : DEFAULT_MODEL_CONFIG.intervalMs,
      disableThinking: parsed.disableThinking === true,
      enableSkillCache: parsed.enableSkillCache !== false,
    };
  } catch {
    return { ...DEFAULT_MODEL_CONFIG };
  }
}

export function saveModelConfig(cfg: ModelConfig): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
}
