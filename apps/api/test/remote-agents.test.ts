import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, hosts, servers } from "@craftpanel/database";
import {
  AGENT_PROTOCOL,
  dataLayout,
  emptyRuntimeInfo,
  generateAgentKeypair,
  signAgentChallenge,
  type AgentCallMessage,
  type AgentChallengeMessage,
  type AgentReadyMessage,
} from "@craftpanel/server-runtime";
import { AppError, LOCAL_HOST_ID, type HostSummary } from "@craftpanel/shared";
import { createContext } from "../src/bootstrap";
import { buildApp } from "../src/app";
import type { AppContext } from "../src/context";

interface TestWs {
  ws: WebSocket;
  challenge: AgentChallengeMessage;
  nextJson(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

async function openAgentWs(url: string): Promise<TestWs> {
  const ws = new WebSocket(url);
  const queue: Record<string, unknown>[] = [];
  let waiter: ((m: Record<string, unknown>) => void) | null = null;
  ws.addEventListener("message", (ev) => {
    const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
    if (waiter) {
      const fn = waiter;
      waiter = null;
      fn(parsed);
    } else queue.push(parsed);
  });
  const nextJson = () =>
    queue.length > 0
      ? Promise.resolve(queue.shift()!)
      : new Promise<Record<string, unknown>>((resolve, reject) => {
          waiter = resolve;
          ws.addEventListener("close", (ev) => reject(new Error(`closed:${ev.code}:${ev.reason}`)), { once: true });
        });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
  });
  const challenge = (await nextJson()) as unknown as AgentChallengeMessage;
  return {
    ws,
    challenge,
    nextJson,
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.addEventListener("close", () => resolve(), { once: true });
        ws.close();
      }),
  };
}

function waitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve({ code: 1006, reason: "" });
    ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
  });
}

describe("remote agents (Phase B)", () => {
  let root: string;
  let ctx: AppContext;
  let app: FastifyInstance;
  let wsUrl: string;
  let owner: { cookie: string; csrf: string };
  let admin: { cookie: string; csrf: string };

  const session = (r: { headers: Record<string, unknown>; json: () => { csrfToken: string } }) => ({
    cookie: String(r.headers["set-cookie"]).split(";")[0]!,
    csrf: r.json().csrfToken,
  });

  const authHeaders = (u: { cookie: string; csrf: string }) => ({
    cookie: u.cookie,
    "x-csrf-token": u.csrf,
  });

  beforeAll(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-remote-agents-"));
    ctx = await createContext({
      profile: "local",
      host: "127.0.0.1",
      port: 0,
      serveWeb: false,
      webDir: null,
      logFormat: "json",
      tls: null,
      layout: dataLayout(root),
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
    const addr = app.server.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${addr.port}/api/agent/ws`;

    owner = session(await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "owner-password-1" } }));
    await app.inject({
      method: "POST",
      url: "/api/users",
      payload: { username: "admin", password: "admin-password-1", role: "admin", serverScope: "all", serverRoles: {} },
      headers: authHeaders(owner),
    });
    admin = session(await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: "admin-password-1" } }));
  });

  afterAll(async () => {
    await ctx?.hostHub.closeAll();
    await ctx?.monitoring.stop();
    await app?.close();
    ctx?.database.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  it("enforces owner-only host management and protects the local host", async () => {
    expect((await app.inject({ method: "GET", url: "/api/hosts", headers: authHeaders(admin) })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/hosts", payload: { name: "Pi" }, headers: authHeaders(admin) })).statusCode).toBe(403);

    const list = (await app.inject({ method: "GET", url: "/api/hosts", headers: authHeaders(owner) })).json() as HostSummary[];
    expect(list.some((h) => h.id === LOCAL_HOST_ID)).toBe(true);

    expect((await app.inject({ method: "POST", url: `/api/hosts/${LOCAL_HOST_ID}/revoke`, headers: authHeaders(owner) })).statusCode).toBe(400);
    expect((await app.inject({ method: "DELETE", url: `/api/hosts/${LOCAL_HOST_ID}`, headers: authHeaders(owner) })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url: `/api/hosts/${LOCAL_HOST_ID}`, payload: { enabled: false }, headers: authHeaders(owner) })).statusCode).toBe(400);
  });

  it("pairs with a single-use token and Ed25519 key, rejecting bad/reused tokens and bad keys", async () => {
    const createRes = await app.inject({ method: "POST", url: "/api/hosts", payload: { name: "Raspberry Pi 5" }, headers: authHeaders(owner) });
    expect(createRes.statusCode).toBe(201);
    const { host, pairingToken } = createRes.json() as { host: HostSummary; pairingToken: string };
    expect(host.status).toBe("pending");

    // Plaintext token must never be stored in the DB.
    const [dbRow] = await ctx.database.db.select().from(hosts).where(eq(hosts.id, host.id));
    expect(dbRow?.pairingTokenHash).toBeTruthy();
    expect(dbRow?.pairingTokenHash).not.toBe(pairingToken);

    const kp = generateAgentKeypair();
    expect((await app.inject({ method: "POST", url: "/api/agent/pair", payload: { token: "wrong-token-0123456789", publicKey: kp.publicKeyPem } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/agent/pair", payload: { token: pairingToken, publicKey: "not-a-key" } })).statusCode).toBe(400);

    const pairRes = await app.inject({
      method: "POST",
      url: "/api/agent/pair",
      payload: { token: pairingToken, publicKey: kp.publicKeyPem, agentVersion: "1.4.0", runtimeProtocol: 1 },
    });
    expect(pairRes.statusCode).toBe(200);
    expect(pairRes.json()).toEqual({ hostId: host.id, name: "Raspberry Pi 5", keyFingerprint: kp.fingerprint });

    // Token is single-use.
    expect((await app.inject({ method: "POST", url: "/api/agent/pair", payload: { token: pairingToken, publicKey: kp.publicKeyPem } })).statusCode).toBe(401);

    // Reject WebSocket connections with bad signature or wrong protocol.
    const badSig = await openAgentWs(wsUrl);
    badSig.ws.send(JSON.stringify({ type: "hello", protocol: AGENT_PROTOCOL, hostId: host.id, signature: Buffer.alloc(64).toString("base64url") }));
    expect((await waitClose(badSig.ws)).code).toBe(4001);

    const badProto = await openAgentWs(wsUrl);
    badProto.ws.send(JSON.stringify({ type: "hello", protocol: AGENT_PROTOCOL + 99, hostId: host.id, signature: "x" }));
    expect((await waitClose(badProto.ws)).code).toBe(4002);
  });

  it("authenticates, replays snapshots, executes RPCs, fails cleanly on disconnect, replaces stale sockets, and revokes", async () => {
    const createRes = await app.inject({ method: "POST", url: "/api/hosts", payload: { name: "VPS Worker" }, headers: authHeaders(owner) });
    const { host, pairingToken } = createRes.json() as { host: HostSummary; pairingToken: string };
    const kp = generateAgentKeypair();
    await app.inject({ method: "POST", url: "/api/agent/pair", payload: { token: pairingToken, publicKey: kp.publicKeyPem } });

    const conn1 = await openAgentWs(wsUrl);
    const sig1 = signAgentChallenge(kp.privateKeyPem, AGENT_PROTOCOL, host.id, conn1.challenge.nonce, conn1.challenge.panelEpoch);
    conn1.ws.send(
      JSON.stringify({
        type: "hello",
        protocol: AGENT_PROTOCOL,
        hostId: host.id,
        signature: sig1,
        agentVersion: "1.4.0",
        runtimeProtocol: 1,
        runtimeBuild: "build-abc",
      }),
    );
    const ready1 = (await conn1.nextJson()) as unknown as AgentReadyMessage;
    expect(ready1.type).toBe("ready");
    expect(ctx.hostHub.isConnected(host.id)).toBe(true);

    const remote = ctx.hosts.require(host.id);
    expect(remote.connected).toBe(true);

    // Replay snapshot and push a line event + host metrics.
    const srvId = "remote-srv-1";
    conn1.ws.send(
      JSON.stringify({
        type: "snapshot",
        session: ready1.session,
        snapshot: { id: srvId, registered: true, status: "running", info: { ...emptyRuntimeInfo(), pid: 4242 }, alive: true, lines: [], metrics: null },
      }),
    );
    conn1.ws.send(
      JSON.stringify({
        type: "event",
        session: ready1.session,
        event: "lines",
        args: [srvId, [{ ts: 1, level: "INFO", text: "Done (1.2s)!" }]],
        snapshot: { id: srvId, registered: true, status: "running", info: { ...emptyRuntimeInfo(), pid: 4242 }, alive: true, metrics: null },
      }),
    );
    const metricTs = Date.now();
    conn1.ws.send(
      JSON.stringify({
        type: "host.metrics",
        session: ready1.session,
        metrics: { ts: metricTs, cpuPercent: 33.5, memoryUsedBytes: 2_000_000_000, memoryTotalBytes: 8_000_000_000, diskUsedBytes: 10_000_000_000, diskTotalBytes: 50_000_000_000 },
      }),
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(remote.runtime.status(srvId)).toBe("running");
    expect(remote.runtime.info(srvId).pid).toBe(4242);
    expect(remote.runtime.history(srvId)[0]?.text).toBe("Done (1.2s)!");
    const h = await ctx.monitoring.hostHistory("1h", host.id);
    expect(h.range === "1h" && h.samples.some((s) => s.cpuPercent === 33.5)).toBe(true);

    // Multiplexed RPC round-trip.
    const sendPromise = remote.runtime.send(srvId, "say hello");
    const callFrame = (await conn1.nextJson()) as unknown as AgentCallMessage;
    expect(callFrame.method).toBe("runtime.send");
    expect(callFrame.id).toBe(srvId);
    expect(callFrame.command).toBe("say hello");
    conn1.ws.send(JSON.stringify({ type: "reply", session: ready1.session, seq: callFrame.seq, result: null }));
    await expect(sendPromise).resolves.toBeUndefined();

    // Disconnect mid-command rejects immediately with 503 host_disconnected (never retried).
    const inflight = remote.runtime.send(srvId, "stop");
    await conn1.nextJson();
    await conn1.close();
    await expect(inflight).rejects.toMatchObject({ status: 503, code: "host_disconnected" });
    expect(ctx.hostHub.isConnected(host.id)).toBe(false);

    // Reconnect and verify replacing a live session doesn't knock the newer session offline.
    const conn2 = await openAgentWs(wsUrl);
    conn2.ws.send(JSON.stringify({ type: "hello", protocol: AGENT_PROTOCOL, hostId: host.id, signature: signAgentChallenge(kp.privateKeyPem, AGENT_PROTOCOL, host.id, conn2.challenge.nonce, conn2.challenge.panelEpoch) }));
    const ready2 = (await conn2.nextJson()) as unknown as AgentReadyMessage;
    expect(ready2.type).toBe("ready");

    const conn3 = await openAgentWs(wsUrl);
    conn3.ws.send(JSON.stringify({ type: "hello", protocol: AGENT_PROTOCOL, hostId: host.id, signature: signAgentChallenge(kp.privateKeyPem, AGENT_PROTOCOL, host.id, conn3.challenge.nonce, conn3.challenge.panelEpoch) }));
    await conn3.nextJson();
    expect((await waitClose(conn2.ws)).code).toBe(4009);
    expect(ctx.hostHub.isConnected(host.id)).toBe(true);

    // Revoking immediately closes the socket and prevents re-authenticating.
    const revokeRes = await app.inject({ method: "POST", url: `/api/hosts/${host.id}/revoke`, headers: authHeaders(owner) });
    expect(revokeRes.statusCode).toBe(200);
    expect((revokeRes.json() as HostSummary).status).toBe("revoked");
    expect((await waitClose(conn3.ws)).code).toBe(4003);
    expect(ctx.hostHub.isConnected(host.id)).toBe(false);

    const conn4 = await openAgentWs(wsUrl);
    conn4.ws.send(JSON.stringify({ type: "hello", protocol: AGENT_PROTOCOL, hostId: host.id, signature: signAgentChallenge(kp.privateKeyPem, AGENT_PROTOCOL, host.id, conn4.challenge.nonce, conn4.challenge.panelEpoch) }));
    expect((await waitClose(conn4.ws)).code).toBe(4001);

    // Deletion refused while a server references the host, allowed once removed.
    const sid = `srv-${crypto.randomUUID().slice(0, 8)}`;
    await ctx.database.db.insert(servers).values({
      id: sid, hostId: host.id, name: "Attached", software: "paper", mcVersion: "1.21.4", javaMajor: 21, memoryMb: 2048,
      directory: path.join(root, "servers", sid), port: 25588, createdAt: Date.now(), updatedAt: Date.now(),
    });
    expect((await app.inject({ method: "DELETE", url: `/api/hosts/${host.id}`, headers: authHeaders(owner) })).statusCode).toBe(409);
    await ctx.database.db.delete(servers).where(eq(servers.id, sid));
    expect((await app.inject({ method: "DELETE", url: `/api/hosts/${host.id}`, headers: authHeaders(owner) })).statusCode).toBe(204);
  });
});
