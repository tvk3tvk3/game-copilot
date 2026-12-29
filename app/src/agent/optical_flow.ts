import { VD_HEIGHT, VD_WIDTH, type WebUsbDriver } from "../driver/webusb_driver";
import type { DynamicsModel } from "../types";
import { workerSleep } from "../utils/worker_timer";

/**
 * Fast Multi-Patch Median Global Optical Flow (180x320 grayscale, <1.5ms/tick)
 * + Active System Identification (1.2s motor babbling calibration, 0 VLM tokens).
 */

export const FLOW_W = 180;
export const FLOW_H = 320;
const PATCH_R = 7; // 15x15 patch (= 60x60 px on 720x1280)
const SEARCH_R = 11; // +-44 px per tick

// 6 distributed background anchors avoiding center player (0.5, 0.55) and bottom joystick (0.5, 0.7..0.88)
const BG_ANCHORS: Array<[number, number]> = [
  [0.20, 0.22],
  [0.80, 0.22],
  [0.18, 0.42],
  [0.82, 0.42],
  [0.20, 0.62],
  [0.80, 0.62],
];

let grayCanvas: HTMLCanvasElement | null = null;

export async function jpegToGray(bytes: Uint8Array): Promise<Uint8Array> {
  if (!grayCanvas) {
    grayCanvas = document.createElement("canvas");
    grayCanvas.width = FLOW_W;
    grayCanvas.height = FLOW_H;
  }
  const blob = new Blob([bytes.slice().buffer], { type: "image/jpeg" });
  const bmp = await createImageBitmap(blob);
  try {
    const ctx = grayCanvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(bmp, 0, 0, FLOW_W, FLOW_H);
    const rgba = ctx.getImageData(0, 0, FLOW_W, FLOW_H).data;
    const g = new Uint8Array(FLOW_W * FLOW_H);
    for (let i = 0, p = 0; i < g.length; i++, p += 4) {
      g[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
    }
    return g;
  } finally {
    bmp.close();
  }
}

function patchStd(gray: Uint8Array, cx: number, cy: number): number {
  const x0 = cx - PATCH_R;
  const y0 = cy - PATCH_R;
  const size = PATCH_R * 2 + 1;
  let sum = 0;
  let sum2 = 0;
  const n = size * size;
  for (let y = y0; y < y0 + size; y++) {
    const row = y * FLOW_W;
    for (let x = x0; x < x0 + size; x++) {
      const v = gray[row + x];
      sum += v;
      sum2 += v * v;
    }
  }
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sum2 / n - mean * mean));
}

function matchAnchor(
  prev: Uint8Array,
  curr: Uint8Array,
  cx: number,
  cy: number,
): { dx: number; dy: number; mae: number } | null {
  const size = PATCH_R * 2 + 1;
  const n = size * size;
  const minX = Math.max(PATCH_R, cx - SEARCH_R);
  const maxX = Math.min(FLOW_W - 1 - PATCH_R, cx + SEARCH_R);
  const minY = Math.max(PATCH_R, cy - SEARCH_R);
  const maxY = Math.min(FLOW_H - 1 - PATCH_R, cy + SEARCH_R);

  let bestMae = 999;
  let bestDx = 0;
  let bestDy = 0;

  for (let ny = minY; ny <= maxY; ny++) {
    for (let nx = minX; nx <= maxX; nx++) {
      let sum = 0;
      for (let j = -PATCH_R; j <= PATCH_R; j++) {
        const pRow = (cy + j) * FLOW_W + (cx - PATCH_R);
        const cRow = (ny + j) * FLOW_W + (nx - PATCH_R);
        for (let i = 0; i < size; i++) {
          sum += Math.abs(prev[pRow + i] - curr[cRow + i]);
        }
      }
      const mae = sum / n;
      if (mae < bestMae) {
        bestMae = mae;
        bestDx = nx - cx;
        bestDy = ny - cy;
      }
    }
  }

  if (bestMae > 26) return null;
  return { dx: bestDx, dy: bestDy, mae: bestMae };
}

function median(vals: number[]): number {
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface GlobalFlow {
  /** Rigid background displacement in 720x1280 pixel coordinates (curr - prev). */
  bgDxPx: number;
  bgDyPx: number;
  /** Number of agreeing background anchor patches (0..6). */
  inliers: number;
}

export function estimateGlobalBgShift(
  prevGray: Uint8Array,
  currGray: Uint8Array,
): GlobalFlow {
  const dxs: number[] = [];
  const dys: number[] = [];

  for (const [ax, ay] of BG_ANCHORS) {
    const cx = Math.round(ax * FLOW_W);
    const cy = Math.round(ay * FLOW_H);
    if (patchStd(prevGray, cx, cy) < 8) continue;
    const m = matchAnchor(prevGray, currGray, cx, cy);
    if (m) {
      dxs.push(m.dx);
      dys.push(m.dy);
    }
  }

  if (dxs.length < 2) {
    return { bgDxPx: 0, bgDyPx: 0, inliers: dxs.length };
  }

  const medDx = median(dxs);
  const medDy = median(dys);
  let inliers = 0;
  for (let i = 0; i < dxs.length; i++) {
    if (Math.hypot(dxs[i] - medDx, dys[i] - medDy) <= 2.5) inliers++;
  }

  return {
    bgDxPx: (medDx / FLOW_W) * VD_WIDTH,
    bgDyPx: (medDy / FLOW_H) * VD_HEIGHT,
    inliers,
  };
}

export function bottomRegionMae(prev: Uint8Array, curr: Uint8Array): number {
  const startRow = Math.floor(FLOW_H * 0.84);
  let sum = 0;
  let count = 0;
  for (let y = startRow; y < FLOW_H; y++) {
    const row = y * FLOW_W;
    for (let x = 0; x < FLOW_W; x += 2) {
      sum += Math.abs(prev[row + x] - curr[row + x]);
      count++;
    }
  }
  return count ? sum / count : 0;
}

/** Measure local sprite motion in central playfield (detects camera-clamped walking vs true wall block). */
export function playfieldMotionMae(prev: Uint8Array, curr: Uint8Array): number {
  const y0 = Math.floor(FLOW_H * 0.18);
  const y1 = Math.floor(FLOW_H * 0.66);
  const x0 = Math.floor(FLOW_W * 0.12);
  const x1 = Math.floor(FLOW_W * 0.88);
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y += 2) {
    const row = y * FLOW_W;
    for (let x = x0; x < x1; x += 2) {
      sum += Math.abs(prev[row + x] - curr[row + x]);
      count++;
    }
  }
  return count ? sum / count : 0;
}

/** Detect if a bright bottom dialogue panel (e.g. cream/white story box) is currently displayed. */
export function hasBrightBottomDialogue(gray: Uint8Array): boolean {
  const y0 = Math.floor(FLOW_H * 0.83);
  const y1 = Math.floor(FLOW_H * 0.96);
  const x0 = Math.floor(FLOW_W * 0.12);
  const x1 = Math.floor(FLOW_W * 0.88);
  let bright = 0;
  let total = 0;
  for (let y = y0; y < y1; y += 2) {
    const row = y * FLOW_W;
    for (let x = x0; x < x1; x += 2) {
      if (gray[row + x] >= 175) bright++;
      total++;
    }
  }
  return total > 0 && bright / total >= 0.55;
}

export const DEFAULT_DYNAMICS: DynamicsModel = {
  calibrated: false,
  cameraFollowsPlayer: true,
  speedX: 220,
  speedY: 190,
  startupLagMs: 110,
  summary: "尚未标定（默认估算：镜头跟随，约 200px/s）",
};

/**
 * Active System Identification ("Motor Babbling"):
 * Performs 2 quick 360ms micro-probes (right, then up, then return nudge) in ~1.2s with 0 VLM tokens,
 * directly measuring camera-follow mode, X/Y velocities (px/s), and joystick startup lag.
 */
export async function calibrateDynamics(
  driver: WebUsbDriver,
  onLog?: (msg: string) => void,
): Promise<DynamicsModel> {
  const g = await driver.guard();
  if (!g.ok) throw new Error(`守卫未通过，无法标定：${g.reason}`);
  if (!driver.isFastInputReady()) {
    throw new Error("低延迟注入未就绪，无法执行主动标定");
  }

  const probeAxis = async (
    ux: number,
    uy: number,
    durMs: number,
  ): Promise<{ totalPx: number; activeMs: number; lagMs: number; inliers: number }> => {
    const ax = 0.5;
    const ay = 0.68;
    const tx = Math.max(0.08, Math.min(0.92, ax + (ux * 155) / VD_WIDTH));
    const ty = Math.max(0.15, Math.min(0.88, ay + (uy * 155) / VD_HEIGHT));

    const firstShot = await driver.captureShot(400);
    let prevGray = await jpegToGray(firstShot.bytes);
    let lastSeq = firstShot.seq;

    let sumDx = 0;
    let sumDy = 0;
    let firstMoveAt = 0;
    let maxInliers = 0;

    const t0 = performance.now();
    await driver.pointerDown(ax, ay);
    try {
      for (let i = 1; i <= 2; i++) {
        await workerSleep(18);
        await driver.pointerMove(ax + ((tx - ax) * i) / 2, ay + ((ty - ay) * i) / 2);
      }
      const deadline = t0 + durMs;
      while (performance.now() < deadline) {
        const remMs = deadline - performance.now();
        if (remMs <= 10) break;
        const cur = await driver.waitNextFrame(Math.min(80, remMs), lastSeq);
        if (cur && cur.seq !== lastSeq) {
          lastSeq = cur.seq;
          const curGray = await jpegToGray(cur.bytes);
          const flow = estimateGlobalBgShift(prevGray, curGray);
          prevGray = curGray;
          if (flow.inliers >= 3) {
            maxInliers = Math.max(maxInliers, flow.inliers);
            const stepMag = Math.hypot(flow.bgDxPx, flow.bgDyPx);
            if (stepMag >= 4 && firstMoveAt === 0) {
              firstMoveAt = performance.now();
            }
            sumDx += flow.bgDxPx;
            sumDy += flow.bgDyPx;
          }
        }
        await driver.pointerMove(tx, ty);
      }
    } finally {
      await driver.pointerUp(tx, ty);
    }

    const totalTime = performance.now() - t0;
    const lagMs = firstMoveAt > 0 ? Math.round(firstMoveAt - t0) : 120;
    const activeMs = Math.max(120, totalTime - lagMs);
    return {
      totalPx: Math.hypot(sumDx, sumDy),
      activeMs,
      lagMs,
      inliers: maxInliers,
    };
  };

  onLog?.("开始 1.2s 主动动力学试探建模（向右 / 向上微探针 + 回正）...");
  const pxRight = await probeAxis(1, 0, 380);
  await workerSleep(90);
  const pxUp = await probeAxis(0, -1, 380);
  await workerSleep(90);
  // Gentle return nudge so we leave character near starting spot
  if (pxRight.totalPx > 12 || pxUp.totalPx > 12) {
    await driver.joystickVectorMove(-0.7, 0.7, 320);
  }

  const movedX = pxRight.totalPx;
  const movedY = pxUp.totalPx;
  const cameraFollows = movedX >= 14 || movedY >= 14;

  if (!cameraFollows) {
    return {
      ...DEFAULT_DYNAMICS,
      calibrated: false,
      cameraFollowsPlayer: false,
      summary: "试探未测到背景平移（可能当前在对话/弹窗/固定镜头界面，或四周被障碍挡住）",
    };
  }

  const vx =
    movedX >= 18
      ? Math.max(140, Math.min(420, Math.round((movedX / pxRight.activeMs) * 1000)))
      : 260;
  const vy =
    movedY >= 18
      ? Math.max(140, Math.min(420, Math.round((movedY / pxUp.activeMs) * 1000)))
      : Math.round(vx * 0.85);
  const lag = Math.max(
    40,
    Math.min(260, Math.round((pxRight.lagMs + pxUp.lagMs) / 2)),
  );

  const summary = `已标定：镜头跟随地图，横向≈${vx}px/s，纵向≈${vy}px/s，起动延迟≈${lag}ms`;
  return {
    calibrated: true,
    cameraFollowsPlayer: true,
    speedX: vx,
    speedY: vy,
    startupLagMs: lag,
    summary,
  };
}
