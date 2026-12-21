import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { dataLayout, LocalAgent } from "@craftpanel/server-runtime";
import { createContext } from "../src/bootstrap";
import { buildApp } from "../src/app";
import type { AppContext } from "../src/context";
import type { RemoteHostClient } from "../src/services/host-hub";
import { normalizePin, openAgentClientSocket, pinnedJsonPost } from "../src/services/pinned-ws";
import { pairRemoteAgent, readAgentIdentity, RemoteAgentDaemon } from "../src/services/remote-agent-daemon";
import { writeVarInt } from "../src/services/sleep-listener";

async function waitFor(fn: () => boolean, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen({ host: "127.0.0.1", port: 0 }, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function buildLoginPacket(host: string, port: number): Buffer {
  const hostBuf = Buffer.from(host, "utf8");
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  const hsBody = Buffer.concat([writeVarInt(0), writeVarInt(769), writeVarInt(hostBuf.length), hostBuf, portBuf, writeVarInt(2)]);
  const hs = Buffer.concat([writeVarInt(hsBody.length), hsBody]);
  const loginName = Buffer.from("Steve", "utf8");
  const uuid = Buffer.alloc(16);
  const loginBody = Buffer.concat([writeVarInt(0), writeVarInt(loginName.length), loginName, uuid]);
  const login = Buffer.concat([writeVarInt(loginBody.length), loginBody]);
  return Buffer.concat([hs, login]);
}

describe("standalone remote agent daemon (Phase C)", () => {
  let panelRoot: string;
  let agentRoot: string;
  let ctx: AppContext;
  let app: FastifyInstance;
  let panelUrl: string;
  let owner: { cookie: string; csrf: string };
  let agentRuntime: LocalAgent;
  let daemon: RemoteAgentDaemon;
  let hostId: string;

  beforeAll(async () => {
    panelRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-panel-c-"));
    agentRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-agent-c-"));
    await fsp.mkdir(dataLayout(agentRoot).servers, { recursive: true });

    ctx = await createContext({
      profile: "local",
      host: "127.0.0.1",
      port: 0,
      serveWeb: false,
      webDir: null,
      logFormat: "json",
      tls: null,
      layout: dataLayout(panelRoot),
      corsOrigins: [],
      secureCookies: false,
      trustProxy: false,
      publicUrl: null,
      sessionTtlMs: 3600_000,
      logLevel: "silent",
      isLoopbackOnly: true,
    });
    app = await buildApp(ctx, { logger: { level: "error" } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = app.server.address() as { port: number };
    panelUrl = `http://127.0.0.1:${port}`;

    const res = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "owner-password-1" } });
    owner = { cookie: String(res.headers["set-cookie"]).split(";")[0]!, csrf: res.json().csrfToken };

    const created = await app.inject({
      method: "POST",
      url: "/api/hosts",
      payload: { name: "Remote Box" },
      headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf },
    });
    const { host, pairingToken } = created.json() as { host: { id: string }; pairingToken: string };
    hostId = host.id;

    agentRuntime = new LocalAgent();
    const identity = await pairRemoteAgent({
      dataDir: agentRoot,
      panelUrl,
      token: pairingToken,
      runtimeProtocol: 1,
      runtimeBuild: "agent-test-build",
    });
    expect(identity.hostId).toBe(hostId);
    expect((await readAgentIdentity(agentRoot))?.fingerprint).toBe(identity.fingerprint);

    daemon = new RemoteAgentDaemon({
      dataDir: agentRoot,
      panelUrl: identity.panelUrl,
      hostId: identity.hostId,
      privateKeyPem: identity.privateKeyPem,
      runtime: agentRuntime,
      reconnectBaseMs: 50,
      hostSampleMs: 60_000,
      log: () => undefined,
    });
    await daemon.start();
    await waitFor(() => daemon.connected && ctx.hostHub.isConnected(hostId));
  });

  afterAll(async () => {
    await daemon?.stop();
    await agentRuntime?.disconnect();
    await ctx?.hostHub.closeAll();
    await ctx?.monitoring.stop();
    await app?.close();
    ctx?.database.close();
    await fsp.rm(panelRoot, { recursive: true, force: true });
    await fsp.rm(agentRoot, { recursive: true, force: true });
  });

  it("enforces TLS for non-loopback agent URLs and validates SPKI pins", async () => {
    expect(() => normalizePin("not-a-pin")).toThrow();
    expect(normalizePin("SHA256:" + "AB:".repeat(31) + "CD")).toBe("ab".repeat(31) + "cd");
    await expect(pinnedJsonPost("http://panel.example.com/api/agent/pair", {})).rejects.toThrow(/https:\/\//);
    expect(() => openAgentClientSocket("ws://panel.example.com/api/agent/ws")).toThrow(/wss:\/\//);
  });

  it("executes sandboxed fs.* RPCs on the remote agent and blocks path escapes", async () => {
    const client = ctx.hosts.require(hostId) as RemoteHostClient;
    const srvId = "srv-remote-1";
    const srvDir = path.join(dataLayout(agentRoot).servers, srvId);
    await fsp.mkdir(srvDir, { recursive: true });
    const fsApi = client.remoteFs(srvId);

    // Must reside inside agent's servers directory.
    await expect(fsApi.register(agentRoot)).rejects.toMatchObject({ status: 400 });
    await fsApi.register(srvDir);

    await fsApi.writeText("server.properties", "motd=Hello Remote\n");
    expect(await fsApi.readText("server.properties")).toBe("motd=Hello Remote\n");
    expect(await fsApi.exists("server.properties")).toBe(true);
    expect(await fsApi.readTextIfExists("missing.txt")).toBeNull();
    expect((await fsApi.list("")).map((e) => e.name)).toContain("server.properties");
    expect((await fsApi.stat("server.properties")).type).toBe("file");
    expect(await fsApi.size("")).toBeGreaterThan(0);

    await fsApi.mkdir("plugins");
    await fsApi.rename("server.properties", "plugins/test.properties");
    expect(await fsApi.exists("plugins/test.properties")).toBe(true);
    await fsApi.remove("plugins/test.properties");
    expect(await fsApi.exists("plugins/test.properties")).toBe(false);

    // Path traversal blocked by remote ServerSandbox.
    await expect(fsApi.readText("../../agent/identity.json")).rejects.toThrow();
  });

  it("serves telemetry, disk confinement, port checks, and remote SleepListener wake events", async () => {
    const client = ctx.hosts.require(hostId) as RemoteHostClient;
    const info = await client.telemetry.hostInfo();
    expect(info.cpus).toBeGreaterThanOrEqual(1);
    expect(await client.telemetry.diskSpace(agentRoot)).toMatchObject({ total: expect.any(Number) });
    await expect(client.telemetry.diskSpace(os.tmpdir())).rejects.toMatchObject({ status: 403 });

    const port = await freePort();
    expect(await client.network.isPortAvailable(port, "127.0.0.1")).toBe(true);

    let woke: { hostId: string; serverId: string; remote: string } | null = null;
    const off = ctx.hostHub.onSleepWake((hid, sid, remote) => { woke = { hostId: hid, serverId: sid, remote }; });
    try {
      await client.sleep("srv-sleep").arm({ port, host: "127.0.0.1", versionName: "Paper 1.21.4", maxPlayers: 10 });
      expect(await client.network.isPortAvailable(port, "127.0.0.1")).toBe(false);

      await new Promise<void>((resolve, reject) => {
        const sock = net.connect({ host: "127.0.0.1", port });
        sock.once("error", reject);
        sock.once("connect", () => sock.write(buildLoginPacket("127.0.0.1", port)));
        sock.on("data", () => { sock.end(); resolve(); });
      });
      await waitFor(() => woke !== null);
      expect(woke).toMatchObject({ hostId, serverId: "srv-sleep" });
      await client.sleep("srv-sleep").disarm();
      expect(await client.network.isPortAvailable(port, "127.0.0.1")).toBe(true);
    } finally {
      off();
    }
  });

  it("restores save-on locally if the agent disconnects after save-off", async () => {
    const client = ctx.hosts.require(hostId) as RemoteHostClient;
    const runningSpy = vi.spyOn(agentRuntime, "isRunning").mockReturnValue(true);
    const sendSpy = vi.spyOn(agentRuntime, "send").mockResolvedValue(undefined);
    try {
      await client.runtime.send("srv-backup", "save-off");
      expect(sendSpy).toHaveBeenCalledWith("srv-backup", "save-off");
      await daemon.stop();
      await waitFor(() => sendSpy.mock.calls.some((c) => c[0] === "srv-backup" && c[1] === "save-on"));
    } finally {
      runningSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });
});
