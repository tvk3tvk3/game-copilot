export interface LedgerEntry {
  at: number;
  layer: "L0" | "L1" | "L2";
  text: string;
}

/**
 * Unified Episode Ledger shared across L0 (micro-skills), L1 (visual template cache), and L2 (VLM).
 * Guarantees zero context fragmentation when local scripts execute multiple steps between VLM calls.
 */
export class EpisodeLedger {
  private entries: LedgerEntry[] = [];
  private readonly maxEntries = 24;

  record(layer: "L0" | "L1" | "L2", text: string) {
    this.entries.push({ at: Date.now(), layer, text });
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(-this.maxEntries);
    }
  }

  clear() {
    this.entries = [];
  }

  /** Compact formatted timeline of recent actions for VLM context injection. */
  formatRecent(limit = 8): string {
    if (this.entries.length === 0) return "无";
    const recent = this.entries.slice(-limit);
    return recent.map((e) => `[${e.layer}] ${e.text}`).join(" -> ");
  }
}
