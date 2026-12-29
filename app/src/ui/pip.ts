export interface PipCallbacks {
  onTogglePause: () => void;
  onStop: () => void;
  onPointerDown: (nx: number, ny: number) => void;
  onPointerMove: (nx: number, ny: number) => void;
  onPointerUp: (nx: number, ny: number) => void;
  onClose: () => void;
}

export class PipController {
  private win: Window | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private statusEl: HTMLElement | null = null;
  private pauseBtn: HTMLButtonElement | null = null;

  isOpen(): boolean {
    return this.win !== null && !this.win.closed;
  }

  async open(sourceCanvas: HTMLCanvasElement, cb: PipCallbacks): Promise<boolean> {
    const docPip = (
      window as unknown as {
        documentPictureInPicture?: {
          requestWindow: (opts: { width: number; height: number }) => Promise<Window>;
        };
      }
    ).documentPictureInPicture;

    if (!docPip) return false;
    if (this.isOpen()) {
      this.win?.focus();
      return true;
    }

    const w = await docPip.requestWindow({ width: 290, height: 560 });
    this.win = w;
    w.document.title = "Game Copilot · 悬浮监控";
    w.document.body.style.cssText =
      "margin:0;padding:8px;background:#0f1115;color:#e5e7eb;font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;flex-direction:column;gap:8px;height:100vh;box-sizing:border-box;";

    const bar = w.document.createElement("div");
    bar.style.cssText = "display:flex;gap:6px;align-items:center;";

    const pauseBtn = w.document.createElement("button");
    pauseBtn.textContent = "暂停 / 继续";
    pauseBtn.style.cssText =
      "flex:1;padding:5px 8px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font-size:12px;cursor:pointer;";
    pauseBtn.onclick = () => cb.onTogglePause();
    this.pauseBtn = pauseBtn;

    const stopBtn = w.document.createElement("button");
    stopBtn.textContent = "停止";
    stopBtn.style.cssText =
      "padding:5px 10px;border-radius:6px;border:1px solid #991b1b;background:#7f1d1d;color:#fff;font-size:12px;cursor:pointer;";
    stopBtn.onclick = () => cb.onStop();

    bar.append(pauseBtn, stopBtn);

    const c = w.document.createElement("canvas");
    c.width = 720;
    c.height = 1280;
    c.style.cssText =
      "width:100%;flex:1;min-height:0;object-fit:contain;background:#000;border-radius:6px;cursor:crosshair;touch-action:none;";
    c.getContext("2d")?.drawImage(sourceCanvas, 0, 0, c.width, c.height);

    let dragging = false;
    const toNorm = (ev: PointerEvent): [number, number] => {
      const rect = c.getBoundingClientRect();
      return [
        Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)),
        Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)),
      ];
    };
    c.addEventListener("pointerdown", (ev) => {
      dragging = true;
      c.setPointerCapture(ev.pointerId);
      const [nx, ny] = toNorm(ev);
      cb.onPointerDown(nx, ny);
    });
    c.addEventListener("pointermove", (ev) => {
      if (!dragging) return;
      const [nx, ny] = toNorm(ev);
      cb.onPointerMove(nx, ny);
    });
    const endDrag = (ev: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      const [nx, ny] = toNorm(ev);
      cb.onPointerUp(nx, ny);
    };
    c.addEventListener("pointerup", endDrag);
    c.addEventListener("pointercancel", endDrag);
    this.canvas = c;

    const status = w.document.createElement("div");
    status.style.cssText =
      "font-size:11px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
    status.textContent = "画中画保活运行中（点击画面可手动接管点击）";
    this.statusEl = status;

    w.document.body.append(bar, c, status);
    w.addEventListener("pagehide", () => {
      this.win = null;
      this.canvas = null;
      this.statusEl = null;
      this.pauseBtn = null;
      cb.onClose();
    });

    return true;
  }

  mirror(sourceCanvas: HTMLCanvasElement) {
    if (!this.canvas) return;
    const pctx = this.canvas.getContext("2d");
    pctx?.drawImage(sourceCanvas, 0, 0, this.canvas.width, this.canvas.height);
  }

  setStatus(text: string, agentRunning?: boolean) {
    if (this.statusEl) this.statusEl.textContent = text;
    if (this.pauseBtn && agentRunning !== undefined) {
      this.pauseBtn.textContent = agentRunning ? "暂停托管" : "继续托管";
    }
  }

  close() {
    if (this.win && !this.win.closed) {
      this.win.close();
    }
    this.win = null;
    this.canvas = null;
    this.statusEl = null;
    this.pauseBtn = null;
  }
}
