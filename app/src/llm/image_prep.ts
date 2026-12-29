/**
 * Fast browser-side image downsampling (360x640 JPEG Q60) & lightweight frame diff.
 * Cuts VLM visual tokens by ~75% and detects stuck/no-op actions.
 */

export interface PreparedFrame {
  base64Jpeg: string;
  bytesLen: number;
  lumaGrid: Uint8Array; // 36x64 grayscale thumbnail for fast diffing
}

let workCanvas: HTMLCanvasElement | null = null;
let diffCanvas: HTMLCanvasElement | null = null;

function getWorkCanvas(w: number, h: number): HTMLCanvasElement {
  if (!workCanvas) {
    workCanvas = document.createElement("canvas");
  }
  if (workCanvas.width !== w || workCanvas.height !== h) {
    workCanvas.width = w;
    workCanvas.height = h;
  }
  return workCanvas;
}

function getDiffCanvas(): HTMLCanvasElement {
  if (!diffCanvas) {
    diffCanvas = document.createElement("canvas");
    diffCanvas.width = 36;
    diffCanvas.height = 64;
  }
  return diffCanvas;
}

export async function prepareVlmFrame(
  jpegBytes: Uint8Array,
  targetW = 360,
  targetH = 640,
  quality = 0.66,
): Promise<PreparedFrame> {
  const blob = new Blob([jpegBytes.slice().buffer], { type: "image/jpeg" });
  const bmp = await createImageBitmap(blob);
  try {
    // Compute clean grayscale diff BEFORE drawing grid overlay
    const dc = getDiffCanvas();
    const dctx = dc.getContext("2d", { willReadFrequently: true })!;
    dctx.drawImage(bmp, 0, 0, dc.width, dc.height);
    const rgba = dctx.getImageData(0, 0, dc.width, dc.height).data;
    const lumaGrid = new Uint8Array(dc.width * dc.height);
    for (let i = 0, p = 0; i < lumaGrid.length; i++, p += 4) {
      lumaGrid[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
    }

    // Draw image + subtle 10x10 coordinate ruler grid (0.1..0.9) for accurate VLM grounding
    const wc = getWorkCanvas(targetW, targetH);
    const wctx = wc.getContext("2d")!;
    wctx.drawImage(bmp, 0, 0, wc.width, wc.height);
    wctx.save();
    wctx.strokeStyle = "rgba(0, 255, 160, 0.32)";
    wctx.lineWidth = 1;
    wctx.font = targetW >= 500 ? "bold 13px sans-serif" : "bold 11px sans-serif";
    const boxW = targetW >= 500 ? 24 : 20;
    const boxH = targetW >= 500 ? 15 : 13;
    for (let i = 1; i < 10; i++) {
      const gx = Math.round((wc.width * i) / 10);
      const gy = Math.round((wc.height * i) / 10);
      wctx.beginPath();
      wctx.moveTo(gx, 0);
      wctx.lineTo(gx, wc.height);
      wctx.moveTo(0, gy);
      wctx.lineTo(wc.width, gy);
      wctx.stroke();

      const label = (i / 10).toFixed(1);
      wctx.fillStyle = "rgba(0, 0, 0, 0.65)";
      wctx.fillRect(gx + 1, 2, boxW, boxH);
      wctx.fillRect(2, gy + 1, boxW, boxH);
      wctx.fillStyle = "#fde047";
      wctx.fillText(label, gx + 2, boxH - 1);
      wctx.fillText(label, 3, gy + boxH - 2);
    }
    wctx.restore();

    const dataUrl = wc.toDataURL("image/jpeg", quality);
    const base64Jpeg = dataUrl.slice(dataUrl.indexOf(",") + 1);

    return {
      base64Jpeg,
      bytesLen: Math.round((base64Jpeg.length * 3) / 4),
      lumaGrid,
    };
  } finally {
    bmp.close();
  }
}

/** Mean absolute difference (0..255) between two 36x64 luma grids. */
export function frameDiffMae(a: Uint8Array | null, b: Uint8Array): number {
  if (!a || a.length !== b.length) return 255;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return Math.round((sum / a.length) * 100) / 100;
}
