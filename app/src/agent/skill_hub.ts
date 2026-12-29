import type {
  DynamicsModel,
  GameSkillPack,
  SerializedVisualSkill,
  SkillPackSummary,
} from "../types";

const LOCAL_PREFIX = "game_copilot_skillpack_v1:";

export function makeGameId(pkg: string, isWeChatMiniGame: boolean, title: string): string {
  const cleanTitle = title.trim();
  if (isWeChatMiniGame) {
    return cleanTitle ? `wx:${cleanTitle}` : "wx:wechat_minigame";
  }
  return `apk:${pkg}`;
}

export function loadLocalSkillPack(gameId: string): GameSkillPack | null {
  try {
    const raw = localStorage.getItem(LOCAL_PREFIX + gameId);
    if (!raw) return null;
    return JSON.parse(raw) as GameSkillPack;
  } catch {
    return null;
  }
}

export function saveLocalSkillPack(pack: GameSkillPack): void {
  try {
    localStorage.setItem(LOCAL_PREFIX + pack.gameId, JSON.stringify(pack));
  } catch {
    // ignore quota errors
  }
}

export async function listCloudSkillPacks(): Promise<SkillPackSummary[]> {
  try {
    const resp = await fetch("/api/skills", { cache: "no-store" });
    if (!resp.ok) return [];
    const data = (await resp.json()) as { packs?: SkillPackSummary[] };
    return Array.isArray(data.packs) ? data.packs : [];
  } catch {
    return [];
  }
}

export async function fetchCloudSkillPack(
  gameId: string,
): Promise<GameSkillPack | null> {
  try {
    const resp = await fetch(`/api/skills/${encodeURIComponent(gameId)}`, {
      cache: "no-store",
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { pack?: GameSkillPack };
    if (data.pack) {
      saveLocalSkillPack(data.pack);
      return data.pack;
    }
    return null;
  } catch {
    return null;
  }
}

export async function contributeSkillPack(params: {
  gameId: string;
  gameTitle: string;
  pkg: string;
  dynamics: DynamicsModel | null;
  mechanicsNotes: string;
  visualSkills: SerializedVisualSkill[];
}): Promise<{ pack: GameSkillPack; syncedCloud: boolean }> {
  const localPack: GameSkillPack = {
    schemaVersion: 1,
    gameId: params.gameId,
    gameTitle: params.gameTitle,
    pkg: params.pkg,
    contributors: 1,
    updatedAt: new Date().toISOString(),
    dynamics: params.dynamics?.calibrated ? params.dynamics : null,
    mechanicsNotes: params.mechanicsNotes.trim(),
    visualSkills: params.visualSkills,
  };
  saveLocalSkillPack(localPack);

  try {
    const resp = await fetch(
      `/api/skills/${encodeURIComponent(params.gameId)}/contribute`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(localPack),
      },
    );
    if (resp.ok) {
      const data = (await resp.json()) as { pack?: GameSkillPack };
      if (data.pack) {
        saveLocalSkillPack(data.pack);
        return { pack: data.pack, syncedCloud: true };
      }
    }
  } catch {
    // offline fallback already saved locally
  }
  return { pack: localPack, syncedCloud: false };
}

export async function reportStaleCloudSkill(
  gameId: string,
  skillId: string,
): Promise<void> {
  if (!gameId || !skillId) return;
  try {
    await fetch(`/api/skills/${encodeURIComponent(gameId)}/evict`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ skillId }),
    });
  } catch {
    // best effort
  }
}
