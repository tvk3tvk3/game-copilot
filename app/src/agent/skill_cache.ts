import type { SerializedVisualSkill, VisualSkillSummary } from "../types";
import { FLOW_H, FLOW_W } from "./optical_flow";

/**
 * L1 Runtime Visual Skill Cache (Zero-Script Auto-Learning):
 * - When L2 VLM clicks a safe, repeatable UI button and it genuinely changes the screen,
 *   we crop a 21x21 grayscale template (84x84 px on 720x1280) + mean/std stats.
 * - On subsequent turns, we scan all cached templates in <5ms using strict Normalized Cross-Correlation
 *   (NCC >= 0.93) within a tight +-16px (+-64px screen) window around the learned location.
 * - Self-healing: if a cached hit fails to produce screen change, it is immediately evicted!
 */

const PATCH_R = 10; // 21x21 patch on 180x320 (= 84x84 px on 720x1280)
const PATCH_SIZE = PATCH_R * 2 + 1;
const PATCH_LEN = PATCH_SIZE * PATCH_SIZE;
const SEARCH_R = 14; // +-56px on 720x1280
const NCC_THRESHOLD = 0.93;
const MAX_SKILLS = 16;

interface StoredSkill {
  id: string;
  label: string;
  x: number;
  y: number;
  cx: number;
  cy: number;
  patch: Float32Array; // zero-mean unit-norm patch for ultra-fast NCC dot product
  mean: number;
  std: number;
  hits: number;
  lastHitAt: number;
  lastScore?: number;
  fromCloud?: boolean;
  verifiedCount?: number;
}

function encodePatchB64(patch: Float32Array): string {
  // Unit-norm Float32Array (len 441): scale by maxAbs so quantization uses full [-127, 127] range
  let maxAbs = 1e-6;
  for (let i = 0; i < patch.length; i++) {
    const a = Math.abs(patch[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const bytes = new Uint8Array(patch.length);
  const view = new Int8Array(bytes.buffer);
  for (let i = 0; i < patch.length; i++) {
    view[i] = Math.max(-127, Math.min(127, Math.round((patch[i] / maxAbs) * 127)));
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function decodePatchB64(b64: string): Float32Array | null {
  try {
    const bin = atob(b64);
    if (bin.length !== PATCH_LEN) return null;
    const bytes = new Uint8Array(PATCH_LEN);
    for (let i = 0; i < PATCH_LEN; i++) bytes[i] = bin.charCodeAt(i);
    const view = new Int8Array(bytes.buffer);
    const out = new Float32Array(PATCH_LEN);
    let sum = 0;
    for (let i = 0; i < PATCH_LEN; i++) {
      out[i] = view[i];
      sum += view[i];
    }
    const mean = sum / PATCH_LEN;
    let sq = 0;
    for (let i = 0; i < PATCH_LEN; i++) {
      out[i] -= mean;
      sq += out[i] * out[i];
    }
    const norm = Math.sqrt(sq);
    if (norm < 1e-3) return null;
    for (let i = 0; i < PATCH_LEN; i++) out[i] /= norm;
    return out;
  } catch {
    return null;
  }
}

export interface SkillMatch {
  skill: VisualSkillSummary;
  x: number;
  y: number;
  score: number;
}

function extractNormalizedPatch(
  gray: Uint8Array,
  cx: number,
  cy: number,
): { patch: Float32Array; mean: number; std: number } | null {
  const x0 = cx - PATCH_R;
  const y0 = cy - PATCH_R;
  if (x0 < 0 || y0 < 0 || x0 + PATCH_SIZE > FLOW_W || y0 + PATCH_SIZE > FLOW_H) {
    return null;
  }
  const raw = new Float32Array(PATCH_LEN);
  let sum = 0;
  let k = 0;
  for (let y = y0; y < y0 + PATCH_SIZE; y++) {
    const row = y * FLOW_W;
    for (let x = x0; x < x0 + PATCH_SIZE; x++) {
      const v = gray[row + x];
      raw[k++] = v;
      sum += v;
    }
  }
  const mean = sum / PATCH_LEN;
  let sq = 0;
  for (let i = 0; i < PATCH_LEN; i++) {
    const d = raw[i] - mean;
    raw[i] = d;
    sq += d * d;
  }
  const norm = Math.sqrt(sq);
  const std = norm / Math.sqrt(PATCH_LEN);
  if (std < 14 || norm < 1e-3) return null; // Reject flat/blank background patches
  for (let i = 0; i < PATCH_LEN; i++) raw[i] /= norm;
  return { patch: raw, mean, std };
}

function computeNccAt(
  gray: Uint8Array,
  cx: number,
  cy: number,
  tmpl: StoredSkill,
): number {
  const x0 = cx - PATCH_R;
  const y0 = cy - PATCH_R;
  let sum = 0;
  for (let dy = 0; dy < PATCH_SIZE; dy++) {
    const row = (y0 + dy) * FLOW_W + x0;
    for (let dx = 0; dx < PATCH_SIZE; dx++) {
      sum += gray[row + dx];
    }
  }
  const mean = sum / PATCH_LEN;
  if (Math.abs(mean - tmpl.mean) > 24) return -1;

  let dot = 0;
  let sq = 0;
  let k = 0;
  for (let dy = 0; dy < PATCH_SIZE; dy++) {
    const row = (y0 + dy) * FLOW_W + x0;
    for (let dx = 0; dx < PATCH_SIZE; dx++) {
      const d = gray[row + dx] - mean;
      dot += d * tmpl.patch[k++];
      sq += d * d;
    }
  }
  const norm = Math.sqrt(sq);
  if (norm < 1e-3) return -1;
  return dot / norm;
}

export class VisualSkillCache {
  private skills: StoredSkill[] = [];
  private seq = 0;

  list(): VisualSkillSummary[] {
    return this.skills.map((s) => ({
      id: s.id,
      label: s.label,
      x: s.x,
      y: s.y,
      hits: s.hits,
      lastScore: s.lastScore,
      fromCloud: s.fromCloud,
      verifiedCount: s.verifiedCount,
    }));
  }

  getById(id: string): VisualSkillSummary | null {
    const s = this.skills.find((x) => x.id === id);
    if (!s) return null;
    return {
      id: s.id,
      label: s.label,
      x: s.x,
      y: s.y,
      hits: s.hits,
      lastScore: s.lastScore,
      fromCloud: s.fromCloud,
      verifiedCount: s.verifiedCount,
    };
  }

  exportSerialized(): SerializedVisualSkill[] {
    return this.skills.map((s) => ({
      id: s.id,
      label: s.label,
      x: Math.round(s.x * 1000) / 1000,
      y: Math.round(s.y * 1000) / 1000,
      mean: Math.round(s.mean * 10) / 10,
      std: Math.round(s.std * 10) / 10,
      patchB64: encodePatchB64(s.patch),
      hits: s.hits,
      verifiedCount: s.verifiedCount ?? 1,
    }));
  }

  hydrate(serialized: SerializedVisualSkill[], fromCloud = true): number {
    let added = 0;
    for (const s of serialized) {
      const patch = decodePatchB64(s.patchB64);
      if (!patch) continue;
      const cx = Math.round(s.x * FLOW_W);
      const cy = Math.round(s.y * FLOW_H);
      if (
        cx < PATCH_R ||
        cy < PATCH_R ||
        cx > FLOW_W - 1 - PATCH_R ||
        cy > FLOW_H - 1 - PATCH_R
      ) {
        continue;
      }
      const dup = this.skills.some(
        (cur) =>
          cur.id === s.id ||
          (Math.hypot(cur.cx - cx, cur.cy - cy) <= 10 &&
            cur.label === s.label),
      );
      if (dup) continue;
      this.skills.push({
        id: s.id || `cloud_${++this.seq}`,
        label: s.label.slice(0, 14),
        x: s.x,
        y: s.y,
        cx,
        cy,
        patch,
        mean: s.mean,
        std: s.std,
        hits: s.hits || 0,
        lastHitAt: 0,
        fromCloud,
        verifiedCount: s.verifiedCount ?? 1,
      });
      added++;
      if (this.skills.length >= MAX_SKILLS) break;
    }
    return added;
  }

  clear() {
    this.skills = [];
  }

  remove(id: string): boolean {
    const before = this.skills.length;
    this.skills = this.skills.filter((s) => s.id !== id);
    return this.skills.length < before;
  }

  /**
   * Learn a verified safe UI button from the pre-tap grayscale frame.
   * Deduplicates against existing templates at similar locations.
   */
  learn(
    grayBeforeTap: Uint8Array,
    x: number,
    y: number,
    label: string,
  ): VisualSkillSummary | null {
    const cx = Math.round(x * FLOW_W);
    const cy = Math.round(y * FLOW_H);
    const ext = extractNormalizedPatch(grayBeforeTap, cx, cy);
    if (!ext) return null;

    // Avoid duplicating an already learned template at the same spot (or same button with dynamic price text)
    for (const existing of this.skills) {
      if (Math.hypot(existing.cx - cx, existing.cy - cy) <= 14) {
        const sameLabel = label && existing.label === label.slice(0, 12);
        const sim = computeNccAt(grayBeforeTap, existing.cx, existing.cy, existing);
        if (sim >= 0.88 || sameLabel) {
          existing.label = label.slice(0, 12) || existing.label;
          existing.patch = ext.patch;
          existing.mean = ext.mean;
          existing.std = ext.std;
          return {
            id: existing.id,
            label: existing.label,
            x: existing.x,
            y: existing.y,
            hits: existing.hits,
          };
        }
      }
    }

    this.seq += 1;
    const item: StoredSkill = {
      id: `sk_${this.seq}`,
      label: label.slice(0, 12) || `按钮#${this.seq}`,
      x,
      y,
      cx,
      cy,
      patch: ext.patch,
      mean: ext.mean,
      std: ext.std,
      hits: 0,
      lastHitAt: 0,
    };
    this.skills.unshift(item);
    if (this.skills.length > MAX_SKILLS) {
      this.skills.pop();
    }
    return {
      id: item.id,
      label: item.label,
      x: item.x,
      y: item.y,
      hits: item.hits,
    };
  }

  /** Scan all cached templates in <5ms; return best match above strict NCC threshold. */
  match(gray: Uint8Array, cooldownMs = 900): SkillMatch | null {
    const now = Date.now();
    let best: SkillMatch | null = null;

    for (const sk of this.skills) {
      if (now - sk.lastHitAt < cooldownMs) continue;

      const minX = Math.max(PATCH_R, sk.cx - SEARCH_R);
      const maxX = Math.min(FLOW_W - 1 - PATCH_R, sk.cx + SEARCH_R);
      const minY = Math.max(PATCH_R, sk.cy - SEARCH_R);
      const maxY = Math.min(FLOW_H - 1 - PATCH_R, sk.cy + SEARCH_R);

      // Coarse 2px scan, then 1px local refine -> <0.5ms per template!
      let bestScore = -1;
      let bx = sk.cx;
      let by = sk.cy;
      for (let ny = minY; ny <= maxY; ny += 2) {
        for (let nx = minX; nx <= maxX; nx += 2) {
          const sc = computeNccAt(gray, nx, ny, sk);
          if (sc > bestScore) {
            bestScore = sc;
            bx = nx;
            by = ny;
          }
        }
      }
      if (bestScore >= NCC_THRESHOLD - 0.04) {
        for (let ny = Math.max(minY, by - 1); ny <= Math.min(maxY, by + 1); ny++) {
          for (let nx = Math.max(minX, bx - 1); nx <= Math.min(maxX, bx + 1); nx++) {
            const sc = computeNccAt(gray, nx, ny, sk);
            if (sc > bestScore) {
              bestScore = sc;
              bx = nx;
              by = ny;
            }
          }
        }
      }

      if (bestScore >= NCC_THRESHOLD && (!best || bestScore > best.score)) {
        best = {
          skill: {
            id: sk.id,
            label: sk.label,
            x: sk.x,
            y: sk.y,
            hits: sk.hits,
            lastScore: Math.round(bestScore * 1000) / 1000,
          },
          x: bx / FLOW_W,
          y: by / FLOW_H,
          score: bestScore,
        };
      }
    }

    return best;
  }

  recordHit(id: string, score: number) {
    const sk = this.skills.find((s) => s.id === id);
    if (sk) {
      sk.hits += 1;
      sk.lastHitAt = Date.now();
      sk.lastScore = Math.round(score * 1000) / 1000;
    }
  }

  /** Compare a 21x21 region between two grayscale frames (for repeat_tap stop detection). */
  static regionMae(
    prev: Uint8Array,
    curr: Uint8Array,
    xNorm: number,
    yNorm: number,
  ): number {
    const cx = Math.max(PATCH_R, Math.min(FLOW_W - 1 - PATCH_R, Math.round(xNorm * FLOW_W)));
    const cy = Math.max(PATCH_R, Math.min(FLOW_H - 1 - PATCH_R, Math.round(yNorm * FLOW_H)));
    let sum = 0;
    for (let dy = -PATCH_R; dy <= PATCH_R; dy++) {
      const row = (cy + dy) * FLOW_W + (cx - PATCH_R);
      for (let dx = 0; dx < PATCH_SIZE; dx++) {
        sum += Math.abs(prev[row + dx] - curr[row + dx]);
      }
    }
    return sum / PATCH_LEN;
  }
}
