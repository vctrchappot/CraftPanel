import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { dataLayout, emptyRuntimeInfo, type AgentEvents, type RuntimeAgent } from "@craftpanel/server-runtime";
import type { ConsoleLine, ServerStatus } from "@craftpanel/shared";

// No network: a stand-in provider writes a jar, and "Java" is the current Node executable.
vi.mock("@craftpanel/minecraft-providers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@craftpanel/minecraft-providers")>();
  const fsp = await import("node:fs/promises");
  const path = await import("node:path");
  const provider = {
    label: "Paper",
    listVersions: async () => [{ id: "1.21.4" }],
    javaRequirement: async () => ({ major: 21 }),
    install: async ({ directory }: { directory: string }) => {
      await fsp.writeFile(path.join(directory, "server.jar"), "fake-jar");
      return { jarFile: "server.jar", sha: "f".repeat(64), build: "99" };
    },
  };
  class FakeJava {
    detect = async () => [];
    findCompatible = async () => ({ path: process.execPath, major: 21 });
    install = async () => ({ path: process.execPath, version: "21", major: 21, vendor: null });
  }
  return { ...original, getProvider: () => provider, JavaManager: FakeJava };
});

import { createContext } from "../src/bootstrap";
import { buildApp } from "../src/app";
import type { AppContext } from "../src/context";
import { pairRemoteAgent, RemoteAgentDaemon } from "../src/services/remote-agent-daemon";

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

/** A runtime that "runs" servers without a game: enough to follow a server through its life on a remote host. */
class FakeRuntime extends EventEmitter<AgentEvents> {
  readonly connected = true;
  readonly identity = null;
  readonly started: { id: string; directory: string; javaPath: string }[] = [];
  readonly commands: string[] = [];
  private state = new Map<string, { status: ServerStatus; lines: ConsoleLine[] }>();
  private entry(id: string) {
    let e = this.state.get(id);
    if (!e) this.state.set(id, (e = { status: "stopped", lines: [] }));
    return e;
  }
  private say(id: string, text: string) {
    const e = this.entry(id);
    const line: ConsoleLine = { seq: e.lines.length, ts: Date.now(), stream: "stdout", level: "INFO", text };
    e.lines.push(line);
    this.emit("lines", id, [line]);
  }
  private set(id: string, status: ServerStatus) {
    this.entry(id).status = status;
    this.emit("status", id, status, undefined);
  }
  owns = (id: string) => this.state.has(id);
  serverIds = () => [...this.state.keys()];
  checkPaths = async () => ({ problems: [], warnings: [] }) as never;
  async start(id: string, spec: { directory: string; javaPath: string }) {
    this.started.push({ id, directory: spec.directory, javaPath: spec.javaPath });
    this.set(id, "starting");
    this.say(id, "Starting minecraft server");
    this.set(id, "running");
    this.say(id, 'Done (0.1s)! For help, type "help"');
  }
  async configure(id: string) {
    this.entry(id);
  }
  async stop(id: string) {
    this.set(id, "stopping");
    this.set(id, "stopped");
    return true;
  }
  async kill(id: string) {
    this.set(id, "stopped");
  }
  share = async () => undefined;
  setLimits = async () => undefined;
  async send(id: string, command: string) {
    this.commands.push(command);
    this.say(id, `> ${command}`);
  }
  query = async () => null;
  status = (id: string): ServerStatus => this.state.get(id)?.status ?? "stopped";
  info = () => emptyRuntimeInfo();
  history = (id: string, limit = 2000) => (this.state.get(id)?.lines ?? []).slice(-limit);
  latestMetrics = () => null;
  watch = () => () => undefined;
  isRunning = (id: string) => ["starting", "running", "stopping"].includes(this.status(id));
  probeOrphan = async () => false;
  terminatePid = async () => false;
  forget = async (id: string) => void this.state.delete(id);
  shutdown = async () => undefined;
  stopAll = async () => [];
  configureAutoStart = async () => undefined;
  disconnect = async () => undefined;
}

describe("servers on a remote host", () => {
  let panelRoot: string;
  let agentRoot: string;
  let ctx: AppContext;
  let app: FastifyInstance;
  let panelUrl: string;
  let owner: { cookie: string; csrf: string };
  let runtime: FakeRuntime;
  let daemon: RemoteAgentDaemon;
  let hostId: string;
  let serverId: string;
  let serverDir: string;

  const api = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as "GET", url, payload: payload as never, headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf } });

  beforeAll(async () => {
    panelRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-rs-panel-"));
    agentRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-rs-agent-"));
    ctx = await createContext({
      profile: "local", host: "127.0.0.1", port: 0, serveWeb: false, webDir: null, logFormat: "json", tls: null, layout: dataLayout(panelRoot),
      corsOrigins: [], secureCookies: false, trustProxy: false, publicUrl: null, sessionTtlMs: 3600_000, logLevel: "silent", isLoopbackOnly: true,
    });
    app = await buildApp(ctx, { logger: { level: "error" } });
    await app.listen({ host: "127.0.0.1", port: 0 });
    panelUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const res = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "owner-password-1" } });
    owner = { cookie: String(res.headers["set-cookie"]).split(";")[0]!, csrf: res.json().csrfToken };

    const created = await api("POST", "/api/hosts", { name: "Test Worker" });
    const { host, pairingToken } = created.json() as { host: { id: string }; pairingToken: string };
    hostId = host.id;
    runtime = new FakeRuntime();
    const identity = await pairRemoteAgent({ dataDir: agentRoot, panelUrl, token: pairingToken });
    daemon = new RemoteAgentDaemon({
      dataDir: agentRoot, panelUrl: identity.panelUrl, hostId: identity.hostId, privateKeyPem: identity.privateKeyPem,
      runtime: runtime as unknown as RuntimeAgent, reconnectBaseMs: 50, hostSampleMs: 60_000, log: () => undefined,
    });
    await daemon.start();
    await waitFor(() => daemon.connected && ctx.hostHub.isConnected(hostId));
  }, 30_000);

  afterAll(async () => {
    await daemon?.stop();
    await ctx?.hostHub.closeAll();
    await ctx?.monitoring.stop();
    await app?.close();
    ctx?.database.close();
    await fsp.rm(panelRoot, { recursive: true, force: true });
    await fsp.rm(agentRoot, { recursive: true, force: true });
  });

  it("creates a server on the host and installs it there", async () => {
    const res = await api("POST", "/api/servers", { name: "Remote Survival", software: "paper", mcVersion: "1.21.4", memoryMb: 1024, port: 25570, acceptEula: true, hostId });
    expect(res.statusCode, res.body).toBe(200);
    const created = res.json() as { id: string; hostId: string; hostName: string; directory: string };
    serverId = created.id;
    serverDir = created.directory;
    expect(created.hostId).toBe(hostId);
    expect(created.hostName).toBe("Test Worker");
    // The directory is the agent's, not the dashboard's.
    expect(serverDir.startsWith(dataLayout(agentRoot).servers)).toBe(true);
    expect(serverDir.startsWith(dataLayout(panelRoot).servers)).toBe(false);
    await expect(fsp.access(path.join(dataLayout(panelRoot).servers, path.basename(serverDir)))).rejects.toThrow();

    await waitFor(async () => (await api("GET", `/api/servers/${serverId}`)).json().installState === "installed", 15_000);
    expect(await fsp.readFile(path.join(serverDir, "server.jar"), "utf8")).toBe("fake-jar");
    expect(await fsp.readFile(path.join(serverDir, "eula.txt"), "utf8")).toContain("eula=true");
    expect(await fsp.readFile(path.join(serverDir, "server.properties"), "utf8")).toContain("server-port=25570");
    await expect(fsp.access(path.join(serverDir, ".craftpanel"))).resolves.toBeUndefined();

    const list = (await api("GET", "/api/servers")).json() as { id: string; hostId: string; hostName: string }[];
    expect(list.find((s) => s.id === serverId)).toMatchObject({ hostId, hostName: "Test Worker" });
  });

  it("keeps ports per host: the same port is free on the dashboard machine", async () => {
    const dupe = await api("POST", "/api/servers", { name: "Dupe", software: "paper", mcVersion: "1.21.4", memoryMb: 1024, port: 25570, hostId });
    expect(dupe.statusCode).toBe(409);
    const local = await api("POST", "/api/servers", { name: "Local One", software: "paper", mcVersion: "1.21.4", memoryMb: 1024, port: 25570 });
    expect(local.statusCode, local.body).toBe(200);
    const id = (local.json() as { id: string }).id;
    expect((local.json() as { hostId: string }).hostId).toBe("local");
    await waitFor(async () => ["installed", "failed"].includes((await api("GET", `/api/servers/${id}`)).json().installState), 15_000);
    await api("DELETE", `/api/servers/${id}?deleteFiles=true`);
  });

  it("starts, runs commands on and stops the server through the agent", async () => {
    expect((await api("POST", `/api/servers/${serverId}/start`)).statusCode).toBe(202);
    await waitFor(async () => (await api("GET", `/api/servers/${serverId}`)).json().status === "running");
    expect(runtime.started.at(-1)).toMatchObject({ id: serverId, directory: serverDir, javaPath: process.execPath });

    const lines = (await api("GET", `/api/servers/${serverId}/console`)).json() as { text: string }[];
    expect(lines.some((l) => l.text.includes("Done"))).toBe(true);
    expect((await api("POST", `/api/servers/${serverId}/command`, { command: "say hi" })).statusCode).toBe(204);
    expect(runtime.commands).toContain("say hi");

    expect((await api("POST", `/api/servers/${serverId}/stop`)).statusCode).toBe(202);
    await waitFor(async () => (await api("GET", `/api/servers/${serverId}`)).json().status === "stopped");
  });

  it("manages files and server.properties inside the agent's sandbox", async () => {
    const put = await api("PUT", `/api/servers/${serverId}/files/content`, { path: "notes/hello.txt", content: "hello remote" });
    expect(put.statusCode, put.body).toBe(204);
    expect(await fsp.readFile(path.join(serverDir, "notes", "hello.txt"), "utf8")).toBe("hello remote");
    expect((await api("GET", `/api/servers/${serverId}/files/content?path=notes/hello.txt`)).json().content).toBe("hello remote");
    const listing = (await api("GET", `/api/servers/${serverId}/files?path=notes`)).json() as { entries: { name: string }[] };
    expect(listing.entries.map((e) => e.name)).toEqual(["hello.txt"]);

    // Traversal stays inside the agent's sandbox.
    expect((await api("GET", `/api/servers/${serverId}/files/content?path=../../identity.json`)).statusCode).toBeGreaterThanOrEqual(400);

    expect((await api("POST", `/api/servers/${serverId}/files/mkdir`, { path: "plugins-data" })).statusCode).toBe(204);
    expect((await api("POST", `/api/servers/${serverId}/files/rename`, { from: "notes/hello.txt", to: "plugins-data/hello.txt" })).statusCode).toBe(204);

    const dl = await api("GET", `/api/servers/${serverId}/files/download?path=plugins-data/hello.txt`);
    expect(dl.statusCode, dl.body).toBe(200);
    expect(dl.body).toBe("hello remote");

    const form = new FormData();
    form.append("file", new Blob(["uploaded through the panel"]), "up.txt");
    const up = await fetch(`${panelUrl}/api/servers/${serverId}/files/upload?path=plugins-data`, { method: "POST", body: form, headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf } });
    expect(up.status).toBe(204);
    expect(await fsp.readFile(path.join(serverDir, "plugins-data", "up.txt"), "utf8")).toBe("uploaded through the panel");

    expect((await api("DELETE", `/api/servers/${serverId}/files?path=plugins-data`)).statusCode).toBe(204);
    await expect(fsp.access(path.join(serverDir, "plugins-data"))).rejects.toThrow();

    const props = (await api("GET", `/api/servers/${serverId}/properties`)).json() as { values: Record<string, string> };
    expect(props.values["server-port"]).toBe("25570");
    expect((await api("PUT", `/api/servers/${serverId}/properties`, { values: { motd: "Hello from afar" } })).statusCode).toBe(204);
    expect(await fsp.readFile(path.join(serverDir, "server.properties"), "utf8")).toContain("motd=Hello from afar");
  });

  it("answers 501 for features that need the files on the dashboard's disk", async () => {
    for (const url of [`/api/servers/${serverId}/plugins`, `/api/servers/${serverId}/worlds`, `/api/servers/${serverId}/network`]) {
      const res = await api("GET", url);
      expect(res.statusCode, url).toBe(501);
      expect(res.json().error?.code ?? res.json().code).toBe("remote_unsupported");
    }
  });

  it("backs up, downloads, restores and deletes backups kept on the host", async () => {
    await fsp.writeFile(path.join(serverDir, "level.txt"), "before");
    expect((await api("POST", `/api/servers/${serverId}/backups`, { note: "remote test" })).statusCode).toBe(202);
    let backupId = "";
    await waitFor(async () => {
      const list = (await api("GET", `/api/backups?serverId=${serverId}`)).json() as { id: string; status: string }[];
      const done = list.find((b) => b.status === "completed");
      if (done) backupId = done.id;
      return !!done;
    }, 15_000);
    const archives = await fsp.readdir(path.join(dataLayout(agentRoot).backups, serverId));
    expect(archives).toHaveLength(1);
    // Nothing of it lands on the dashboard's backup disk.
    await expect(fsp.readdir(path.join(dataLayout(panelRoot).backups, serverId))).rejects.toThrow();

    expect((await api("POST", `/api/backups/${backupId}/verify`)).json().ok).toBe(true);

    const dl = await app.inject({ method: "GET", url: `/api/backups/${backupId}/download`, headers: { cookie: owner.cookie } });
    expect(dl.statusCode).toBe(200);
    expect(dl.rawPayload.subarray(0, 2).toString()).toBe("PK");

    await fsp.writeFile(path.join(serverDir, "level.txt"), "after");
    const restore = await api("POST", `/api/backups/${backupId}/restore`);
    expect(restore.statusCode, restore.body).toBe(204);
    expect(await fsp.readFile(path.join(serverDir, "level.txt"), "utf8")).toBe("before");
    // Like a local restore: the jar and CraftPanel's marker stay put.
    expect(await fsp.readFile(path.join(serverDir, "server.jar"), "utf8")).toBe("fake-jar");
    await expect(fsp.access(path.join(serverDir, ".craftpanel"))).resolves.toBeUndefined();

    const all = (await api("GET", `/api/backups?serverId=${serverId}`)).json() as { id: string; kind: string }[];
    expect(all.some((b) => b.kind === "pre-restore")).toBe(true);
    for (const b of all) expect((await api("DELETE", `/api/backups/${b.id}`)).statusCode).toBe(204);
    expect(await fsp.readdir(path.join(dataLayout(agentRoot).backups, serverId))).toEqual([]);
  });

  it("reports an unreachable host honestly and queues nothing", async () => {
    await daemon.stop();
    await waitFor(() => !ctx.hostHub.isConnected(hostId));
    const detail = (await api("GET", `/api/servers/${serverId}`)).json() as { status: string };
    expect(detail.status).toBe("unknown");
    const start = await api("POST", `/api/servers/${serverId}/start`);
    expect(start.statusCode).toBe(503);
    expect(start.json().error?.code ?? start.json().code).toBe("host_disconnected");
    expect((await api("GET", `/api/servers/${serverId}/files`)).statusCode).toBe(503);
    expect((await api("POST", `/api/servers/${serverId}/backups`, {})).statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 300));
    const list = (await api("GET", `/api/backups?serverId=${serverId}`)).json() as unknown[];
    expect(list).toHaveLength(0);
    await daemon.start();
    await waitFor(() => ctx.hostHub.isConnected(hostId));
  });

  it("deletes the server and its directory on the host", async () => {
    await waitFor(async () => (await api("GET", `/api/servers/${serverId}`)).json().status === "stopped");
    expect((await api("DELETE", `/api/servers/${serverId}?deleteFiles=true`)).statusCode).toBe(204);
    await expect(fsp.access(serverDir)).rejects.toThrow();
    expect((await api("GET", `/api/servers/${serverId}`)).statusCode).toBe(404);
  });
});
