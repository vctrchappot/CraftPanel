import { EventEmitter } from "node:events";
import {
  emptyRuntimeInfo,
  type AgentEvents,
  type IsolationStatus,
  type LaunchSpec,
  type LimitSupport,
  type ResourceLimits,
  type RuntimeAgent,
} from "@craftpanel/server-runtime";
import { AppError, LOCAL_HOST_ID, type ConsoleLine, type ServerSoftware, type ServerStatus } from "@craftpanel/shared";
import type { HostClient, HostRegistry } from "./hosts";

type Spec = LaunchSpec & { software: ServerSoftware; autoStart?: boolean };

/**
 * The runtime view the rest of the API works with: every call is routed by server id to
 * the {@link RuntimeAgent} of the host that server lives on (the local one, or a remote
 * host's agent connection), and the events of all hosts arrive merged.
 *
 * Reads never throw for a disconnected host (its servers are "unknown" and not running);
 * mutations answer `503 host_disconnected` and are never queued.
 */
export class RoutingRuntimeAgent extends EventEmitter<AgentEvents> implements RuntimeAgent {
  private hostIds = new Map<string, string>();
  private watches = new Map<string, number>();
  private detachers = new Map<string, () => void>();
  private hostConnectionListeners = new Set<(hostId: string, connected: boolean) => void>();

  constructor(
    private local: RuntimeAgent,
    private hosts: HostRegistry,
  ) {
    super();
    this.bind(LOCAL_HOST_ID, local);
    hosts.onRegister((client) => {
      this.bind(client.id, client.runtime);
      // The reconnected agent object starts without our watches; put them back.
      for (const [serverId, count] of this.watches) {
        if (count > 0 && this.hostOf(serverId) === client.id) void client.runtime.watch(serverId);
      }
    });
    hosts.onUnregister((hostId) => this.unbind(hostId));
  }

  private bind(hostId: string, agent: RuntimeAgent) {
    this.unbind(hostId);
    const forward = <E extends keyof AgentEvents>(event: E) => {
      const fn = (...args: AgentEvents[E]) => {
        const emit = this.emit.bind(this) as (event: string, ...args: unknown[]) => boolean;
        emit(event, ...args);
      };
      (agent as EventEmitter).on(event, fn as never);
      return () => (agent as EventEmitter).off(event, fn as never);
    };
    const onConnection = (connected: boolean) => {
      for (const listener of this.hostConnectionListeners) listener(hostId, connected);
    };
    (agent as EventEmitter).on("connection", onConnection as never);
    const offs = (["connection", "status", "lines", "metrics", "players", "signal", "exit"] as (keyof AgentEvents)[]).map((e) => forward(e));
    this.detachers.set(hostId, () => {
      offs.forEach((off) => off());
      (agent as EventEmitter).off("connection", onConnection as never);
    });
  }

  private unbind(hostId: string) {
    this.detachers.get(hostId)?.();
    this.detachers.delete(hostId);
  }

  /** Fires when the runtime of one host connects or loses its connection. */
  onHostConnection(listener: (hostId: string, connected: boolean) => void): void {
    this.hostConnectionListeners.add(listener);
  }

  // ---- assignment -------------------------------------------------------------

  assign(serverId: string, hostId: string | null | undefined) {
    this.hostIds.set(serverId, hostId || LOCAL_HOST_ID);
  }
  unassign(serverId: string) {
    this.hostIds.delete(serverId);
  }
  hostOf(serverId: string): string {
    return this.hostIds.get(serverId) ?? LOCAL_HOST_ID;
  }

  /** The host's agent while it is connected, otherwise null. */
  private agentIfConnected(serverId: string): RuntimeAgent | null {
    const client: HostClient | undefined = this.hosts.get(this.hostOf(serverId));
    return client && client.connected ? client.runtime : null;
  }
  private agentFor(serverId: string): RuntimeAgent {
    const client = this.hosts.require(this.hostOf(serverId));
    if (!client.connected) {
      throw new AppError(503, "host_disconnected", `Host "${client.id}" is disconnected`, "Server state is unknown. Commands are not queued. Check the actual state after the host reconnects before trying again.");
    }
    return client.runtime;
  }

  /** Whether the host this server lives on is reachable right now. */
  connectedFor(serverId: string): boolean {
    return this.agentIfConnected(serverId) !== null;
  }
  isLocal(serverId: string): boolean {
    return this.hostOf(serverId) === LOCAL_HOST_ID;
  }
  /** What the server's host runtime reported about itself (isolation, limits). */
  identityFor(serverId: string) {
    return this.agentIfConnected(serverId)?.identity ?? null;
  }

  // ---- RuntimeAgent (local view for host-wide questions) ------------------------

  get connected(): boolean {
    return this.local.connected;
  }
  get identity(): { protocol: number; build: string; isolation?: IsolationStatus; limits?: LimitSupport } | null {
    return this.local.identity;
  }
  checkPaths(directory: string, javaPath: string) {
    return this.local.checkPaths(directory, javaPath);
  }
  serverIds(): string[] {
    const ids = new Set(this.local.connected ? this.local.serverIds() : []);
    for (const c of this.hosts.connected()) if (c.id !== LOCAL_HOST_ID) for (const id of c.runtime.serverIds()) ids.add(id);
    return [...ids];
  }

  // ---- RuntimeAgent (per server) ------------------------------------------------

  owns(serverId: string): boolean {
    return this.agentIfConnected(serverId)?.owns(serverId) ?? false;
  }
  isRunning(serverId: string): boolean {
    return this.agentIfConnected(serverId)?.isRunning(serverId) ?? false;
  }
  status(serverId: string): ServerStatus {
    return this.agentIfConnected(serverId)?.status(serverId) ?? "unknown";
  }
  info(serverId: string) {
    return this.agentIfConnected(serverId)?.info(serverId) ?? emptyRuntimeInfo();
  }
  history(serverId: string, limit?: number): ConsoleLine[] {
    return this.hosts.get(this.hostOf(serverId))?.runtime.history(serverId, limit) ?? [];
  }
  latestMetrics(serverId: string) {
    return this.agentIfConnected(serverId)?.latestMetrics(serverId) ?? null;
  }
  start(serverId: string, spec: Spec) {
    return this.agentFor(serverId).start(serverId, spec);
  }
  configure(serverId: string, spec: Spec) {
    return this.agentFor(serverId).configure(serverId, spec);
  }
  stop(serverId: string, timeoutMs?: number) {
    return this.agentFor(serverId).stop(serverId, timeoutMs);
  }
  kill(serverId: string) {
    return this.agentFor(serverId).kill(serverId);
  }
  share(serverId: string, path?: string) {
    return this.agentFor(serverId).share(serverId, path);
  }
  setLimits(serverId: string, limits: ResourceLimits) {
    return this.agentFor(serverId).setLimits(serverId, limits);
  }
  send(serverId: string, command: string) {
    return this.agentFor(serverId).send(serverId, command);
  }
  query(serverId: string, command: string, pattern: RegExp, opts?: { timeoutMs?: number; swallow?: RegExp }) {
    return this.agentFor(serverId).query(serverId, command, pattern, opts);
  }
  async forget(serverId: string) {
    await this.agentFor(serverId).forget(serverId);
    this.watches.delete(serverId);
    this.unassign(serverId);
  }
  configureAutoStart(serverId: string, enabled: boolean) {
    return this.agentFor(serverId).configureAutoStart(serverId, enabled);
  }
  watch(serverId: string): () => void {
    this.watches.set(serverId, (this.watches.get(serverId) ?? 0) + 1);
    const hostId = this.hostOf(serverId);
    let release = this.agentIfConnected(serverId)?.watch(serverId) ?? null;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.watches.get(serverId) ?? 1) - 1;
      if (count > 0) this.watches.set(serverId, count);
      else this.watches.delete(serverId);
      // A watch taken on a connection that has since been replaced was dropped with it.
      if (release && this.hosts.get(hostId)?.connected) release();
      release = null;
    };
  }

  /** Orphan handling takes a PID, so the caller names the server it belongs to. */
  probeOrphanOf(serverId: string, pid: number) {
    return this.agentFor(serverId).probeOrphan(pid);
  }
  terminatePidOf(serverId: string, pid: number, force: boolean) {
    return this.agentFor(serverId).terminatePid(pid, force);
  }
  /** Local PIDs only: use {@link probeOrphanOf} for a server on another host. */
  probeOrphan(pid: number) {
    return this.local.probeOrphan(pid);
  }
  terminatePid(pid: number, force: boolean) {
    return this.local.terminatePid(pid, force);
  }

  // ---- host-wide lifecycle ------------------------------------------------------

  /** Stops the servers of every connected host. */
  async stopAll(timeoutMs?: number) {
    const results = await Promise.allSettled(this.hosts.connected().map((c) => c.runtime.stopAll(timeoutMs)));
    return results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  }
  /** Shuts down the local runtime only: servers on remote hosts keep running with their agents. */
  shutdown(timeoutMs?: number) {
    return this.local.shutdown(timeoutMs);
  }
  disconnect() {
    return this.local.disconnect();
  }
}
