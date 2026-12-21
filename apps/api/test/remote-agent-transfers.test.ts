import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, jobs } from "@craftpanel/database";
import { dataLayout, LocalAgent } from "@craftpanel/server-runtime";
import { createContext } from "../src/bootstrap";
import { buildApp } from "../src/app";
import type { AppContext } from "../src/context";
import { TRANSFER_HEADER } from "../src/services/agent-transfers";
import type { RemoteHostClient } from "../src/services/host-hub";
import { pairRemoteAgent, RemoteAgentDaemon } from "../src/services/remote-agent-daemon";

async function waitFor(fn: () => boolean, timeoutMs = 5_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

describe("remote agent backups, jobs & signed HTTP transfers (Phase D)", () => {
  let panelRoot: string;
  let agentRoot: string;
  let ctx: AppContext;
  let app: FastifyInstance;
  let panelUrl: string;
  let agentRuntime: LocalAgent;
  let daemon: RemoteAgentDaemon;
  let hostId: string;

  beforeAll(async () => {
    panelRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-panel-d-"));
    agentRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-agent-d-"));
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
    const owner = { cookie: String(res.headers["set-cookie"]).split(";")[0]!, csrf: res.json().csrfToken };
    const created = await app.inject({
      method: "POST",
      url: "/api/hosts",
      payload: { name: "Backup Worker" },
      headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf },
    });
    const { host, pairingToken } = created.json() as { host: { id: string }; pairingToken: string };
    hostId = host.id;

    agentRuntime = new LocalAgent();
    const identity = await pairRemoteAgent({ dataDir: agentRoot, panelUrl, token: pairingToken });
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

  it("enforces single-use tokens, direction, size limit, and SHA-256 on transfers", async () => {
    const dest = path.join(panelRoot, "tmp", "checked.bin");
    const good = ctx.transfers.create({ hostId, direction: "upload", filePath: dest, maxBytes: 100 });
    expect((await fetch(`${panelUrl}${good.urlPath}`, { method: "POST", headers: { "Content-Type": "application/octet-stream", [TRANSFER_HEADER]: "wrong" }, body: "abc" })).status).toBe(401);
    expect((await fetch(`${panelUrl}${good.urlPath}`, { method: "GET", headers: { [TRANSFER_HEADER]: good.token } })).status).toBe(403);
    expect((await fetch(`${panelUrl}${good.urlPath}`, { method: "POST", headers: { "Content-Type": "application/octet-stream", [TRANSFER_HEADER]: good.token }, body: "hello" })).status).toBe(200);
    // Consumed ticket cannot be reused.
    expect((await fetch(`${panelUrl}${good.urlPath}`, { method: "POST", headers: { "Content-Type": "application/octet-stream", [TRANSFER_HEADER]: good.token }, body: "again" })).status).toBe(404);
    expect(await fsp.readFile(dest, "utf8")).toBe("hello");

    const tooBigDest = path.join(panelRoot, "tmp", "toobig.bin");
    const tooBig = ctx.transfers.create({ hostId, direction: "upload", filePath: tooBigDest, maxBytes: 3 });
    expect((await fetch(`${panelUrl}${tooBig.urlPath}`, { method: "POST", headers: { "Content-Type": "application/octet-stream", [TRANSFER_HEADER]: tooBig.token }, body: "123456" })).status).toBe(413);
    expect(await fsp.access(tooBigDest).then(() => true, () => false)).toBe(false);

    const badHashDest = path.join(panelRoot, "tmp", "badhash.bin");
    const badHash = ctx.transfers.create({ hostId, direction: "upload", filePath: badHashDest, maxBytes: 100, expectedSha256: "0".repeat(64) });
    expect((await fetch(`${panelUrl}${badHash.urlPath}`, { method: "POST", headers: { "Content-Type": "application/octet-stream", [TRANSFER_HEADER]: badHash.token }, body: "xyz" })).status).toBe(422);
    expect(await fsp.access(badHashDest).then(() => true, () => false)).toBe(false);
  });

  it("creates, verifies, streams to/from panel, restores, and tracks remote backup jobs", async () => {
    const client = ctx.hosts.require(hostId) as RemoteHostClient;
    const srvId = "srv-bk-1";
    const srvDir = path.join(dataLayout(agentRoot).servers, srvId);
    await fsp.mkdir(path.join(srvDir, "world"), { recursive: true });
    await fsp.writeFile(path.join(srvDir, ".craftpanel"), "marker\n");
    await fsp.writeFile(path.join(srvDir, "server.properties"), "motd=Original\n");
    await fsp.writeFile(path.join(srvDir, "world", "level.dat"), "world-data-v1");
    await client.remoteFs(srvId).register(srvDir);

    const backups = client.backups(srvId);
    await expect(backups.create({ filename: "../evil.zip" })).rejects.toMatchObject({ status: 400 });

    const jobId = crypto.randomUUID();
    const created = await backups.create({ filename: "snap-1.zip", jobId, title: "Remote backup", actor: "owner" });
    expect(created.size).toBeGreaterThan(0);
    // server.properties and the world; the .craftpanel marker never goes into an archive (as with local backups).
    expect(created.files).toBeGreaterThanOrEqual(2);

    // Poll for async job.progress persistence.
    const pollEnd = Date.now() + 2000;
    let recorded: typeof jobs.$inferSelect | undefined;
    while (Date.now() < pollEnd) {
      [recorded] = await ctx.database.db.select().from(jobs).where(eq(jobs.id, jobId));
      if (recorded?.state === "succeeded") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(recorded).toMatchObject({ id: jobId, hostId, serverId: srvId, kind: "server.backup", state: "succeeded", percent: 100 });

    expect((await backups.list()).map((b) => b.filename)).toEqual(["snap-1.zip"]);
    expect((await backups.verify("snap-1.zip", created.sha256)).ok).toBe(true);
    expect((await backups.verify("snap-1.zip", "f".repeat(64))).ok).toBe(false);

    // Stream backup archive from agent to panel via signed HTTP transfer.
    const panelCopy = path.join(panelRoot, "tmp", "pulled-snap-1.zip");
    const uploadTicket = ctx.transfers.create({ hostId, direction: "upload", filePath: panelCopy, maxBytes: 10_000_000, expectedSha256: created.sha256 });
    const agentBackupPath = path.join(dataLayout(agentRoot).backups, srvId, "snap-1.zip");
    const upRes = await client.transfers.uploadToPanel({ sourcePath: agentBackupPath, urlPath: uploadTicket.urlPath, token: uploadTicket.token });
    expect(upRes).toEqual({ size: created.size, sha256: created.sha256 });

    // Stream it back to a new path on the agent via signed HTTP download.
    const dlDest = path.join(dataLayout(agentRoot).backups, srvId, "pushed-snap-1.zip");
    const dlTicket = ctx.transfers.create({ hostId, direction: "download", filePath: panelCopy, maxBytes: 10_000_000, expectedSha256: created.sha256 });
    const dlRes = await client.transfers.downloadFromPanel({ destinationPath: dlDest, urlPath: dlTicket.urlPath, token: dlTicket.token, expectedSha256: created.sha256 });
    expect(dlRes).toEqual({ size: created.size, sha256: created.sha256 });

    // Reject transfer paths outside the agent data directory.
    await expect(client.transfers.uploadToPanel({ sourcePath: panelCopy, urlPath: uploadTicket.urlPath, token: "x" })).rejects.toMatchObject({ status: 403 });

    // Overwrite server files and restore from the pulled-and-pushed archive.
    await fsp.writeFile(path.join(srvDir, "server.properties"), "motd=Corrupted\n");
    await fsp.rm(path.join(srvDir, "world", "level.dat"));
    await backups.restore({ filename: "pushed-snap-1.zip", expectedSha256: created.sha256 });
    expect(await fsp.readFile(path.join(srvDir, "server.properties"), "utf8")).toBe("motd=Original\n");
    expect(await fsp.readFile(path.join(srvDir, "world", "level.dat"), "utf8")).toBe("world-data-v1");
    expect(await fsp.readFile(path.join(srvDir, ".craftpanel"), "utf8")).toBe("marker\n");

    await backups.delete("snap-1.zip");
    await backups.delete("pushed-snap-1.zip");
    expect(await backups.list()).toEqual([]);
  });

  it("does not interrupt remote running jobs during local dashboard recovery", async () => {
    const remoteJobId = crypto.randomUUID();
    const now = Date.now();
    await ctx.database.db.insert(jobs).values({
      id: remoteJobId,
      hostId,
      kind: "server.install",
      serverId: "srv-remote-install",
      title: "Remote install",
      actor: "owner",
      state: "running",
      stage: "Downloading",
      percent: 42,
      attempt: 1,
      startedAt: now,
      updatedAt: now,
    });
    await ctx.jobs.recover();
    const [after] = await ctx.database.db.select().from(jobs).where(eq(jobs.id, remoteJobId));
    expect(after?.state).toBe("running");
  });
});
