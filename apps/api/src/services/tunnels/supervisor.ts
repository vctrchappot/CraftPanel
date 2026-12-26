import crypto from "node:crypto";
import type { spawn } from "node:child_process";
import { TunnelHost, type RuntimeAgent, type TunnelLine, type TunnelProcess, type TunnelRunner, type TunnelSpec } from "@craftpanel/server-runtime";
import { Queues } from "./shared";

export interface TunnelHandler {
  /** The program runs: just started, or picked up from before a dashboard restart. */
  opened?(process: { openedAt: number }): void;
  line(line: TunnelLine): void;
  exit(process: TunnelProcess): void;
}

export const specKey = (spec: unknown) => crypto.createHash("sha256").update(JSON.stringify(spec)).digest("hex");

/**
 * Runs tunnel programs in the runtime service, so they stay open while the dashboard restarts, and picks them up again
 * afterwards. With a runtime that can't do that (older, or none in development), the dashboard runs them itself.
 */
export class TunnelSupervisor {
  private own: TunnelHost;
  private handlers = new Map<string, TunnelHandler>();
  private heard = new WeakSet<TunnelRunner>();
  private queues = new Queues();

  constructor(private agent: RuntimeAgent, dataDir: string, opts: { spawn?: typeof spawn } = {}) {
    this.own = new TunnelHost(dataDir, opts);
  }

  /** Whether tunnels outlive this dashboard. */
  get persistent() { return this.agent.tunnelRunner !== null; }

  private runner(): TunnelRunner {
    const runner = this.agent.tunnelRunner ?? this.own;
    if (!this.heard.has(runner)) {
      this.heard.add(runner);
      runner.on("line", (id, line) => this.handlers.get(id)?.line(line));
      runner.on("exit", (process) => this.handlers.get(process.id)?.exit(process));
    }
    return runner;
  }

  /** Picks up a running tunnel with the same key; false when there is none. */
  adopt(id: string, key: string, handler: TunnelHandler): boolean {
    const found = this.runner().list().find((t) => t.id === id && t.running && t.key === key);
    if (!found) return false;
    this.handlers.set(id, handler);
    handler.opened?.(found);
    for (const line of found.lines) handler.line(line);
    return true;
  }

  /** Runs `spec`, replacing a tunnel with the same id and another key. */
  async run(id: string, key: string, spec: TunnelSpec, handler: TunnelHandler): Promise<void> {
    await this.queues.run(id, async () => {
      if (this.adopt(id, key, handler)) return;
      this.handlers.delete(id);
      const runner = this.runner();
      if (runner.list().some((t) => t.id === id)) await runner.close(id);
      this.handlers.set(id, handler);
      handler.opened?.({ openedAt: Date.now() });
      try {
        await runner.open(id, key, spec);
      } catch (err) {
        if (this.handlers.get(id) === handler) this.handlers.delete(id);
        throw err;
      }
    });
  }

  close(id: string): Promise<void> {
    this.handlers.delete(id);
    return this.queues.run(id, async () => {
      // Unreachable runtime: closeUnclaimed() ends the tunnel after the reconnection.
      if (this.runner().list().some((t) => t.id === id)) await this.runner().close(id).catch(() => undefined);
    });
  }

  ids(): string[] { return this.runner().list().filter((t) => t.running).map((t) => t.id); }

  /** Ends tunnels nobody wants any more, e.g. switched off while the runtime was unreachable. */
  async closeUnclaimed() {
    for (const { id } of this.runner().list()) if (!this.handlers.has(id)) await this.close(id);
    // The runtime took over from this process.
    if (this.persistent) await this.own.closeAll();
  }

  /** `all`: also those in the runtime, which otherwise stay open for the next dashboard. */
  async stop(all: boolean) {
    const ids = all ? this.runner().list().map((t) => t.id) : [];
    this.handlers.clear();
    for (const id of ids) await this.close(id);
    await this.own.closeAll();
  }
}
