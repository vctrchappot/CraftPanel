import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createZip, extractZip, verifyZip } from "@craftpanel/backup";
import { getProvider, inspectJava, isJavaCompatible, JavaManager } from "@craftpanel/minecraft-providers";
import { isPortAvailable, lanAddresses } from "@craftpanel/network";
import {
  AGENT_MAX_FRAME_BYTES,
  AGENT_PROTOCOL,
  dataLayout,
  detectHost,
  directorySize,
  freeDiskSpace,
  generateAgentKeypair,
  ServerSandbox,
  signAgentChallenge,
  type AgentCallMessage,
  type AgentChallengeMessage,
  type AgentJobProgressMessage,
  type AgentKeypair,
  type AgentReadyMessage,
  type LaunchSpec,
  type ResourceLimits,
  type RuntimeAgent,
  type RuntimeSnapshot,
} from "@craftpanel/server-runtime";
import { AppError, CRAFTPANEL_VERSION, type HostMetrics, type ServerSoftware } from "@craftpanel/shared";
import { openAgentClientSocket, pinnedJsonPost, pinnedStreamDownload, pinnedStreamUpload, type AgentClientSocket } from "./pinned-ws";
import { SleepListener } from "./sleep-listener";
import { isBackupExcluded } from "./backup-rules";

export interface AgentIdentityFile {
  panelUrl: string;
  hostId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  fingerprint: string;
  pinSha256: string | null;
}

export function agentDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), "agent");
}

export function agentIdentityPath(dataDir: string): string {
  return path.join(agentDir(dataDir), "identity.json");
}

export function agentServersPath(dataDir: string): string {
  return path.join(agentDir(dataDir), "servers.json");
}

export async function readAgentIdentity(dataDir: string): Promise<AgentIdentityFile | null> {
  try {
    const raw = await fsp.readFile(agentIdentityPath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as AgentIdentityFile;
    if (!parsed.panelUrl || !parsed.hostId || !parsed.privateKeyPem || !parsed.publicKeyPem) return null;
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function writeAgentIdentity(dataDir: string, identity: AgentIdentityFile): Promise<void> {
  const dir = agentDir(dataDir);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const target = agentIdentityPath(dataDir);
  const tmp = `${target}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(identity, null, 2) + "\n", { mode: 0o600 });
  await fsp.rename(tmp, target);
}

export function normalizePanelUrl(raw: string): string {
  const u = new URL(raw.trim());
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Panel URL must start with https:// (or http:// for loopback)");
  return u.origin + u.pathname.replace(/\/+$/, "");
}

export function toAgentWsUrl(panelUrl: string): string {
  const u = new URL(panelUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/api/agent/ws`;
  u.search = "";
  return u.toString();
}

/**
 * Enrolls this machine with a CraftPanel Control API using a one-time pairing
 * token, generates a fresh Ed25519 identity keypair, and stores it under
 * `<dataDir>/agent/identity.json` (mode `0600`).
 */
export async function pairRemoteAgent(opts: {
  dataDir: string;
  panelUrl: string;
  token: string;
  pinSha256?: string | null;
  runtimeProtocol?: number;
  runtimeBuild?: string;
}): Promise<AgentIdentityFile> {
  const panelUrl = normalizePanelUrl(opts.panelUrl);
  const kp: AgentKeypair = generateAgentKeypair();
  const res = await pinnedJsonPost(
    `${panelUrl}/api/agent/pair`,
    {
      token: opts.token.trim(),
      publicKey: kp.publicKeyPem,
      agentVersion: CRAFTPANEL_VERSION,
      runtimeProtocol: opts.runtimeProtocol,
      runtimeBuild: opts.runtimeBuild,
      hostInfo: detectHost(),
    },
    { pinSha256: opts.pinSha256 },
  );
  if (res.status !== 200) {
    const msg = (res.data as { error?: { message?: string } } | null)?.error?.message ?? `HTTP ${res.status}`;
    throw new Error(`Pairing failed: ${msg}`);
  }
  const body = res.data as { hostId: string; name: string; keyFingerprint: string };
  const identity: AgentIdentityFile = {
    panelUrl,
    hostId: body.hostId,
    publicKeyPem: kp.publicKeyPem,
    privateKeyPem: kp.privateKeyPem,
    fingerprint: body.keyFingerprint,
    pinSha256: opts.pinSha256 ?? null,
  };
  await writeAgentIdentity(opts.dataDir, identity);
  return identity;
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

function isInsideDir(root: string, candidate: string): boolean {
  const r = path.resolve(root);
  const c = path.resolve(candidate);
  const rel = path.relative(r, c);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export interface RemoteAgentDaemonOptions {
  dataDir: string;
  panelUrl: string;
  hostId: string;
  privateKeyPem: string;
  pinSha256?: string | null;
  runtime: RuntimeAgent;
  agentVersion?: string;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  hostSampleMs?: number;
  log?: (msg: string) => void;
}

const RUNTIME_EVENTS = ["status", "lines", "players", "metrics", "signal", "exit"] as const;

/**
 * Outbound remote agent daemon: connects to a local `RuntimeService` via
 * `RuntimeAgent` (`RuntimeClient`), dials out to the CraftPanel Control API
 * with Ed25519 challenge-response auth, and serves `runtime.*`, `fs.*`,
 * `telemetry.*`, `network.*`, and `sleep.*` RPCs locally on this host.
 */
export class RemoteAgentDaemon {
  private socket: AgentClientSocket | null = null;
  private session: string | null = null;
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private metricsTimer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private prevCpu: { idle: number; total: number } | null = cpuTotals();
  private serverDirs = new Map<string, string>();
  private pausedSaves = new Set<string>();
  private watchers = new Map<string, () => void>();
  private sleepers = new Map<string, SleepListener>();
  private activeJobs = new Map<string, Omit<AgentJobProgressMessage, "type" | "session">>();
  private java: JavaManager;
  private eventHandlers: { event: (typeof RUNTIME_EVENTS)[number]; fn: (...args: unknown[]) => void }[] = [];
  private log: (msg: string) => void;

  constructor(private opts: RemoteAgentDaemonOptions) {
    this.log = opts.log ?? ((m) => console.log(`[CraftPanel agent] ${m}`));
    const layout = dataLayout(opts.dataDir);
    this.java = new JavaManager(layout.java, layout.tmp);
  }

  get connected(): boolean {
    return this.session !== null && (this.socket?.open ?? false);
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.loadServerDirs();
    for (const event of RUNTIME_EVENTS) {
      const fn = (...args: unknown[]) => this.forwardRuntimeEvent(event, args);
      this.eventHandlers.push({ event, fn });
      this.opts.runtime.on(event, fn as never);
    }
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.metricsTimer) { clearInterval(this.metricsTimer); this.metricsTimer = null; }
    for (const { event, fn } of this.eventHandlers) {
      this.opts.runtime.off(event, fn as never);
    }
    this.eventHandlers = [];
    this.cleanupSession();
    for (const listener of this.sleepers.values()) await listener.close().catch(() => undefined);
    this.sleepers.clear();
    const sock = this.socket;
    this.socket = null;
    sock?.close(1000, "Agent stopping");
  }

  /** Registers a server directory for `fs.*` sandboxing (persisted across agent restarts). */
  async registerServerDir(serverId: string, directory: string): Promise<void> {
    const serversRoot = dataLayout(this.opts.dataDir).servers;
    const resolved = path.resolve(directory);
    if (!isInsideDir(serversRoot, resolved)) {
      throw new AppError(400, "invalid_path", "Server directory must reside inside the agent's servers directory");
    }
    this.serverDirs.set(serverId, resolved);
    await this.saveServerDirs();
  }

  private async loadServerDirs(): Promise<void> {
    try {
      const raw = await fsp.readFile(agentServersPath(this.opts.dataDir), "utf8");
      const parsed = JSON.parse(raw) as Record<string, string>;
      for (const [id, dir] of Object.entries(parsed)) {
        if (typeof dir === "string" && isInsideDir(dataLayout(this.opts.dataDir).servers, dir)) {
          this.serverDirs.set(id, path.resolve(dir));
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  private async saveServerDirs(): Promise<void> {
    const dir = agentDir(this.opts.dataDir);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const obj = Object.fromEntries(this.serverDirs);
    const target = agentServersPath(this.opts.dataDir);
    const tmp = `${target}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
    await fsp.rename(tmp, target);
  }

  private sandbox(serverId: string): ServerSandbox {
    const dir = this.serverDirs.get(serverId);
    if (!dir) throw new AppError(404, "not_found", `Unknown server directory for "${serverId}"`);
    return new ServerSandbox(dir, (rel) => this.opts.runtime.share(serverId, rel));
  }

  private snapshot(id: string, history = false): RuntimeSnapshot {
    const rt = this.opts.runtime;
    const connected = rt.connected;
    return {
      id,
      registered: connected ? rt.owns(id) : false,
      status: rt.status(id),
      info: rt.info(id),
      alive: connected ? rt.isRunning(id) : false,
      ...(history ? { lines: rt.history(id) } : {}),
      metrics: rt.latestMetrics(id),
    };
  }

  private send(msg: object): void {
    if (!this.socket?.open) return;
    const frame = JSON.stringify(msg);
    if (Buffer.byteLength(frame) > AGENT_MAX_FRAME_BYTES) return;
    this.socket.send(frame);
  }

  private forwardRuntimeEvent(event: (typeof RUNTIME_EVENTS)[number], args: unknown[]): void {
    if (!this.session || !this.socket?.open) return;
    const id = String(args[0]);
    this.send({ type: "event", session: this.session, event, args, snapshot: this.snapshot(id) });
  }

  private async sampleHostMetrics(): Promise<HostMetrics> {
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
    const disk = await freeDiskSpace(this.opts.dataDir).catch(() => null);
    return {
      ts: Date.now(),
      cpuPercent,
      memoryUsedBytes,
      memoryTotalBytes,
      diskUsedBytes: disk ? Math.max(0, disk.total - disk.free) : null,
      diskTotalBytes: disk?.total ?? null,
    };
  }

  private connect(): void {
    if (this.stopped) return;
    const wsUrl = toAgentWsUrl(this.opts.panelUrl);
    let sock: AgentClientSocket;
    try {
      sock = openAgentClientSocket(wsUrl, { pinSha256: this.opts.pinSha256, maxFrameBytes: AGENT_MAX_FRAME_BYTES });
    } catch (err) {
      this.log(`Connection failed: ${(err as Error).message}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = sock;

    sock.on("message", (text) => {
      if (this.socket !== sock) return;
      void this.onMessage(text, sock);
    });

    sock.on("close", (code, reason) => {
      if (this.socket !== sock) return;
      this.socket = null;
      this.cleanupSession();
      if (this.stopped) return;
      if (code === 4001 || code === 4003) {
        this.log(`Panel rejected or revoked this agent (${code}${reason ? `: ${reason}` : ""}); stopping reconnect.`);
        return;
      }
      this.log(`Disconnected from panel (${code}${reason ? `: ${reason}` : ""}); reconnecting…`);
      this.scheduleReconnect();
    });

    sock.on("error", (err) => {
      if (this.socket === sock && !this.stopped) this.log(`Socket error: ${err.message}`);
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.retryTimer) return;
    const base = this.opts.reconnectBaseMs ?? 1_000;
    const max = this.opts.reconnectMaxMs ?? 30_000;
    const exp = Math.min(max, base * 2 ** Math.min(this.attempts++, 10));
    const delay = Math.round(exp * (0.75 + Math.random() * 0.5));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
    this.retryTimer.unref();
  }

  private cleanupSession(): void {
    this.session = null;
    if (this.metricsTimer) { clearInterval(this.metricsTimer); this.metricsTimer = null; }
    for (const release of this.watchers.values()) release();
    this.watchers.clear();
    // Never leave Minecraft autosave off if the panel disconnects mid-backup.
    for (const id of this.pausedSaves) {
      if (this.opts.runtime.connected && this.opts.runtime.isRunning(id)) {
        void this.opts.runtime.send(id, "save-on").catch(() => undefined);
      }
    }
    this.pausedSaves.clear();
  }

  private async onMessage(text: string, sock: AgentClientSocket): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      sock.close(4002, "Invalid JSON");
      return;
    }

    if (msg.type === "challenge") {
      const c = msg as unknown as AgentChallengeMessage;
      if (c.protocol !== AGENT_PROTOCOL) {
        this.log(`Incompatible panel agent protocol ${c.protocol} (expected ${AGENT_PROTOCOL})`);
        sock.close(4002, "Protocol mismatch");
        return;
      }
      const signature = signAgentChallenge(this.opts.privateKeyPem, AGENT_PROTOCOL, this.opts.hostId, c.nonce, c.panelEpoch);
      const rt = this.opts.runtime;
      this.send({
        type: "hello",
        protocol: AGENT_PROTOCOL,
        hostId: this.opts.hostId,
        signature,
        agentVersion: this.opts.agentVersion ?? CRAFTPANEL_VERSION,
        runtimeProtocol: rt.identity?.protocol,
        runtimeBuild: rt.identity?.build,
        runtimeConnected: rt.connected,
        hostInfo: detectHost(),
        isolation: rt.identity?.isolation,
        limits: rt.identity?.limits,
        capabilities: ["runtime", "fs", "install", "backups", "telemetry", "sleep"],
      });
      return;
    }

    if (msg.type === "ready") {
      const r = msg as unknown as AgentReadyMessage;
      this.session = r.session;
      this.attempts = 0;
      this.log(`Connected to panel as ${this.opts.hostId}`);
      if (this.opts.runtime.connected) {
        for (const id of this.opts.runtime.serverIds()) {
          this.send({ type: "snapshot", session: r.session, snapshot: this.snapshot(id, true) });
        }
      }
      for (const job of this.activeJobs.values()) {
        this.send({ type: "job.progress", session: r.session, ...job });
      }
      const pushMetrics = async () => {
        if (!this.session || this.socket !== sock) return;
        const metrics = await this.sampleHostMetrics().catch(() => null);
        if (metrics) this.send({ type: "host.metrics", session: this.session, metrics });
      };
      void pushMetrics();
      this.metricsTimer = setInterval(() => void pushMetrics(), this.opts.hostSampleMs ?? 15_000);
      this.metricsTimer.unref();
      return;
    }

    if (msg.type === "call") {
      const call = msg as unknown as AgentCallMessage;
      if (!this.session || call.session !== this.session) return;
      if (typeof call.deadline !== "number" || call.deadline < Date.now()) {
        this.send({ type: "reply", session: this.session, seq: call.seq, error: "Command expired; it was not executed", errorCode: "expired", status: 408 });
        return;
      }
      try {
        const result = await this.dispatch(call);
        if (call.id && call.method.startsWith("runtime.") && this.opts.runtime.connected) {
          this.send({ type: "snapshot", session: this.session, snapshot: this.snapshot(call.id) });
        }
        this.send({ type: "reply", session: this.session, seq: call.seq, result });
      } catch (err) {
        const appErr = err instanceof AppError ? err : null;
        this.send({
          type: "reply",
          session: this.session,
          seq: call.seq,
          error: (err as Error).message,
          ...(appErr ? { errorCode: appErr.code, status: appErr.status } : {}),
        });
      }
    }
  }

  private async dispatch(call: AgentCallMessage): Promise<unknown> {
    const rt = this.opts.runtime;
    const id = typeof call.id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(call.id) ? call.id : "";
    const reqId = () => {
      if (!id) throw new AppError(400, "invalid_id", "Missing or invalid server id");
      return id;
    };

    switch (call.method) {
      // ---- runtime ---------------------------------------------------------------
      case "runtime.start": {
        const sid = reqId();
        const spec = call.spec as LaunchSpec & { software: ServerSoftware; autoStart?: boolean };
        await this.registerServerDir(sid, spec.directory);
        await rt.start(sid, spec);
        return null;
      }
      case "runtime.configure": {
        const sid = reqId();
        const spec = call.spec as LaunchSpec & { software: ServerSoftware; autoStart?: boolean };
        await this.registerServerDir(sid, spec.directory);
        await rt.configure(sid, spec);
        return null;
      }
      case "runtime.stop":
        return rt.stop(reqId(), typeof call.timeoutMs === "number" ? call.timeoutMs : undefined);
      case "runtime.kill":
        await rt.kill(reqId());
        return null;
      case "runtime.share":
        await rt.share(reqId(), typeof call.path === "string" ? call.path : undefined);
        return null;
      case "runtime.limits":
        await rt.setLimits(reqId(), call.limits as ResourceLimits);
        return null;
      case "runtime.send": {
        const sid = reqId();
        const cmd = String(call.command ?? "");
        await rt.send(sid, cmd);
        if (cmd === "save-off") this.pausedSaves.add(sid);
        if (cmd === "save-on") this.pausedSaves.delete(sid);
        return null;
      }
      case "runtime.query": {
        const sid = reqId();
        const p = call.pattern as { source: string; flags: string };
        const sw = call.swallow as { source: string; flags: string } | undefined;
        const cmd = String(call.command ?? "");
        if (cmd === "save-off") this.pausedSaves.add(sid);
        if (cmd === "save-on") this.pausedSaves.delete(sid);
        const match = await rt.query(sid, cmd, new RegExp(p.source, p.flags), {
          timeoutMs: typeof call.timeoutMs === "number" ? call.timeoutMs : undefined,
          swallow: sw ? new RegExp(sw.source, sw.flags) : undefined,
        });
        return match ? { values: [...match], index: match.index, input: match.input, groups: match.groups } : null;
      }
      case "runtime.watch": {
        const sid = reqId();
        if (!this.watchers.has(sid)) this.watchers.set(sid, rt.watch(sid));
        return null;
      }
      case "runtime.unwatch": {
        const sid = reqId();
        this.watchers.get(sid)?.();
        this.watchers.delete(sid);
        return null;
      }
      case "runtime.forget": {
        const sid = reqId();
        await rt.forget(sid);
        this.serverDirs.delete(sid);
        await this.saveServerDirs();
        return null;
      }
      case "runtime.autoStart":
        await rt.configureAutoStart(reqId(), Boolean(call.value));
        return null;
      case "runtime.stopAll":
        return rt.stopAll(typeof call.timeoutMs === "number" ? call.timeoutMs : undefined);
      case "runtime.checkPaths":
        return rt.checkPaths(String(call.directory ?? ""), String(call.javaPath ?? ""));
      case "runtime.probeOrphan":
        return rt.probeOrphan(Number(call.pid));
      case "runtime.terminatePid":
        return rt.terminatePid(Number(call.pid), Boolean(call.force));

      // ---- sandboxed filesystem --------------------------------------------------
      case "fs.register": {
        const sid = reqId();
        await this.registerServerDir(sid, String(call.directory ?? ""));
        await fsp.mkdir(this.serverDirs.get(sid)!, { recursive: true });
        return null;
      }
      case "fs.list":
        return this.sandbox(reqId()).list(String(call.path ?? ""));
      case "fs.stat": {
        const st = await this.sandbox(reqId()).stat(String(call.path ?? ""));
        return { size: st.size, modifiedAt: st.mtimeMs, type: st.isDirectory() ? "directory" : "file" };
      }
      case "fs.readText":
        return this.sandbox(reqId()).readText(String(call.path ?? ""));
      case "fs.readTextIfExists":
        return this.sandbox(reqId()).readTextIfExists(String(call.path ?? ""));
      case "fs.writeText":
        await this.sandbox(reqId()).writeText(String(call.path ?? ""), String(call.content ?? ""));
        return null;
      case "fs.mkdir":
        await this.sandbox(reqId()).mkdir(String(call.path ?? ""));
        return null;
      case "fs.remove":
        await this.sandbox(reqId()).remove(String(call.path ?? ""));
        return null;
      case "fs.rename":
        await this.sandbox(reqId()).rename(String(call.from ?? ""), String(call.to ?? ""));
        return null;
      case "fs.exists":
        return this.sandbox(reqId()).exists(String(call.path ?? ""));
      case "fs.size": {
        const sb = this.sandbox(reqId());
        return directorySize(await sb.resolve(String(call.path ?? "")));
      }
      case "fs.destroy": {
        // Removes a whole server directory, only when CraftPanel created it (marker file present).
        const sid = reqId();
        const dir = this.serverDirs.get(sid);
        if (!dir) return null;
        try {
          await fsp.access(path.join(dir, ".craftpanel"));
        } catch {
          throw new AppError(400, "bad_request", "The server directory was not created by CraftPanel; refusing to delete files");
        }
        await fsp.rm(dir, { recursive: true, force: true });
        this.serverDirs.delete(sid);
        await this.saveServerDirs();
        return null;
      }
      case "fs.pushToPanel": {
        const sb = this.sandbox(reqId());
        const abs = await sb.resolve(String(call.path ?? ""));
        const urlPath = String(call.urlPath ?? "");
        if (!urlPath.startsWith("/api/agent/transfers/")) throw new AppError(400, "invalid_transfer", "Invalid transfer endpoint");
        await this.opts.runtime.share(id, String(call.path ?? "")).catch(() => undefined);
        return pinnedStreamUpload(`${this.opts.panelUrl}${urlPath}`, abs, String(call.token ?? ""), { pinSha256: this.opts.pinSha256 });
      }
      case "fs.pullFromPanel": {
        const sb = this.sandbox(reqId());
        const abs = await sb.resolve(String(call.path ?? ""));
        const urlPath = String(call.urlPath ?? "");
        if (!urlPath.startsWith("/api/agent/transfers/")) throw new AppError(400, "invalid_transfer", "Invalid transfer endpoint");
        return pinnedStreamDownload(`${this.opts.panelUrl}${urlPath}`, abs, String(call.token ?? ""), {
          pinSha256: this.opts.pinSha256,
          expectedSha256: typeof call.expectedSha256 === "string" ? call.expectedSha256 : null,
          maxBytes: typeof call.maxBytes === "number" ? call.maxBytes : undefined,
        });
      }

      // ---- host layout -----------------------------------------------------------
      case "host.layout":
        return { serversDir: dataLayout(this.opts.dataDir).servers, dataDir: path.resolve(this.opts.dataDir), platform: process.platform };

      // ---- telemetry & network ---------------------------------------------------
      case "telemetry.hostInfo":
        return detectHost();
      case "telemetry.diskSpace": {
        const reqPath = typeof call.path === "string" && call.path ? path.resolve(call.path) : this.opts.dataDir;
        const allowed = isInsideDir(this.opts.dataDir, reqPath) || [...this.serverDirs.values()].some((d) => isInsideDir(d, reqPath));
        if (!allowed) throw new AppError(403, "forbidden", "Disk space queries are limited to the agent data and server directories");
        return freeDiskSpace(reqPath).catch(() => null);
      }
      case "telemetry.sample":
        return this.sampleHostMetrics();
      case "network.addresses":
        return lanAddresses();
      case "network.isPortAvailable":
        return isPortAvailable(Number(call.port), typeof call.host === "string" ? call.host : undefined);

      // ---- sleep listener --------------------------------------------------------
      case "sleep.arm": {
        const sid = reqId();
        await this.disarmSleep(sid);
        const listener = await SleepListener.open({
          port: Number(call.port),
          host: typeof call.host === "string" && call.host ? call.host : "0.0.0.0",
          versionName: String(call.versionName ?? "Minecraft"),
          maxPlayers: Number(call.maxPlayers ?? 20),
          favicon: typeof call.favicon === "string" ? call.favicon : null,
          onWake: (remote) => {
            if (this.session) this.send({ type: "sleep.wake", session: this.session, serverId: sid, remote });
          },
        });
        this.sleepers.set(sid, listener);
        return null;
      }
      case "sleep.disarm":
        await this.disarmSleep(reqId());
        return null;

      // ---- install & Java --------------------------------------------------------
      case "install.javaDetect":
        return this.java.detect();
      case "install.javaInstall": {
        const major = Number(call.major);
        if (!Number.isInteger(major) || major < 8 || major > 40) throw new AppError(400, "invalid_java", "Java major version must be between 8 and 40");
        return this.java.install(major);
      }
      case "install.ensureJava": {
        const major = Number(call.major);
        if (!Number.isInteger(major) || major < 8 || major > 40) throw new AppError(400, "invalid_java", "Java major version must be between 8 and 40");
        const preferred = typeof call.preferred === "string" && call.preferred ? call.preferred : null;
        if (preferred) {
          const info = await inspectJava(preferred);
          if (info && isJavaCompatible(major, info.major)) return { path: preferred };
        }
        const found = await this.java.findCompatible(major);
        if (found) return { path: found.path };
        return { path: (await this.java.install(major)).path };
      }
      case "install.server": {
        const sid = reqId();
        const directory = String(call.directory ?? "");
        const software = String(call.software ?? "");
        const version = String(call.version ?? "");
        const build = typeof call.build === "string" ? call.build : null;
        await this.registerServerDir(sid, directory);
        await fsp.mkdir(directory, { recursive: true });
        return this.runTrackedJob(call, "server.install", sid, String(call.title ?? `Install ${software} ${version}`), async (progress) => {
          const provider = getProvider(software);
          progress("Resolving Java requirement", 5);
          const req = await provider.javaRequirement(version);
          let javaPath = typeof call.javaPath === "string" && call.javaPath ? call.javaPath : null;
          if (!javaPath) {
            const existing = await this.java.findCompatible(req.major);
            if (existing) javaPath = existing.path;
            else {
              progress(`Installing Java ${req.major}`, 15);
              javaPath = (await this.java.install(req.major)).path;
            }
          }
          progress(`Installing ${provider.label} ${version}`, 30);
          const installed = await provider.install({
            directory,
            version,
            build,
            javaPath,
            onProgress: (stage, p) => progress(stage, p?.total ? 30 + Math.round((p.received / p.total) * 60) : null),
          });
          if (call.acceptEula) await fsp.writeFile(path.join(directory, "eula.txt"), "eula=true\n", "utf8");
          progress("Installed", 100);
          return { ...installed, javaMajor: req.major, javaPath };
        });
      }

      // ---- backups ---------------------------------------------------------------
      case "backup.create": {
        const sid = reqId();
        const filename = safeBackupName(call.filename);
        const srvDir = this.serverDirs.get(sid);
        if (!srvDir) throw new AppError(404, "not_found", `Unknown server directory for "${sid}"`);
        const backupDir = path.join(dataLayout(this.opts.dataDir).backups, sid);
        await fsp.mkdir(backupDir, { recursive: true });
        const destination = path.join(backupDir, filename);
        const excludeSet = new Set(Array.isArray(call.exclude) ? call.exclude.map(String) : []);
        return this.runTrackedJob(call, "server.backup", sid, String(call.title ?? `Backup ${sid}`), async (progress) => {
          const running = this.opts.runtime.connected && this.opts.runtime.isRunning(sid);
          if (running) {
            progress("Flushing worlds", 5);
            await this.opts.runtime.send(sid, "save-off");
            this.pausedSaves.add(sid);
            await this.opts.runtime.query(sid, "save-all flush", /Saved the game|Nothing changed/i, { timeoutMs: 30_000 }).catch(() => null);
          }
          try {
            await this.opts.runtime.share(sid).catch(() => undefined);
            progress("Creating archive", 15);
            const result = await createZip({
              sourceDir: srvDir,
              destination,
              exclude: (rel) => excludeSet.has(rel) || isBackupExcluded(rel),
              onProgress: (p) => progress("Creating archive", p.totalBytes ? 15 + Math.round((p.bytesProcessed / p.totalBytes) * 80) : null),
            });
            progress("Completed", 100);
            return { filename, size: result.size, sha256: result.sha256, files: result.files };
          } finally {
            if (running) {
              this.pausedSaves.delete(sid);
              await this.opts.runtime.send(sid, "save-on").catch(() => undefined);
            }
          }
        });
      }
      case "backup.list": {
        const sid = reqId();
        const backupDir = path.join(dataLayout(this.opts.dataDir).backups, sid);
        const out: { filename: string; size: number; modifiedAt: number }[] = [];
        for (const name of await fsp.readdir(backupDir).catch(() => [] as string[])) {
          if (!/^[a-zA-Z0-9._-]{1,120}\.zip$/.test(name)) continue;
          const st = await fsp.stat(path.join(backupDir, name)).catch(() => null);
          if (st?.isFile()) out.push({ filename: name, size: st.size, modifiedAt: st.mtimeMs });
        }
        return out.sort((a, b) => b.modifiedAt - a.modifiedAt);
      }
      case "backup.verify": {
        const sid = reqId();
        const filename = safeBackupName(call.filename);
        const file = path.join(dataLayout(this.opts.dataDir).backups, sid, filename);
        return verifyZip(file, typeof call.expectedSha256 === "string" ? call.expectedSha256 : null);
      }
      case "backup.restore": {
        const sid = reqId();
        if (this.opts.runtime.connected && this.opts.runtime.isRunning(sid)) {
          throw new AppError(409, "server_running", "Stop the server before restoring a backup");
        }
        const filename = safeBackupName(call.filename);
        const srvDir = this.serverDirs.get(sid);
        if (!srvDir) throw new AppError(404, "not_found", `Unknown server directory for "${sid}"`);
        const file = path.join(dataLayout(this.opts.dataDir).backups, sid, filename);
        const staging = path.join(dataLayout(this.opts.dataDir).tmp, `restore-${crypto.randomUUID().slice(0, 12)}`);
        return this.runTrackedJob(call, "server.restore", sid, String(call.title ?? `Restore ${sid}`), async (progress) => {
          try {
            progress("Verifying archive", 10);
            const check = await verifyZip(file, typeof call.expectedSha256 === "string" ? call.expectedSha256 : null);
            if (!check.ok) throw new AppError(422, "backup_invalid", check.error ?? "Backup verification failed");
            progress("Extracting archive", 35);
            const extracted = await extractZip({
              file,
              destination: staging,
              onProgress: (p) => progress("Extracting archive", p.totalBytes ? 35 + Math.round((p.bytesProcessed / p.totalBytes) * 45) : null),
            });
            progress("Applying files", 85);
            await fsp.mkdir(srvDir, { recursive: true });
            // Same rules as a local restore: the server jar, libraries and CraftPanel's marker stay in place.
            for (const existing of await fsp.readdir(srvDir)) {
              if (isBackupExcluded(existing)) continue;
              await fsp.rm(path.join(srvDir, existing), { recursive: true, force: true });
            }
            for (const entry of await fsp.readdir(staging)) {
              if (isBackupExcluded(entry)) continue;
              await fsp.rename(path.join(staging, entry), path.join(srvDir, entry));
            }
            progress("Restored", 100);
            return extracted;
          } finally {
            await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
          }
        });
      }
      case "backup.pushToPanel": {
        const sid = reqId();
        const file = path.join(dataLayout(this.opts.dataDir).backups, sid, safeBackupName(call.filename));
        const urlPath = String(call.urlPath ?? "");
        if (!urlPath.startsWith("/api/agent/transfers/")) throw new AppError(400, "invalid_transfer", "Invalid transfer endpoint");
        return pinnedStreamUpload(`${this.opts.panelUrl}${urlPath}`, file, String(call.token ?? ""), { pinSha256: this.opts.pinSha256 });
      }
      case "backup.delete": {
        const sid = reqId();
        const filename = safeBackupName(call.filename);
        await fsp.rm(path.join(dataLayout(this.opts.dataDir).backups, sid, filename), { force: false });
        return null;
      }

      // ---- streaming HTTP transfers ----------------------------------------------
      case "transfer.uploadToPanel": {
        const sourcePath = path.resolve(String(call.sourcePath ?? ""));
        if (!isInsideDir(this.opts.dataDir, sourcePath)) throw new AppError(403, "forbidden", "Transfer source must reside inside the agent data directory");
        const urlPath = String(call.urlPath ?? "");
        if (!urlPath.startsWith("/api/agent/transfers/")) throw new AppError(400, "invalid_transfer", "Invalid transfer endpoint");
        return pinnedStreamUpload(`${this.opts.panelUrl}${urlPath}`, sourcePath, String(call.token ?? ""), { pinSha256: this.opts.pinSha256 });
      }
      case "transfer.downloadFromPanel": {
        const destPath = path.resolve(String(call.destinationPath ?? ""));
        if (!isInsideDir(this.opts.dataDir, destPath)) throw new AppError(403, "forbidden", "Transfer destination must reside inside the agent data directory");
        const urlPath = String(call.urlPath ?? "");
        if (!urlPath.startsWith("/api/agent/transfers/")) throw new AppError(400, "invalid_transfer", "Invalid transfer endpoint");
        return pinnedStreamDownload(`${this.opts.panelUrl}${urlPath}`, destPath, String(call.token ?? ""), {
          pinSha256: this.opts.pinSha256,
          expectedSha256: typeof call.expectedSha256 === "string" ? call.expectedSha256 : null,
          maxBytes: typeof call.maxBytes === "number" ? call.maxBytes : undefined,
        });
      }

      default:
        throw new AppError(400, "unsupported_method", `Unsupported agent operation: ${call.method}`);
    }
  }

  private async runTrackedJob<T>(
    call: AgentCallMessage,
    kind: string,
    serverId: string | null,
    title: string,
    fn: (progress: (stage: string, percent?: number | null) => void) => Promise<T>,
  ): Promise<T> {
    const jobId = typeof call.jobId === "string" && call.jobId ? call.jobId : crypto.randomUUID();
    const startedAt = Date.now();
    const actor = typeof call.actor === "string" ? call.actor : null;
    const job: Omit<AgentJobProgressMessage, "type" | "session"> = {
      jobId, kind, serverId, title, actor, state: "running", stage: "Starting", percent: 0, error: null, hint: null, startedAt, updatedAt: startedAt, finishedAt: null,
    };
    this.activeJobs.set(jobId, job);
    const emit = () => {
      if (this.session) this.send({ type: "job.progress", session: this.session, ...job });
    };
    emit();
    const progress = (stage: string, percent: number | null = null) => {
      job.stage = stage;
      job.percent = percent === null ? null : Math.max(0, Math.min(100, Math.round(percent)));
      job.updatedAt = Date.now();
      emit();
    };
    try {
      const result = await fn(progress);
      job.state = "succeeded";
      job.percent = 100;
      job.updatedAt = Date.now();
      job.finishedAt = job.updatedAt;
      emit();
      return result;
    } catch (err) {
      job.state = "failed";
      job.error = (err as Error).message;
      job.updatedAt = Date.now();
      job.finishedAt = job.updatedAt;
      emit();
      throw err;
    } finally {
      this.activeJobs.delete(jobId);
    }
  }

  private async disarmSleep(serverId: string): Promise<void> {
    const existing = this.sleepers.get(serverId);
    if (!existing) return;
    this.sleepers.delete(serverId);
    await existing.close().catch(() => undefined);
  }
}

function safeBackupName(raw: unknown): string {
  const name = typeof raw === "string" ? raw : "";
  if (!/^[a-zA-Z0-9._-]{1,120}\.zip$/.test(name) || name.includes("..")) {
    throw new AppError(400, "invalid_filename", "Invalid backup archive name");
  }
  return name;
}
