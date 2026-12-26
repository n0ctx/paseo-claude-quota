import type { Harness } from "../shared/quota.ts";
import type { Health } from "../shared/snapshot.ts";

/** Collectors save within moments, and Codex files are read every three seconds. */
const SETTLE_MS = 6000;

/** The harness behind each of Paseo's providers. */
export const harnessOf = (provider: string): Harness | undefined =>
  new Map<string, Harness>([["claude", "claude-code"], ["codex", "codex"], ["pi", "pi"]]).get(provider);

/**
 * Whether collecting works, judged by what finished replies brought. What this process remembers is
 * not enough: a session opened before a restart of the plugin can still have its collector.
 */
export class CollectorHealth {
  private readonly states = new Map<Harness, Health>();
  /** Whether each session was opened with a collector. One from before a restart is not here. */
  private readonly sessions = new Map<string, boolean>();
  private readonly started = new Map<string, number>();
  /** Replies in a row without numbers. One can be a local command, which has none. */
  private readonly misses = new Map<string, number>();
  /** The session a complaint is about, which ends with it. */
  private readonly blamed = new Map<Harness, string>();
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
    this.blamed.delete(harness);
    for (const listener of this.listeners) listener();
  }

  /** Forgets what was found while the harness is off, when nothing is collected. */
  off(harness: Harness): void {
    if (this.of(harness) !== "unsupported") this.set(harness, "waiting");
  }

  opened(harness: Harness, agentId: string, collected: boolean): void {
    this.sessions.set(agentId, collected);
    this.misses.delete(agentId);
    if (this.blamed.get(harness) === agentId || (collected && this.of(harness) === "failed")) this.off(harness);
  }

  closed(agentId: string): void {
    for (const map of [this.sessions, this.started, this.misses]) map.delete(agentId);
    for (const [harness, blamed] of this.blamed) if (blamed === agentId) this.off(harness);
  }

  turnStarted(agentId: string, now = Date.now()): void {
    this.started.set(agentId, now);
  }

  /** Call for a reply that finished normally, on a harness that is on and a model whose quota it reports. */
  async turnFinished(harness: Harness, agentId: string): Promise<void> {
    const startedAt = this.started.get(agentId);
    if (startedAt === undefined || this.of(harness) === "unsupported") return;
    await new Promise((resolve) => setTimeout(resolve, this.settleMs).unref());
    // Closed or answering again: the next reply tells.
    if (this.started.get(agentId) !== startedAt) return;
    if ((await this.newestAt(harness)) >= startedAt) {
      this.misses.delete(agentId);
      return this.set(harness, "working");
    }
    const misses = (this.misses.get(agentId) ?? 0) + 1;
    this.misses.set(agentId, misses);
    const uncollected = harness !== "codex" && !this.sessions.get(agentId);
    // Known to have no collector, so one reply is enough. A failure to prepare one says more.
    const certain = uncollected && this.sessions.has(agentId);
    if (this.of(harness) === "failed" || (misses < 2 && !certain)) return;
    this.set(harness, uncollected ? "reopen" : "silent");
    this.blamed.set(harness, agentId);
  }
}
