import crypto from "node:crypto";
import path from "node:path";
import { and, eq, hosts, servers, type Database } from "@craftpanel/database";
import {
  AGENT_HEARTBEAT_MS,
  AGENT_MAX_FRAME_BYTES,
  AGENT_PROTOCOL,
  hashPairingToken,
  isValidEd25519PublicKey,
  PAIRING_TOKEN_TTL_MS,
  publicKeyFingerprint,
  safeHexEqual,
  verifyAgentChallenge,
  type AgentEventMessage,
  type AgentHelloMessage,
  type AgentHostMetricsMessage,
  type AgentJobProgressMessage,
  type AgentReplyMessage,
  type AgentSleepWakeMessage,
  type AgentSnapshotMessage,
  type HostInfo,
  type ServerSandbox,
} from "@craftpanel/server-runtime";
import type { lanAddresses } from "@craftpanel/network";
import { AppError, badRequest, conflict, LOCAL_HOST_ID, notFound, type FileEntry, type HostKind, type HostMetrics, type HostSummary, type ServerSoftware } from "@craftpanel/shared";
import type { HostClient, HostNetwork, HostRegistry, HostTelemetry } from "./hosts";
import { RemoteRuntimeAgent, type AgentTransport } from "./remote-agent";

export interface AgentWebSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  on(event: "pong", listener: () => void): unknown;
  on(event: "message", listener: (data: Buffer | string) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: () => void): unknown;
}

interface ActiveSession {
  hostId: string;
  session: string;
  socket: AgentWebSocket;
  transport: AgentTransport;
  agent: RemoteRuntimeAgent;
  client: RemoteHostClient;
  heartbeat: NodeJS.Timeout;
  latestMetrics: HostMetrics | null;
  hostInfo: HostInfo | null;
}

/** Remote host implementation backed by an authenticated outbound agent socket. */
export class RemoteHostClient implements HostClient {
  readonly kind: HostKind = "remote";
  hostInfoCache: HostInfo | null = null;
  latestHostMetrics: HostMetrics | null = null;

  constructor(
    readonly id: string,
    readonly runtime: RemoteRuntimeAgent,
  ) {}

  get connected(): boolean {
    return this.runtime.connected;
  }

  readonly telemetry: HostTelemetry = {
    hostInfo: async (): Promise<HostInfo> => {
      if (this.runtime.connected) {
        const info = (await this.runtime.call("telemetry.hostInfo")) as HostInfo;
        this.hostInfoCache = info;
        return info;
      }
      if (this.hostInfoCache) return this.hostInfoCache;
      throw new AppError(503, "host_disconnected", `Host "${this.id}" is disconnected`);
    },
    diskSpace: async (targetPath: string) => {
      return (await this.runtime.call("telemetry.diskSpace", "", { path: targetPath })) as { total: number; free: number } | null;
    },
    sample: async (): Promise<HostMetrics> => {
      const m = (await this.runtime.call("telemetry.sample")) as HostMetrics;
      this.latestHostMetrics = m;
      return m;
    },
  };

  readonly network: HostNetwork = {
    isPortAvailable: async (port: number, host?: string) => {
      return (await this.runtime.call("network.isPortAvailable", "", { port, ...(host ? { host } : {}) })) as boolean;
    },
    addresses: async () => (await this.runtime.call("network.addresses")) as ReturnType<typeof lanAddresses>,
  };

  sandbox(_directory: string, _onDenied?: (rel: string) => Promise<void>): ServerSandbox {
    throw new AppError(501, "remote_fs_not_implemented", "Use remoteFs(serverId) for remote file operations");
  }

  /** Sandboxed filesystem operations executed directly on the remote host by server ID. */
  remoteFs(serverId: string) {
    return {
      register: (directory: string) => this.runtime.call("fs.register", serverId, { directory }),
      list: (p = "") => this.runtime.call("fs.list", serverId, { path: p }) as Promise<FileEntry[]>,
      stat: (p: string) => this.runtime.call("fs.stat", serverId, { path: p }) as Promise<{ size: number; modifiedAt: number; type: "file" | "directory" }>,
      readText: (p: string) => this.runtime.call("fs.readText", serverId, { path: p }) as Promise<string>,
      readTextIfExists: (p: string) => this.runtime.call("fs.readTextIfExists", serverId, { path: p }) as Promise<string | null>,
      writeText: (p: string, content: string) => this.runtime.call("fs.writeText", serverId, { path: p, content }),
      mkdir: (p: string) => this.runtime.call("fs.mkdir", serverId, { path: p }),
      remove: (p: string) => this.runtime.call("fs.remove", serverId, { path: p }),
      rename: (from: string, to: string) => this.runtime.call("fs.rename", serverId, { from, to }),
      exists: (p: string) => this.runtime.call("fs.exists", serverId, { path: p }) as Promise<boolean>,
      size: (p = "") => this.runtime.call("fs.size", serverId, { path: p }) as Promise<number>,
    };
  }

  /** Remote SleepListener controls executed on the host owning the server's port. */
  sleep(serverId: string) {
    return {
      arm: (opts: { port: number; host?: string; versionName: string; maxPlayers: number; favicon?: string | null }) =>
        this.runtime.call("sleep.arm", serverId, opts),
      disarm: () => this.runtime.call("sleep.disarm", serverId),
    };
  }

  private layoutCache: { serversDir: string; dataDir: string; platform: string } | null = null;

  /** Where the agent keeps server directories and which path flavour it uses (fetched once per connection). */
  async layout(): Promise<{ serversDir: string; dataDir: string; platform: string }> {
    this.layoutCache ??= (await this.runtime.call("host.layout")) as { serversDir: string; dataDir: string; platform: string };
    return this.layoutCache;
  }

  /** Path helpers matching the remote host's operating system. */
  async paths(): Promise<typeof path.posix> {
    return (await this.layout()).platform === "win32" ? path.win32 : path.posix;
  }

  /** Removes a server's whole directory on the host (only when CraftPanel created it). */
  async destroyServerDir(serverId: string): Promise<void> {
    await this.runtime.call("fs.destroy", serverId, {}, 120_000);
  }

  /** Java detection/install and server installation executed directly on the remote host. */
  readonly install = {
    ensureJava: (major: number, preferred?: string | null) =>
      this.runtime.call("install.ensureJava", "", { major, ...(preferred ? { preferred } : {}) }, 600_000) as Promise<{ path: string }>,
    javaDetect: () => this.runtime.call("install.javaDetect", "", {}, 30_000) as Promise<unknown[]>,
    javaInstall: (major: number) => this.runtime.call("install.javaInstall", "", { major }, 600_000) as Promise<{ path: string; version: string; major: number; vendor: string | null }>,
    server: (serverId: string, opts: { directory: string; software: ServerSoftware; version: string; build?: string | null; javaPath?: string; acceptEula?: boolean; jobId?: string; title?: string; actor?: string | null }) =>
      this.runtime.call("install.server", serverId, opts, 600_000) as Promise<{ jarFile: string; sha: string; build: string | null; javaMajor: number; javaPath: string }>,
  };

  /** Backup create/list/verify/restore/delete executed directly on the remote host. */
  backups(serverId: string) {
    return {
      create: (opts: { filename: string; jobId?: string; title?: string; actor?: string | null; exclude?: string[] }) =>
        this.runtime.call("backup.create", serverId, opts, 600_000) as Promise<{ filename: string; size: number; sha256: string; files: number }>,
      list: () =>
        this.runtime.call("backup.list", serverId) as Promise<{ filename: string; size: number; modifiedAt: number }[]>,
      verify: (filename: string, expectedSha256?: string | null) =>
        this.runtime.call("backup.verify", serverId, { filename, ...(expectedSha256 ? { expectedSha256 } : {}) }, 300_000) as Promise<{ ok: boolean; entries: number; error?: string }>,
      restore: (opts: { filename: string; expectedSha256?: string | null; jobId?: string; title?: string; actor?: string | null }) =>
        this.runtime.call("backup.restore", serverId, opts, 600_000) as Promise<{ files: number; bytes: number }>,
      delete: (filename: string) =>
        this.runtime.call("backup.delete", serverId, { filename }) as Promise<null>,
      pushToPanel: (opts: { filename: string; urlPath: string; token: string }) =>
        this.runtime.call("backup.pushToPanel", serverId, opts, 600_000) as Promise<{ size: number; sha256: string }>,
    };
  }

  /** Direct agent ↔ panel signed HTTP streaming transfers. */
  readonly transfers = {
    uploadToPanel: (opts: { sourcePath: string; urlPath: string; token: string }) =>
      this.runtime.call("transfer.uploadToPanel", "", opts, 600_000) as Promise<{ size: number; sha256: string }>,
    downloadFromPanel: (opts: { destinationPath: string; urlPath: string; token: string; expectedSha256?: string | null; maxBytes?: number }) =>
      this.runtime.call("transfer.downloadFromPanel", "", opts, 600_000) as Promise<{ size: number; sha256: string }>,
  };
}

export interface PairAgentInput {
  token: string;
  publicKey: string;
  agentVersion?: string;
  runtimeProtocol?: number;
  runtimeBuild?: string;
  hostInfo?: HostInfo;
}

/**
 * Manages remote host pairing, Ed25519 challenge-response authentication, and
 * active agent WebSocket sessions on the Control API.
 */
export class HostHub {
  readonly panelEpoch = crypto.randomUUID();
  private sessions = new Map<string, ActiveSession>();
  private metricsListeners = new Set<(hostId: string, metrics: HostMetrics) => void>();
  private wakeListeners = new Set<(hostId: string, serverId: string, remote: string) => void>();
  private jobListeners = new Set<(hostId: string, msg: AgentJobProgressMessage) => void>();

  constructor(
    private db: Database,
    private hosts: HostRegistry,
    private now: () => number = Date.now,
  ) {}

  onHostMetrics(listener: (hostId: string, metrics: HostMetrics) => void): () => void {
    this.metricsListeners.add(listener);
    return () => this.metricsListeners.delete(listener);
  }

  onSleepWake(listener: (hostId: string, serverId: string, remote: string) => void): () => void {
    this.wakeListeners.add(listener);
    return () => this.wakeListeners.delete(listener);
  }

  onJobProgress(listener: (hostId: string, msg: AgentJobProgressMessage) => void): () => void {
    this.jobListeners.add(listener);
    return () => this.jobListeners.delete(listener);
  }

  /** Creates a pending remote host row and returns its single-use pairing token. */
  async createHost(name: string): Promise<{ host: HostSummary; pairingToken: string; expiresAt: number }> {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 80) throw badRequest("Host name must be between 1 and 80 characters");
    const id = `host-${crypto.randomUUID().slice(0, 12)}`;
    const pairingToken = crypto.randomBytes(24).toString("base64url");
    const ts = this.now();
    const expiresAt = ts + PAIRING_TOKEN_TTL_MS;
    await this.db.insert(hosts).values({
      id,
      name: trimmed,
      kind: "remote",
      status: "pending",
      pairingTokenHash: hashPairingToken(pairingToken),
      pairingExpiresAt: expiresAt,
      enabled: true,
      createdAt: ts,
      updatedAt: ts,
    });
    const host = (await this.hosts.list()).find((h) => h.id === id)!;
    return { host, pairingToken, expiresAt };
  }

  /** Issues a new pairing token for an existing remote host (re-pairing a revoked or pending host). */
  async regeneratePairingToken(hostId: string): Promise<{ pairingToken: string; expiresAt: number }> {
    if (hostId === LOCAL_HOST_ID) throw badRequest("The local host does not use a pairing token");
    const [row] = await this.db.select().from(hosts).where(eq(hosts.id, hostId));
    if (!row) throw notFound("Host");
    this.dropSession(hostId, 4003, "Re-pairing started");
    const pairingToken = crypto.randomBytes(24).toString("base64url");
    const ts = this.now();
    const expiresAt = ts + PAIRING_TOKEN_TTL_MS;
    await this.db
      .update(hosts)
      .set({
        status: "pending",
        publicKey: null,
        keyFingerprint: null,
        pairingTokenHash: hashPairingToken(pairingToken),
        pairingExpiresAt: expiresAt,
        lastError: null,
        updatedAt: ts,
      })
      .where(eq(hosts.id, hostId));
    return { pairingToken, expiresAt };
  }

  /** Completes one-time enrollment for a remote agent presenting a valid pairing token and Ed25519 key. */
  async pair(input: PairAgentInput): Promise<{ hostId: string; name: string; keyFingerprint: string }> {
    if (!input.token || typeof input.token !== "string" || input.token.length < 16 || input.token.length > 256) {
      throw new AppError(401, "invalid_pairing_token", "Invalid pairing token");
    }
    if (!input.publicKey || !isValidEd25519PublicKey(input.publicKey)) {
      throw badRequest("Agent public key must be a valid Ed25519 SPKI PEM key");
    }
    const tokenHash = hashPairingToken(input.token);
    const pending = await this.db.select().from(hosts).where(and(eq(hosts.kind, "remote"), eq(hosts.status, "pending")));
    const matched = pending.find((row) => row.pairingTokenHash && safeHexEqual(row.pairingTokenHash, tokenHash));
    const ts = this.now();
    if (!matched || !matched.pairingExpiresAt || matched.pairingExpiresAt < ts) {
      throw new AppError(401, "invalid_pairing_token", "Pairing token is invalid or expired");
    }
    const keyFingerprint = publicKeyFingerprint(input.publicKey);
    await this.db
      .update(hosts)
      .set({
        status: "offline",
        publicKey: input.publicKey,
        keyFingerprint,
        pairingTokenHash: null,
        pairingExpiresAt: null,
        agentVersion: input.agentVersion?.slice(0, 64) ?? null,
        runtimeProtocol: Number.isInteger(input.runtimeProtocol) ? input.runtimeProtocol : null,
        runtimeBuild: input.runtimeBuild?.slice(0, 128) ?? null,
        hostInfoJson: input.hostInfo ? JSON.stringify(input.hostInfo) : null,
        lastError: null,
        updatedAt: ts,
      })
      .where(eq(hosts.id, matched.id));
    return { hostId: matched.id, name: matched.name, keyFingerprint };
  }

  async rename(hostId: string, patch: { name?: string; enabled?: boolean }): Promise<HostSummary> {
    const [row] = await this.db.select().from(hosts).where(eq(hosts.id, hostId));
    if (!row) throw notFound("Host");
    if (patch.name !== undefined && (!patch.name.trim() || patch.name.trim().length > 80)) {
      throw badRequest("Host name must be between 1 and 80 characters");
    }
    if (hostId === LOCAL_HOST_ID && patch.enabled === false) {
      throw badRequest("The local host cannot be disabled");
    }
    const ts = this.now();
    await this.db
      .update(hosts)
      .set({
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: ts,
      })
      .where(eq(hosts.id, hostId));
    if (patch.enabled === false) this.dropSession(hostId, 4003, "Host disabled");
    return (await this.hosts.list()).find((h) => h.id === hostId)!;
  }

  /** Revokes a remote host's identity key and immediately disconnects any active session. */
  async revoke(hostId: string): Promise<HostSummary> {
    if (hostId === LOCAL_HOST_ID) throw badRequest("The local host cannot be revoked");
    const [row] = await this.db.select().from(hosts).where(eq(hosts.id, hostId));
    if (!row) throw notFound("Host");
    this.dropSession(hostId, 4003, "Host revoked");
    const ts = this.now();
    await this.db
      .update(hosts)
      .set({
        status: "revoked",
        publicKey: null,
        keyFingerprint: null,
        pairingTokenHash: null,
        pairingExpiresAt: null,
        lastError: "Revoked by owner",
        updatedAt: ts,
      })
      .where(eq(hosts.id, hostId));
    return (await this.hosts.list()).find((h) => h.id === hostId)!;
  }

  /** Removes a remote host row if no servers still reference it. */
  async remove(hostId: string): Promise<void> {
    if (hostId === LOCAL_HOST_ID) throw badRequest("The local host cannot be removed");
    const [row] = await this.db.select().from(hosts).where(eq(hosts.id, hostId));
    if (!row) throw notFound("Host");
    const attached = await this.db.select({ id: servers.id }).from(servers).where(eq(servers.hostId, hostId));
    if (attached.length > 0) {
      throw conflict(`This host still has ${attached.length} server(s). Delete or move them before removing the host.`);
    }
    this.dropSession(hostId, 4003, "Host removed");
    await this.db.delete(hosts).where(eq(hosts.id, hostId));
  }

  private dropSession(hostId: string, code: number, reason: string) {
    const active = this.sessions.get(hostId);
    if (!active) return;
    this.sessions.delete(hostId);
    clearInterval(active.heartbeat);
    active.agent.detach(reason);
    this.hosts.unregister(hostId);
    try { active.socket.close(code, reason); } catch { /* already closed */ }
  }

  isConnected(hostId: string): boolean {
    return this.sessions.has(hostId);
  }

  async closeAll(): Promise<void> {
    for (const hostId of [...this.sessions.keys()]) this.dropSession(hostId, 1000, "Panel shutting down");
  }

  /** Authenticates and manages a single inbound WebSocket connection from a remote agent. */
  handleSocket(socket: AgentWebSocket): void {
    const nonce = crypto.randomBytes(32).toString("base64url");
    let authenticated: ActiveSession | null = null;
    let alive = true;

    const sendJson = (message: object): boolean => {
      if (socket.readyState !== 1) return false;
      const frame = JSON.stringify(message);
      if (Buffer.byteLength(frame) > AGENT_MAX_FRAME_BYTES || socket.bufferedAmount + Buffer.byteLength(frame) > 2 * AGENT_MAX_FRAME_BYTES) {
        try { socket.close(1009, "Outgoing buffer limit"); } catch { /* ignore */ }
        return false;
      }
      socket.send(frame);
      return true;
    };

    const transport: AgentTransport = {
      get open() { return socket.readyState === 1; },
      send: sendJson,
      close: (code = 1000, reason = "") => { try { socket.close(code, reason); } catch { /* ignore */ } },
    };

    const handshakeTimer = setTimeout(() => {
      if (!authenticated) transport.close(4008, "Handshake timeout");
    }, 5_000);
    handshakeTimer.unref();

    socket.on("pong", () => { alive = true; });

    socket.on("message", async (raw: Buffer | string) => {
      const size = typeof raw === "string" ? Buffer.byteLength(raw) : raw.length;
      if (size > AGENT_MAX_FRAME_BYTES) {
        transport.close(1009, "Frame too large");
        return;
      }
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
        msg = parsed as Record<string, unknown>;
      } catch {
        transport.close(4002, "Invalid JSON frame");
        return;
      }

      if (!authenticated) {
        if (msg.type !== "hello") {
          transport.close(4002, "Expected hello");
          return;
        }
        const hello = msg as unknown as AgentHelloMessage;
        if (hello.protocol !== AGENT_PROTOCOL) {
          transport.close(4002, "Incompatible agent protocol");
          return;
        }
        if (typeof hello.hostId !== "string" || typeof hello.signature !== "string") {
          transport.close(4001, "Invalid hello credentials");
          return;
        }
        const [row] = await this.db.select().from(hosts).where(eq(hosts.id, hello.hostId));
        if (!row || row.kind !== "remote" || !row.enabled || row.status === "revoked" || row.status === "pending" || !row.publicKey) {
          transport.close(4001, "Host not authorized");
          return;
        }
        if (!verifyAgentChallenge(row.publicKey, hello.signature, AGENT_PROTOCOL, hello.hostId, nonce, this.panelEpoch)) {
          transport.close(4001, "Invalid signature");
          return;
        }
        if (socket.readyState !== 1) return;

        clearTimeout(handshakeTimer);
        // Replace any stale connection for this host cleanly.
        if (this.sessions.has(row.id)) this.dropSession(row.id, 4009, "Replaced by newer connection");

        const session = crypto.randomUUID();
        const agent = new RemoteRuntimeAgent(row.id);
        const client = new RemoteHostClient(row.id, agent);
        client.hostInfoCache = hello.hostInfo ?? null;
        const heartbeat = setInterval(() => {
          if (!alive) {
            try { socket.terminate(); } catch { /* ignore */ }
            return;
          }
          alive = false;
          try { socket.ping(); } catch { /* ignore */ }
        }, AGENT_HEARTBEAT_MS);
        heartbeat.unref();

        authenticated = { hostId: row.id, session, socket, transport, agent, client, heartbeat, latestMetrics: null, hostInfo: hello.hostInfo ?? null };
        this.sessions.set(row.id, authenticated);
        this.hosts.register(client);
        agent.attach(transport, session, {
          protocol: Number.isInteger(hello.runtimeProtocol) ? hello.runtimeProtocol! : 0,
          build: typeof hello.runtimeBuild === "string" ? hello.runtimeBuild : "unknown",
          isolation: hello.isolation,
          limits: hello.limits,
        });

        const ts = this.now();
        await this.db
          .update(hosts)
          .set({
            status: "online",
            agentVersion: typeof hello.agentVersion === "string" ? hello.agentVersion.slice(0, 64) : row.agentVersion,
            runtimeProtocol: Number.isInteger(hello.runtimeProtocol) ? hello.runtimeProtocol! : row.runtimeProtocol,
            runtimeBuild: typeof hello.runtimeBuild === "string" ? hello.runtimeBuild.slice(0, 128) : row.runtimeBuild,
            hostInfoJson: hello.hostInfo ? JSON.stringify(hello.hostInfo) : row.hostInfoJson,
            isolationJson: hello.isolation ? JSON.stringify(hello.isolation) : row.isolationJson,
            limitsJson: hello.limits ? JSON.stringify(hello.limits) : row.limitsJson,
            lastSeenAt: ts,
            lastError: null,
            updatedAt: ts,
          })
          .where(eq(hosts.id, row.id));

        sendJson({
          type: "ready",
          protocol: AGENT_PROTOCOL,
          panelEpoch: this.panelEpoch,
          session,
          maxFrameBytes: AGENT_MAX_FRAME_BYTES,
          heartbeatMs: AGENT_HEARTBEAT_MS,
        });
        return;
      }

      if (msg.session !== authenticated.session) {
        transport.close(4002, "Session mismatch");
        return;
      }
      switch (msg.type) {
        case "snapshot":
          authenticated.agent.handleSnapshot(msg as unknown as AgentSnapshotMessage);
          return;
        case "event":
          authenticated.agent.handleEvent(msg as unknown as AgentEventMessage);
          return;
        case "reply":
          authenticated.agent.handleReply(msg as unknown as AgentReplyMessage);
          return;
        case "host.metrics": {
          const metrics = (msg as unknown as AgentHostMetricsMessage).metrics;
          if (metrics && typeof metrics.ts === "number") {
            authenticated.latestMetrics = metrics;
            authenticated.client.latestHostMetrics = metrics;
            for (const listener of this.metricsListeners) listener(authenticated.hostId, metrics);
          }
          return;
        }
        case "sleep.wake": {
          const w = msg as unknown as AgentSleepWakeMessage;
          if (typeof w.serverId === "string" && typeof w.remote === "string") {
            for (const listener of this.wakeListeners) listener(authenticated.hostId, w.serverId, w.remote);
          }
          return;
        }
        case "job.progress": {
          const j = msg as unknown as AgentJobProgressMessage;
          if (typeof j.jobId === "string" && typeof j.kind === "string" && typeof j.title === "string") {
            for (const listener of this.jobListeners) listener(authenticated.hostId, j);
          }
          return;
        }
        default:
          transport.close(4002, "Unsupported frame type");
      }
    });

    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      if (!authenticated) return;
      clearInterval(authenticated.heartbeat);
      // Only mark offline if this socket is still the active session for the host.
      if (this.sessions.get(authenticated.hostId)?.socket !== socket) return;
      this.sessions.delete(authenticated.hostId);
      authenticated.agent.detach();
      this.hosts.unregister(authenticated.hostId);
      const ts = this.now();
      void this.db
        .update(hosts)
        .set({ status: "offline", lastSeenAt: ts, updatedAt: ts })
        .where(and(eq(hosts.id, authenticated.hostId), eq(hosts.status, "online")))
        .catch(() => undefined);
    });

    socket.on("error", () => {
      try { socket.terminate(); } catch { /* ignore */ }
    });

    sendJson({
      type: "challenge",
      protocol: AGENT_PROTOCOL,
      panelEpoch: this.panelEpoch,
      nonce,
      serverTime: this.now(),
    });
  }
}
