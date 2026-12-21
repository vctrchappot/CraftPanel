import { EventEmitter } from "node:events";
import {
  AGENT_COMMAND_TTL_MS,
  AGENT_MAX_FRAME_BYTES,
  emptyRuntimeInfo,
  type AgentCallMessage,
  type AgentEventMessage,
  type AgentReplyMessage,
  type AgentSnapshotMessage,
  type AgentEvents,
  type IsolationStatus,
  type LaunchSpec,
  type LimitSupport,
  type ResourceLimits,
  type RuntimeAgent,
  type RuntimeSnapshot,
} from "@craftpanel/server-runtime";
import { AppError, type ConsoleLine, type ServerSoftware, type ServerStatus } from "@craftpanel/shared";

type RuntimePathAccess = Awaited<ReturnType<RuntimeAgent["checkPaths"]>>;

export interface AgentTransport {
  readonly open: boolean;
  send(message: object): boolean;
  close(code?: number, reason?: string): void;
}

/**
 * Control-API-side proxy for a remote host's `RuntimeService`, tunneled over
 * the authenticated outbound agent WebSocket. Mirrors `RuntimeClient` semantics:
 * no command queueing, no automatic retries across disconnects, and snapshot
 * replay on every reconnect.
 */
export class RemoteRuntimeAgent extends EventEmitter<AgentEvents> implements RuntimeAgent {
  connected = false;
  identity: { protocol: number; build: string; isolation?: IsolationStatus; limits?: LimitSupport } | null = null;
  private transport: AgentTransport | null = null;
  private session = "";
  private sequence = 0;
  private snapshots = new Map<string, RuntimeSnapshot>();
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private watches = new Map<string, number>();

  constructor(readonly hostId: string) {
    super();
  }

  attach(
    transport: AgentTransport,
    session: string,
    identity: { protocol: number; build: string; isolation?: IsolationStatus; limits?: LimitSupport },
  ): void {
    this.detach();
    this.transport = transport;
    this.session = session;
    this.sequence = 0;
    this.identity = identity;
    this.snapshots.clear();
    this.connected = true;
    this.emit("connection", true);
    for (const id of this.watches.keys()) {
      void this.call("runtime.watch", id).catch(() => undefined);
    }
  }

  detach(reason = "The remote host connection is unavailable"): void {
    const wasConnected = this.connected;
    this.connected = false;
    this.transport = null;
    this.session = "";
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(this.unavailable(reason));
    }
    this.pending.clear();
    if (wasConnected) this.emit("connection", false);
  }

  private unavailable(message?: string) {
    return new AppError(
      503,
      "host_disconnected",
      message ?? `Host "${this.hostId}" is disconnected`,
      "Server state is unknown. Commands are not queued. Check the actual state after the host reconnects before trying again.",
    );
  }

  private assertConnected() {
    if (!this.connected || !this.transport?.open) throw this.unavailable();
  }

  handleSnapshot(msg: AgentSnapshotMessage): void {
    if (!this.connected || msg.session !== this.session) return;
    const s = msg.snapshot;
    this.snapshots.set(s.id, { ...s, lines: s.lines ?? this.snapshots.get(s.id)?.lines ?? [] });
  }

  handleEvent(msg: AgentEventMessage): void {
    if (!this.connected || msg.session !== this.session) return;
    const s = msg.snapshot;
    const old = this.snapshots.get(s.id);
    s.lines = old?.lines ?? [];
    if (msg.event === "lines") {
      const lines = (msg.args as [string, ConsoleLine[]])[1] ?? [];
      s.lines = [...s.lines, ...lines].slice(-2000);
    }
    this.snapshots.set(s.id, s);
    const emit = this.emit.bind(this) as (event: string, ...args: unknown[]) => boolean;
    emit(msg.event, ...msg.args);
  }

  handleReply(msg: AgentReplyMessage): void {
    if (!this.connected || msg.session !== this.session) return;
    const p = this.pending.get(msg.seq);
    if (!p) return;
    this.pending.delete(msg.seq);
    clearTimeout(p.timer);
    if (typeof msg.error === "string") {
      p.reject(new AppError(msg.status && msg.status >= 400 && msg.status < 600 ? msg.status : 409, msg.errorCode ?? "runtime_rejected", msg.error));
    } else {
      p.resolve(msg.result);
    }
  }

  /**
   * Multiplexed RPC call over the authenticated agent session. Used by both
   * `RuntimeAgent` methods (`runtime.*`) and host-level capabilities (`telemetry.*`, `network.*`, etc.).
   */
  call(method: string, id = "", extra: Record<string, unknown> = {}, waitMs = 10_000): Promise<unknown> {
    this.assertConnected();
    const seq = ++this.sequence;
    const frame: AgentCallMessage = {
      type: "call",
      session: this.session,
      seq,
      deadline: Date.now() + AGENT_COMMAND_TTL_MS,
      method,
      ...(id ? { id } : {}),
      ...extra,
    };
    if (Buffer.byteLength(JSON.stringify(frame)) > AGENT_MAX_FRAME_BYTES) {
      return Promise.reject(new AppError(413, "frame_too_large", "Agent command frame exceeds maximum size"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const transport = this.transport;
        this.detach("The remote host did not answer in time");
        transport?.close(4008, "RPC timeout");
      }, waitMs);
      this.pending.set(seq, { resolve, reject, timer });
      const sent = this.transport?.send(frame) ?? false;
      if (!sent) {
        this.pending.delete(seq);
        clearTimeout(timer);
        reject(this.unavailable());
      }
    });
  }

  async start(id: string, spec: LaunchSpec & { software: ServerSoftware; autoStart?: boolean }) {
    await this.call("runtime.start", id, { spec }, 120_000);
  }
  async checkPaths(directory: string, javaPath: string) {
    return (await this.call("runtime.checkPaths", "", { directory, javaPath }, 15_000)) as RuntimePathAccess;
  }
  async configure(id: string, spec: LaunchSpec & { software: ServerSoftware; autoStart?: boolean }) {
    await this.call("runtime.configure", id, { spec });
  }
  async stop(id: string, timeoutMs = 90_000) {
    return (await this.call("runtime.stop", id, { timeoutMs }, timeoutMs + 5000)) as boolean;
  }
  async kill(id: string) {
    await this.call("runtime.kill", id);
  }
  async share(id: string, path?: string) {
    await this.call("runtime.share", id, { path }, 120_000);
  }
  async setLimits(id: string, limits: ResourceLimits) {
    await this.call("runtime.limits", id, { limits });
  }
  async send(id: string, command: string) {
    await this.call("runtime.send", id, { command });
  }
  async query(id: string, command: string, pattern: RegExp, opts: { timeoutMs?: number; swallow?: RegExp } = {}) {
    const result = (await this.call(
      "runtime.query",
      id,
      {
        command,
        pattern: { source: pattern.source, flags: pattern.flags },
        timeoutMs: opts.timeoutMs,
        swallow: opts.swallow ? { source: opts.swallow.source, flags: opts.swallow.flags } : undefined,
      },
      (opts.timeoutMs ?? 3000) + 5000,
    )) as { values: string[]; index: number; input: string; groups?: Record<string, string> } | null;
    return result ? (Object.assign(result.values, { index: result.index, input: result.input, groups: result.groups }) as RegExpExecArray) : null;
  }
  status(id: string): ServerStatus {
    return this.connected ? this.snapshots.get(id)?.status ?? "stopped" : "unknown";
  }
  owns(id: string) {
    this.assertConnected();
    return this.snapshots.get(id)?.registered ?? false;
  }
  serverIds() {
    this.assertConnected();
    return [...this.snapshots.keys()];
  }
  info(id: string) {
    return this.connected ? this.snapshots.get(id)?.info ?? emptyRuntimeInfo() : emptyRuntimeInfo();
  }
  history(id: string, limit = 2000) {
    return (this.snapshots.get(id)?.lines ?? []).slice(-limit);
  }
  latestMetrics(id: string) {
    return this.connected ? this.snapshots.get(id)?.metrics ?? null : null;
  }
  isRunning(id: string) {
    this.assertConnected();
    return this.snapshots.get(id)?.alive ?? false;
  }
  watch(id: string) {
    this.watches.set(id, (this.watches.get(id) ?? 0) + 1);
    if (this.connected) void this.call("runtime.watch", id).catch(() => undefined);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.watches.get(id) ?? 1) - 1;
      if (count > 0) this.watches.set(id, count);
      else {
        this.watches.delete(id);
        if (this.connected) void this.call("runtime.unwatch", id).catch(() => undefined);
      }
    };
  }
  async probeOrphan(pid: number) {
    return (await this.call("runtime.probeOrphan", "", { pid })) as boolean;
  }
  async terminatePid(pid: number, force: boolean) {
    return (await this.call("runtime.terminatePid", "", { pid, force })) as boolean;
  }
  async forget(id: string) {
    await this.call("runtime.forget", id);
    this.snapshots.delete(id);
  }
  async configureAutoStart(id: string, value: boolean) {
    await this.call("runtime.autoStart", id, { value });
  }
  async stopAll(timeoutMs = 90_000) {
    return (await this.call("runtime.stopAll", "", { timeoutMs }, timeoutMs + 5000)) as { id: string; stopped: boolean }[];
  }
  async disconnect() {
    const transport = this.transport;
    this.detach();
    transport?.close(1000, "Dashboard shutting down");
  }
  async shutdown(timeoutMs?: number) {
    await this.stopAll(timeoutMs);
  }
}
