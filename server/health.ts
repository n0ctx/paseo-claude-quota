import type { Harness } from "../shared/quota.ts";
import type { Health } from "../shared/snapshot.ts";

/** Collectors save within moments, and Codex files are read every three seconds. */
const SETTLE_MS = 6000;

interface Turn {
  agentId: string;
  provider: string;
}

const HARNESS_OF: Record<string, Harness> = { claude: "claude-code", codex: "codex", pi: "pi" };

/**
 * Whether collecting works, judged by what finished replies brought. What this process remembers is
 * not enough: a session opened before a restart of the plugin can still have its collector.
 */
export class CollectorHealth {
  private readonly states = new Map<Harness, Health>();
  /** Open sessions, and whether each was opened with a collector. */
  private readonly sessions = new Map<string, boolean>();
  private readonly started = new Map<string, number>();
  /** Replies in a row without numbers. One can be a local command, which has none. */
  private readonly misses = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  /** When the newest number of a harness on this host was collected, or 0. */
  private readonly newestAt: (harness: Harness) => Promise<number>;
  private readonly settleMs: number;

  constructor(newestAt: CollectorHealth["newestAt"], settleMs = SETTLE_MS) {
    this.newestAt = newestAt;
    this.settleMs = settleMs;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  of = (harness: Harness): Health => this.states.get(harness) ?? "waiting";

  set(harness: Harness, state: Health): void {
    if (this.of(harness) === state) return;
    this.states.set(harness, state);
    for (const listener of this.listeners) listener();
  }

  opened(agentId: string, collected: boolean): void {
    this.sessions.set(agentId, collected);
    this.misses.delete(agentId);
  }

  closed(agentId: string): void {
    for (const map of [this.sessions, this.started, this.misses]) map.delete(agentId);
  }

  turnStarted(agentId: string, now = Date.now()): void {
    this.started.set(agentId, now);
  }

  /** Call for a reply that finished normally, on a model whose quota this plugin reads. */
  async turnFinished({ agentId, provider }: Turn): Promise<void> {
    const harness = HARNESS_OF[provider];
    const startedAt = this.started.get(agentId);
    if (!harness || startedAt === undefined || this.of(harness) === "unsupported") return;
    await new Promise((resolve) => setTimeout(resolve, this.settleMs).unref());
    if ((await this.newestAt(harness)) >= startedAt) {
      this.misses.delete(agentId);
      return this.set(harness, "working");
    }
    const misses = (this.misses.get(agentId) ?? 0) + 1;
    this.misses.set(agentId, misses);
    if (harness !== "codex" && !this.sessions.get(agentId)) this.set(harness, "reopen");
    else if (misses > 1) this.set(harness, "silent");
  }
}
