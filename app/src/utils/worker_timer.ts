/**
 * Background-tab-resilient timers backed by an inline Web Worker.
 *
 * Chrome throttles main-thread setTimeout/setInterval in hidden tabs to >= 1000ms
 * when no Document PiP / media stream keeps the tab foregrounded. Web Worker
 * timers are NOT subject to the 1000ms background clamp, ensuring visual servo
 * budgets, joystick ramps, and agent ticks stay accurate even when the user
 * switches to other apps or tabs.
 */

let worker: Worker | null = null;
let initAttempted = false;
let nextId = 1;
const callbacks = new Map<number, () => void>();

function ensureWorker(): Worker | null {
  if (initAttempted) return worker;
  initAttempted = true;
  if (typeof Worker === "undefined" || typeof Blob === "undefined") {
    return null;
  }
  try {
    const src = `
      const timers = new Map();
      self.onmessage = (e) => {
        const d = e.data;
        if (d.cmd === "set") {
          const t = setTimeout(() => {
            timers.delete(d.id);
            self.postMessage(d.id);
          }, d.ms);
          timers.set(d.id, t);
        } else if (d.cmd === "clear") {
          const t = timers.get(d.id);
          if (t !== undefined) {
            clearTimeout(t);
            timers.delete(d.id);
          }
        }
      };
    `;
    const blob = new Blob([src], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    const w = new Worker(url);
    URL.revokeObjectURL(url);
    w.onmessage = (e: MessageEvent<number>) => {
      const id = e.data;
      const fn = callbacks.get(id);
      if (fn) {
        callbacks.delete(id);
        fn();
      }
    };
    w.onerror = () => {
      worker = null;
    };
    worker = w;
  } catch {
    worker = null;
  }
  return worker;
}

const fallbackTimers = new Map<number, number>();

export function workerSetTimeout(fn: () => void, ms: number): number {
  const id = nextId++;
  const delay = Math.max(0, Math.round(ms));
  const w = ensureWorker();
  if (w) {
    callbacks.set(id, fn);
    w.postMessage({ cmd: "set", id, ms: delay });
  } else {
    const t = window.setTimeout(() => {
      fallbackTimers.delete(id);
      fn();
    }, delay);
    fallbackTimers.set(id, t);
  }
  return id;
}

export function workerClearTimeout(id: number): void {
  if (callbacks.has(id)) {
    callbacks.delete(id);
    worker?.postMessage({ cmd: "clear", id });
  }
  const fb = fallbackTimers.get(id);
  if (fb !== undefined) {
    window.clearTimeout(fb);
    fallbackTimers.delete(id);
  }
}

export function workerSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    workerSetTimeout(resolve, ms);
  });
}
