import { VD_HEIGHT, VD_WIDTH, type WebUsbDriver } from "../driver/webusb_driver";
import type { DynamicsModel } from "../types";
import { workerSleep } from "../utils/worker_timer";
import {
  bottomRegionMae,
  estimateGlobalBgShift,
  jpegToGray,
  playfieldMotionMae,
} from "./optical_flow";

/**
 * 10Hz Global-Optical-Flow Multi-Waypoint Visual Servo Controller:
 * - Tracks ALL remaining polyline waypoints rigidly via 6-patch median background optical flow
 *   (immune to blinking green circles, NPCs, or player occluding the target!)
 * - Smoothly rounds corners across multiple waypoints WITHOUT releasing the joystick
 * - Detects collision / wall-block in 300ms (3 consecutive ticks with < 4px global flow)
 *   and stops immediately instead of grinding for 2.6 seconds!
 */

export interface ServoResult {
  durationMs: number;
  stopReason:
    | "arrived"
    | "wall_blocked"
    | "popup_triggered"
    | "time_budget"
    | "aborted";
  ticks: number;
  waypointsCompleted: number;
  totalWaypoints: number;
  totalMovedPx: number;
  startDistPx: number;
  endDistPx: number;
  blockedAngleDesc?: string;
}

function describeDir(dxPx: number, dyPx: number): string {
  const ang = (Math.atan2(dyPx, dxPx) * 180) / Math.PI;
  if (ang >= -22.5 && ang < 22.5) return "右侧";
  if (ang >= 22.5 && ang < 67.5) return "右下方";
  if (ang >= 67.5 && ang < 112.5) return "下方";
  if (ang >= 112.5 && ang < 157.5) return "左下方";
  if (ang >= -67.5 && ang < -22.5) return "右上方";
  if (ang >= -112.5 && ang < -67.5) return "上方";
  if (ang >= -157.5 && ang < -112.5) return "左上方";
  return "左侧";
}

export async function runVisualServoWalk(
  driver: WebUsbDriver,
  params: {
    fromX: number;
    fromY: number;
    waypoints: Array<[number, number]>;
    dynamics: DynamicsModel;
    shouldAbort: () => boolean;
    onTrackUpdate?: (
      player: [number, number],
      remainingWaypoints: Array<[number, number]>,
    ) => void;
  },
): Promise<ServoResult> {
  const wps = params.waypoints.map(([x, y]): [number, number] => [x, y]);
  const totalWaypoints = wps.length;
  if (totalWaypoints === 0) {
    return {
      durationMs: 0,
      stopReason: "arrived",
      ticks: 0,
      waypointsCompleted: 0,
      totalWaypoints: 0,
      totalMovedPx: 0,
      startDistPx: 0,
      endDistPx: 0,
    };
  }

  // Estimate total polyline travel time from calibrated X/Y speeds
  let totalPolyPx = 0;
  let estSec = params.dynamics.startupLagMs / 1000;
  let prevX = params.fromX;
  let prevY = params.fromY;
  for (const [wx, wy] of wps) {
    const dxPx = (wx - prevX) * VD_WIDTH;
    const dyPx = (wy - prevY) * VD_HEIGHT;
    totalPolyPx += Math.hypot(dxPx, dyPx);
    estSec += Math.hypot(
      dxPx / Math.max(80, params.dynamics.speedX),
      dyPx / Math.max(80, params.dynamics.speedY),
    );
    prevX = wx;
    prevY = wy;
  }

  const maxBudgetMs = Math.max(
    320,
    Math.min(6500, Math.round(estSec * 1000 * 1.45)),
  );

  const initShot = driver.getLastShot();
  if (!initShot || !driver.isFastInputReady()) {
    const [tx, ty] = wps[0];
    await driver.joystickVectorMove(
      tx - params.fromX,
      ty - params.fromY,
      Math.min(1800, maxBudgetMs),
    );
    return {
      durationMs: Math.min(1800, maxBudgetMs),
      stopReason: "time_budget",
      ticks: 0,
      waypointsCompleted: 0,
      totalWaypoints,
      totalMovedPx: 0,
      startDistPx: Math.round(totalPolyPx),
      endDistPx: Math.round(totalPolyPx),
    };
  }

  let prevGray = await jpegToGray(initShot.bytes);
  let lastSeq = initShot.seq;
  let curIdx = 0;
  let totalMovedPx = 0;
  let blockedMs = 0;
  let ticks = 0;
  let lastTickAt = performance.now();
  let stopReason: ServoResult["stopReason"] = "time_budget";

  const px = params.fromX;
  const py = params.fromY;
  const ax = 0.5;
  const ay = 0.68;

  // Track initial segment direction per waypoint for zero-crossing overshoot detection
  const wpInitDir: Array<[number, number]> = [];
  const wpThresholds: number[] = [];
  {
    let sx = px;
    let sy = py;
    for (let i = 0; i < wps.length; i++) {
      const ddx = (wps[i][0] - sx) * VD_WIDTH;
      const ddy = (wps[i][1] - sy) * VD_HEIGHT;
      const segPx = Math.hypot(ddx, ddy);
      const isLast = i === wps.length - 1;
      const cap = isLast ? 28 : 48;
      const floor = isLast ? 14 : 18;
      wpThresholds.push(Math.min(cap, Math.max(floor, Math.round(segPx * 0.35))));
      wpInitDir.push(segPx > 1 ? [ddx / segPx, ddy / segPx] : [0, 0]);
      sx = wps[i][0];
      sy = wps[i][1];
    }
  }

  const computeJoyVec = (
    dxNorm: number,
    dyNorm: number,
    isFinalShort = false,
  ): { jx: number; jy: number; ux: number; uy: number } => {
    const pxDx = dxNorm * VD_WIDTH;
    const pxDy = dyNorm * VD_HEIGHT;
    const mag = Math.hypot(pxDx, pxDy) || 1;
    const ux = pxDx / mag;
    const uy = pxDy / mag;
    // Soft-landing proportional pull when close to final target to prevent bang-bang overshoot
    const pullPx = isFinalShort ? Math.max(78, Math.min(155, mag * 1.4)) : 155;
    return {
      ux,
      uy,
      jx: Math.max(0.08, Math.min(0.92, ax + (ux * pullPx) / VD_WIDTH)),
      jy: Math.max(0.15, Math.min(0.88, ay + (uy * pullPx) / VD_HEIGHT)),
    };
  };

  let vec = computeJoyVec(wps[0][0] - px, wps[0][1] - py, wps.length === 1 && totalPolyPx < 95);
  const t0 = performance.now();
  const deadline = t0 + maxBudgetMs;
  const minMotionCheckMs = Math.max(260, params.dynamics.startupLagMs + 140);

  await driver.pointerDown(ax, ay);
  try {
    // Smooth 36ms ramp out from center using Worker timer (immune to Chrome 1000ms background clamp!)
    for (let i = 1; i <= 2; i++) {
      await workerSleep(18);
      await driver.pointerMove(
        ax + ((vec.jx - ax) * i) / 2,
        ay + ((vec.jy - ay) * i) / 2,
      );
    }

    lastTickAt = performance.now();

    while (performance.now() < deadline) {
      if (params.shouldAbort()) {
        stopReason = "aborted";
        break;
      }
      const remMs = deadline - performance.now();
      if (remMs <= 12) break;

      // Event-driven directly on incoming WebUSB frame stream (~12-18Hz even in hidden tab!)
      const curShot = await driver.waitNextFrame(Math.min(100, remMs), lastSeq);
      const now = performance.now();
      const elapsedMs = now - t0;
      const dtMs = Math.max(10, now - lastTickAt);
      const dtSec = Math.min(0.25, dtMs / 1000);
      lastTickAt = now;
      ticks++;

      if (curShot && curShot.seq !== lastSeq) {
        lastSeq = curShot.seq;
        const curGray = await jpegToGray(curShot.bytes);

        // 1. Real dialogue popup detection (strictly after joystick settled)
        const bMae = bottomRegionMae(prevGray, curGray);
        const flow = estimateGlobalBgShift(prevGray, curGray);
        const localMotion = playfieldMotionMae(prevGray, curGray);
        prevGray = curGray;

        if (elapsedMs >= 360 && bMae > 55) {
          stopReason = "popup_triggered";
          break;
        }

        // 2. Rigid map scrolling OR camera-clamped dead-reckoning!
        const stepPx = Math.hypot(flow.bgDxPx, flow.bgDyPx);
        if (flow.inliers >= 2 && stepPx >= 3.0) {
          totalMovedPx += stepPx;
          for (let i = curIdx; i < wps.length; i++) {
            wps[i][0] += flow.bgDxPx / VD_WIDTH;
            wps[i][1] += flow.bgDyPx / VD_HEIGHT;
          }
          blockedMs = 0;
          params.onTrackUpdate?.([px, py], wps.slice(curIdx));
        } else if (elapsedMs >= minMotionCheckMs && localMotion >= 4.5) {
          // Camera hit room boundary (stopped scrolling), but player sprite is STILL walking!
          const estDxPx = -vec.ux * params.dynamics.speedX * dtSec;
          const estDyPx = -vec.uy * params.dynamics.speedY * dtSec;
          totalMovedPx += Math.hypot(estDxPx, estDyPx);
          for (let i = curIdx; i < wps.length; i++) {
            wps[i][0] += estDxPx / VD_WIDTH;
            wps[i][1] += estDyPx / VD_HEIGHT;
          }
          blockedMs = 0;
          params.onTrackUpdate?.([px, py], wps.slice(curIdx));
        } else if (elapsedMs >= minMotionCheckMs) {
          // Neither background nor playfield moved -> genuine wall collision!
          blockedMs += dtMs;
          if (blockedMs >= 320) {
            stopReason = "wall_blocked";
            break;
          }
        }

        // 3. Waypoint arrival check: distance threshold OR zero-crossing overshoot stop!
        // Zero-crossing (dot <= 0) guarantees a discrete frame jump (e.g. 30px/tick) NEVER flies past a small waypoint!
        const canCheckArrival =
          totalMovedPx > 0 ||
          elapsedMs >= Math.max(150, params.dynamics.startupLagMs) ||
          totalPolyPx < 10;

        if (canCheckArrival) {
          while (curIdx < wps.length) {
            const [wx, wy] = wps[curIdx];
            const remDx = (wx - px) * VD_WIDTH;
            const remDy = (wy - py) * VD_HEIGHT;
            const remPx = Math.hypot(remDx, remDy);
            const threshold = wpThresholds[curIdx] ?? 24;
            const [ix, iy] = wpInitDir[curIdx] ?? [0, 0];
            const passedTarget =
              totalMovedPx > 0 && (ix !== 0 || iy !== 0) && remDx * ix + remDy * iy <= 4;
            if (remPx <= threshold || passedTarget) {
              curIdx++;
            } else {
              break;
            }
          }
        }

        if (curIdx >= wps.length) {
          stopReason = "arrived";
          break;
        }

        const [wx, wy] = wps[curIdx];
        const remFinalPx = Math.hypot((wx - px) * VD_WIDTH, (wy - py) * VD_HEIGHT);
        vec = computeJoyVec(
          wx - px,
          wy - py,
          curIdx === wps.length - 1 && remFinalPx < 95,
        );
      } else if (elapsedMs >= minMotionCheckMs) {
        // No new frame arrived within timeout -> static / blocked screen
        blockedMs += dtMs;
        if (blockedMs >= 420) {
          stopReason = "wall_blocked";
          break;
        }
      }

      if (performance.now() < deadline) {
        await driver.pointerMove(vec.jx, vec.jy);
      }
    }
  } finally {
    await driver.pointerUp(vec.jx, vec.jy);
  }

  let remDistPx = 0;
  if (curIdx < wps.length) {
    const [wx, wy] = wps[wps.length - 1];
    remDistPx = Math.hypot((wx - px) * VD_WIDTH, (wy - py) * VD_HEIGHT);
  }

  const blockedAngleDesc =
    stopReason === "wall_blocked" && curIdx < wps.length
      ? describeDir(
          (wps[curIdx][0] - px) * VD_WIDTH,
          (wps[curIdx][1] - py) * VD_HEIGHT,
        )
      : undefined;

  return {
    durationMs: Math.round(performance.now() - t0),
    stopReason,
    ticks,
    waypointsCompleted: curIdx,
    totalWaypoints,
    totalMovedPx: Math.round(totalMovedPx),
    startDistPx: Math.round(totalPolyPx),
    endDistPx: Math.round(remDistPx),
    blockedAngleDesc,
  };
}
