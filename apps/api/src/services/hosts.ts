import os from "node:os";
import { asc, eq, hosts, type Database } from "@craftpanel/database";
import { isPortAvailable, lanAddresses } from "@craftpanel/network";
import { detectHost, freeDiskSpace, ServerSandbox, type HostInfo, type RuntimeAgent } from "@craftpanel/server-runtime";
import { AppError, LOCAL_HOST_ID, type HostKind, type HostMetrics, type HostSummary } from "@craftpanel/shared";

export interface HostTelemetry {
  hostInfo(): Promise<HostInfo>;
  diskSpace(targetPath: string): Promise<{ total: number; free: number } | null>;
  sample(): Promise<HostMetrics>;
}

export interface HostNetwork {
  isPortAvailable(port: number, host?: string): Promise<boolean>;
  /** The host's own network addresses, for telling players how to reach its servers. */
  addresses(): Promise<ReturnType<typeof lanAddresses>>;
}

/**
 * Operations bound to one physical or virtual machine hosting Minecraft servers.
 * `RuntimeAgent` stays focused on process ownership; `HostClient` covers the
 * surrounding host capabilities (telemetry, disk checks, ports and sandboxed files).
 */
export interface HostClient {
  readonly id: string;
  readonly kind: HostKind;
  readonly runtime: RuntimeAgent;
  readonly connected: boolean;
  readonly telemetry: HostTelemetry;
  readonly network: HostNetwork;
  sandbox(directory: string, onDenied?: (rel: string) => Promise<void>): ServerSandbox;
}

function cpuTotals() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** Default host client representing the machine running the Control API. */
export class LocalHostClient implements HostClient {
  readonly id = LOCAL_HOST_ID;
  readonly kind: HostKind = "local";
  /** The local host is reachable while the local runtime is. */
  get connected(): boolean {
    return this.runtime.connected;
  }
  private prevCpu: { idle: number; total: number } | null = cpuTotals();

  constructor(
    readonly runtime: RuntimeAgent,
    private dataDir: string,
    private now: () => number = Date.now,
  ) {}

  readonly telemetry: HostTelemetry = {
    hostInfo: async () => detectHost(),
    diskSpace: async (targetPath: string) => freeDiskSpace(targetPath).catch(() => null),
    sample: async (): Promise<HostMetrics> => {
      const cur = cpuTotals();
      let cpuPercent: number | null = null;
      if (this.prevCpu) {
        const totalDelta = cur.total - this.prevCpu.total;
        const idleDelta = cur.idle - this.prevCpu.idle;
        if (totalDelta > 0) cpuPercent = Math.max(0, Math.min(100, Math.round(((totalDelta - idleDelta) / totalDelta) * 1000) / 10));
      }
      this.prevCpu = cur;
      const host = detectHost();
      const memoryTotalBytes = host.memoryBytes;
      const memoryFreeBytes = Math.min(os.freemem(), memoryTotalBytes);
      const memoryUsedBytes = Math.max(0, memoryTotalBytes - memoryFreeBytes);
      const disk = await freeDiskSpace(this.dataDir).catch(() => null);
      return {
        ts: this.now(),
        cpuPercent,
        memoryUsedBytes,
        memoryTotalBytes,
        diskUsedBytes: disk ? Math.max(0, disk.total - disk.free) : null,
        diskTotalBytes: disk?.total ?? null,
      };
    },
  };

  readonly network: HostNetwork = {
    isPortAvailable: (port: number, host?: string) => isPortAvailable(port, host),
    addresses: async () => lanAddresses(),
  };

  sandbox(directory: string, onDenied?: (rel: string) => Promise<void>): ServerSandbox {
    return new ServerSandbox(directory, onDenied);
  }
}

/**
 * Tracks all known hosts (the always-present `"local"` host plus any remote
 * agents registered later) and resolves the {@link HostClient} for a server.
 */
export class HostRegistry {
  private clients = new Map<string, HostClient>();
  private registerListeners = new Set<(client: HostClient) => void>();
  private unregisterListeners = new Set<(hostId: string) => void>();

  constructor(
    private db: Database,
    local: HostClient,
    private now: () => number = Date.now,
  ) {
    this.clients.set(LOCAL_HOST_ID, local);
  }

  get local(): HostClient {
    return this.clients.get(LOCAL_HOST_ID)!;
  }

  /** Ensures the `"local"` host row exists and refreshes its detected hardware metadata. */
  async ensureLocalHost(): Promise<void> {
    const info = await this.local.telemetry.hostInfo();
    const ts = this.now();
    const identity = this.local.runtime.identity;
    await this.db
      .insert(hosts)
      .values({
        id: LOCAL_HOST_ID,
        name: os.hostname() || "This machine",
        kind: "local",
        status: "online",
        hostInfoJson: JSON.stringify(info),
        isolationJson: identity?.isolation ? JSON.stringify(identity.isolation) : null,
        limitsJson: identity?.limits ? JSON.stringify(identity.limits) : null,
        runtimeProtocol: identity?.protocol ?? null,
        runtimeBuild: identity?.build ?? null,
        lastSeenAt: ts,
        enabled: true,
        createdAt: ts,
        updatedAt: ts,
      })
      .onConflictDoUpdate({
        target: hosts.id,
        set: {
          status: "online",
          hostInfoJson: JSON.stringify(info),
          isolationJson: identity?.isolation ? JSON.stringify(identity.isolation) : null,
          limitsJson: identity?.limits ? JSON.stringify(identity.limits) : null,
          runtimeProtocol: identity?.protocol ?? null,
          runtimeBuild: identity?.build ?? null,
          lastSeenAt: ts,
          updatedAt: ts,
        },
      });
  }

  get(hostId: string | null | undefined): HostClient | undefined {
    return this.clients.get(hostId || LOCAL_HOST_ID);
  }

  require(hostId: string | null | undefined): HostClient {
    const id = hostId || LOCAL_HOST_ID;
    const client = this.clients.get(id);
    if (!client) {
      throw new AppError(
        503,
        "host_disconnected",
        `Host "${id}" is not connected`,
        "Check that the remote CraftPanel agent is running and paired.",
      );
    }
    return client;
  }

  forServer(server: { hostId?: string | null }): HostClient {
    return this.require(server.hostId);
  }

  all(): HostClient[] {
    return [...this.clients.values()];
  }

  connected(): HostClient[] {
    return [...this.clients.values()].filter((c) => c.connected);
  }

  register(client: HostClient): void {
    if (client.id === LOCAL_HOST_ID) throw new Error("Cannot replace the local host client");
    this.clients.set(client.id, client);
    for (const listener of this.registerListeners) listener(client);
  }

  unregister(hostId: string): void {
    if (hostId === LOCAL_HOST_ID) return;
    if (!this.clients.delete(hostId)) return;
    for (const listener of this.unregisterListeners) listener(hostId);
  }

  /** Called whenever a remote host's agent connects (before its connection event fires). */
  onRegister(listener: (client: HostClient) => void): void {
    this.registerListeners.add(listener);
  }
  onUnregister(listener: (hostId: string) => void): void {
    this.unregisterListeners.add(listener);
  }

  private names = new Map<string, string>();

  /** A host's display name, as of the last time the host list was read. */
  nameOf(hostId: string | null | undefined): string | null {
    return this.names.get(hostId || LOCAL_HOST_ID) ?? null;
  }

  async list(): Promise<HostSummary[]> {
    const rows = await this.db.select().from(hosts).orderBy(asc(hosts.kind), asc(hosts.createdAt));
    this.names = new Map(rows.map((r) => [r.id, r.name]));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      status: this.clients.get(r.id)?.connected ? "online" : r.status === "online" ? "offline" : r.status,
      keyFingerprint: r.keyFingerprint,
      agentVersion: r.agentVersion,
      runtimeProtocol: r.runtimeProtocol,
      runtimeBuild: r.runtimeBuild,
      hostInfo: r.hostInfoJson ? (JSON.parse(r.hostInfoJson) as HostSummary["hostInfo"]) : null,
      lastSeenAt: r.lastSeenAt,
      lastError: r.lastError,
      enabled: r.enabled,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  async hasRemoteHosts(): Promise<boolean> {
    const rows = await this.db.select({ id: hosts.id }).from(hosts).where(eq(hosts.kind, "remote"));
    return rows.length > 0;
  }
}
