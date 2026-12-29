import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "data/skills");

const HIGH_RISK_LABEL_RE =
  /充值|付费|购买|支付|元宝|钻石|点券|抽卡|十连|首充|月卡|礼包|退出登录|注销/;

function ensureDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function safeFileKey(gameId) {
  const clean = String(gameId || "")
    .trim()
    .slice(0, 120);
  if (!clean) return "";
  return Buffer.from(clean, "utf8").toString("base64url");
}

function filePathFor(gameId) {
  const key = safeFileKey(gameId);
  if (!key) return null;
  return path.join(DATA_DIR, `${key}.json`);
}

function readPack(gameId) {
  const fp = filePathFor(gameId);
  if (!fp || !fs.existsSync(fp)) return null;
  try {
    return JSON.parse(fs.readFileSync(fp, "utf8"));
  } catch {
    return null;
  }
}

function writePack(pack) {
  ensureDir();
  const fp = filePathFor(pack.gameId);
  if (!fp) throw new Error("Invalid gameId");
  fs.writeFileSync(fp, JSON.stringify(pack, null, 2), "utf8");
}

function listPacks() {
  ensureDir();
  const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith(".json"));
  const out = [];
  for (const f of files) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), "utf8"));
      out.push({
        gameId: p.gameId,
        gameTitle: p.gameTitle,
        pkg: p.pkg || "",
        skillCount: Array.isArray(p.visualSkills) ? p.visualSkills.length : 0,
        hasDynamics: Boolean(p.dynamics?.calibrated),
        contributors: p.contributors || 1,
        updatedAt: p.updatedAt || "",
      });
    } catch {
      // ignore corrupted file
    }
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return out;
}

function cosineSimBase64Patch(aB64, bB64) {
  try {
    const a = Buffer.from(aB64, "base64");
    const b = Buffer.from(bB64, "base64");
    if (a.length !== b.length || a.length === 0) return -1;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
      const va = a.readInt8(i);
      const vb = b.readInt8(i);
      dot += va * vb;
      na += va * va;
      nb += vb * vb;
    }
    if (na === 0 || nb === 0) return -1;
    return dot / Math.sqrt(na * nb);
  } catch {
    return -1;
  }
}

function sanitizeIncomingSkill(s) {
  if (!s || typeof s !== "object") return null;
  const label = String(s.label || "").trim().slice(0, 16);
  if (!label || HIGH_RISK_LABEL_RE.test(label)) return null;
  const x = Number(s.x);
  const y = Number(s.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    return null;
  }
  // Never store WeChat capsule/status bar coordinates in shared pool
  if (y < 0.06 || (y < 0.10 && x > 0.65)) return null;
  if (typeof s.patchB64 !== "string" || s.patchB64.length < 100 || s.patchB64.length > 2000) {
    return null;
  }
  return {
    id: String(s.id || `sk_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`),
    label,
    x: Math.round(x * 1000) / 1000,
    y: Math.round(y * 1000) / 1000,
    mean: Math.round(Number(s.mean || 128) * 10) / 10,
    std: Math.round(Number(s.std || 20) * 10) / 10,
    patchB64: s.patchB64,
    hits: Math.max(0, Math.min(9999, Math.round(Number(s.hits || 0)))),
    verifiedCount: Math.max(1, Math.round(Number(s.verifiedCount || 1))),
    staleReports: 0,
  };
}

function mergePack(gameId, incoming) {
  const now = new Date().toISOString();
  const existing = readPack(gameId);
  const pack = existing || {
    schemaVersion: 1,
    gameId,
    gameTitle: String(incoming.gameTitle || gameId).slice(0, 48),
    pkg: String(incoming.pkg || "").slice(0, 80),
    contributors: 0,
    updatedAt: now,
    dynamics: null,
    mechanicsNotes: "",
    visualSkills: [],
  };

  if (incoming.gameTitle && String(incoming.gameTitle).trim()) {
    pack.gameTitle = String(incoming.gameTitle).trim().slice(0, 48);
  }
  if (incoming.pkg && String(incoming.pkg).trim()) {
    pack.pkg = String(incoming.pkg).trim().slice(0, 80);
  }
  pack.contributors = (pack.contributors || 0) + 1;
  pack.updatedAt = now;

  // Blend calibrated dynamics smoothly
  if (incoming.dynamics && incoming.dynamics.calibrated) {
    const d = incoming.dynamics;
    const vx = Math.max(80, Math.min(700, Math.round(Number(d.speedX || 260))));
    const vy = Math.max(80, Math.min(700, Math.round(Number(d.speedY || 220))));
    const lag = Math.max(40, Math.min(300, Math.round(Number(d.startupLagMs || 140))));
    if (pack.dynamics && pack.dynamics.calibrated) {
      pack.dynamics.speedX = Math.round(pack.dynamics.speedX * 0.6 + vx * 0.4);
      pack.dynamics.speedY = Math.round(pack.dynamics.speedY * 0.6 + vy * 0.4);
      pack.dynamics.startupLagMs = Math.round(pack.dynamics.startupLagMs * 0.6 + lag * 0.4);
      pack.dynamics.cameraFollowsPlayer = Boolean(d.cameraFollowsPlayer);
      pack.dynamics.summary = `云端复用标定（${pack.contributors}次）：横向≈${pack.dynamics.speedX}px/s，纵向≈${pack.dynamics.speedY}px/s，起动延迟≈${pack.dynamics.startupLagMs}ms`;
    } else {
      pack.dynamics = {
        calibrated: true,
        cameraFollowsPlayer: Boolean(d.cameraFollowsPlayer),
        speedX: vx,
        speedY: vy,
        startupLagMs: lag,
        summary: `云端复用标定：横向≈${vx}px/s，纵向≈${vy}px/s，起动延迟≈${lag}ms`,
      };
    }
  }

  // Replace with latest distilled gameplay-loop playbook (avoid duplicate concatenation!)
  if (typeof incoming.mechanicsNotes === "string" && incoming.mechanicsNotes.trim()) {
    pack.mechanicsNotes = incoming.mechanicsNotes.trim().slice(0, 320);
  }

  // Merge visual skills with deduplication by position + patch cosine similarity
  const skills = Array.isArray(pack.visualSkills) ? pack.visualSkills : [];
  const incomingSkills = Array.isArray(incoming.visualSkills) ? incoming.visualSkills : [];
  for (const rawSk of incomingSkills) {
    const sk = sanitizeIncomingSkill(rawSk);
    if (!sk) continue;
    let matched = null;
    for (const cur of skills) {
      const dist = Math.hypot(cur.x - sk.x, cur.y - sk.y);
      const sameLabel = cur.label === sk.label && dist <= 0.08;
      if (sameLabel || (dist <= 0.08 && cosineSimBase64Patch(cur.patchB64, sk.patchB64) >= 0.88)) {
        matched = cur;
        break;
      }
    }
    if (matched) {
      matched.verifiedCount = (matched.verifiedCount || 1) + 1;
      matched.hits = (matched.hits || 0) + sk.hits;
      matched.staleReports = Math.max(0, (matched.staleReports || 0) - 1);
      if (sk.label && sk.label.length >= 2) matched.label = sk.label;
    } else {
      skills.push(sk);
    }
  }

  // Sort by verifiedCount + hits descending, keep top 24 safe templates per game
  skills.sort(
    (a, b) =>
      (b.verifiedCount || 1) * 5 +
      (b.hits || 0) -
      ((a.verifiedCount || 1) * 5 + (a.hits || 0)),
  );
  pack.visualSkills = skills.slice(0, 24);

  writePack(pack);
  return pack;
}

function reportStaleSkill(gameId, skillId) {
  const pack = readPack(gameId);
  if (!pack || !Array.isArray(pack.visualSkills)) return null;
  const idx = pack.visualSkills.findIndex((s) => s.id === skillId);
  if (idx === -1) return pack;
  const sk = pack.visualSkills[idx];
  sk.staleReports = (sk.staleReports || 0) + 1;
  // Auto-prune if stale reports >= 2 or exceeds verifiedCount
  if (sk.staleReports >= 2 || sk.staleReports >= (sk.verifiedCount || 1)) {
    pack.visualSkills.splice(idx, 1);
  }
  pack.updatedAt = new Date().toISOString();
  writePack(pack);
  return pack;
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(data));
}

async function readBodyJson(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error("Payload too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

/**
 * Shared HTTP middleware for /api/skills (used by both Vite dev server and production Node server).
 * Returns true if the request was handled.
 */
export async function handleSkillApi(req, res) {
  const urlObj = new URL(req.url || "/", "http://localhost");
  const pathname = urlObj.pathname;
  if (!pathname.startsWith("/api/skills")) return false;

  try {
    // GET /api/skills -> list all packs
    if (req.method === "GET" && (pathname === "/api/skills" || pathname === "/api/skills/")) {
      sendJson(res, 200, { packs: listPacks() });
      return true;
    }

    // Match /api/skills/:gameId[/action]
    const rest = pathname.slice("/api/skills/".length);
    const parts = rest.split("/").filter(Boolean);
    if (parts.length === 0) {
      sendJson(res, 400, { error: "Missing gameId" });
      return true;
    }

    const gameId = decodeURIComponent(parts[0]);
    const action = parts[1] || "";

    if (req.method === "GET" && !action) {
      const pack = readPack(gameId);
      if (!pack) {
        sendJson(res, 404, { error: "Not found", gameId });
        return true;
      }
      sendJson(res, 200, { pack });
      return true;
    }

    if (req.method === "POST" && action === "contribute") {
      const body = await readBodyJson(req);
      const pack = mergePack(gameId, body);
      sendJson(res, 200, { ok: true, pack });
      return true;
    }

    if (req.method === "POST" && action === "evict") {
      const body = await readBodyJson(req);
      const pack = reportStaleSkill(gameId, String(body.skillId || ""));
      sendJson(res, 200, { ok: true, pack });
      return true;
    }

    sendJson(res, 405, { error: "Method not allowed" });
    return true;
  } catch (err) {
    sendJson(res, 400, { error: String(err) });
    return true;
  }
}
