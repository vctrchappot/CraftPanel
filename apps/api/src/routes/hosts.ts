import type { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { HostChoice } from "@craftpanel/shared";
import { actorOf, noContent, requirePermission, type AppContext } from "../context";
import { TRANSFER_HEADER } from "../services/agent-transfers";
import { parse } from "../validate";

const createHostSchema = z.object({
  name: z.string().trim().min(1).max(80),
});

const patchHostSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
});

const hostInfoSchema = z.object({
  arch: z.string().min(1).max(32),
  cpus: z.number().int().min(1).max(4096),
  cpuModel: z.string().max(200).nullable(),
  memoryBytes: z.number().finite().positive(),
  physicalMemoryBytes: z.number().finite().positive(),
  memoryLimited: z.boolean(),
  board: z.string().max(120).nullable(),
});

const pairAgentSchema = z.object({
  token: z.string().min(16).max(256),
  publicKey: z.string().min(64).max(2048),
  agentVersion: z.string().max(64).optional(),
  runtimeProtocol: z.number().int().min(0).max(1000).optional(),
  runtimeBuild: z.string().max(128).optional(),
  hostInfo: hostInfoSchema.optional(),
});

export async function hostRoutes(app: FastifyInstance, ctx: AppContext) {
  // ---- owner-only host management -----------------------------------------------

  app.get("/api/hosts", async (req) => {
    requirePermission(req, "app.configure");
    return ctx.hosts.list();
  });

  /** Hosts a new server can be placed on (for the "Create a server" wizard). */
  app.get("/api/hosts/available", async (req): Promise<HostChoice[]> => {
    requirePermission(req, "server.create");
    return (await ctx.hosts.list())
      .filter((h) => h.enabled && h.status === "online")
      .map((h) => ({ id: h.id, name: h.name, kind: h.kind, hostInfo: h.hostInfo }));
  });

  app.post("/api/hosts", async (req, reply) => {
    requirePermission(req, "app.configure");
    const body = parse(createHostSchema, req.body);
    const created = await ctx.hostHub.createHost(body.name);
    await ctx.activity.audit(actorOf(req), "host.create", created.host.id, { name: created.host.name });
    return reply.code(201).send(created);
  });

  app.post<{ Params: { id: string } }>("/api/hosts/:id/pairing-token", async (req) => {
    requirePermission(req, "app.configure");
    const result = await ctx.hostHub.regeneratePairingToken(req.params.id);
    await ctx.activity.audit(actorOf(req), "host.repair_token", req.params.id);
    return result;
  });

  app.patch<{ Params: { id: string } }>("/api/hosts/:id", async (req) => {
    requirePermission(req, "app.configure");
    const body = parse(patchHostSchema, req.body);
    const updated = await ctx.hostHub.rename(req.params.id, body);
    await ctx.activity.audit(actorOf(req), "host.update", req.params.id, body);
    return updated;
  });

  app.post<{ Params: { id: string } }>("/api/hosts/:id/revoke", async (req) => {
    requirePermission(req, "app.configure");
    const revoked = await ctx.hostHub.revoke(req.params.id);
    await ctx.activity.audit(actorOf(req), "host.revoke", req.params.id);
    return revoked;
  });

  app.delete<{ Params: { id: string } }>("/api/hosts/:id", async (req, reply) => {
    requirePermission(req, "app.configure");
    await ctx.hostHub.remove(req.params.id);
    await ctx.activity.audit(actorOf(req), "host.delete", req.params.id);
    return noContent(reply);
  });

  // ---- remote agent pairing & WebSocket -----------------------------------------

  app.post("/api/agent/pair", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const body = parse(pairAgentSchema, req.body);
    const paired = await ctx.hostHub.pair(body);
    await ctx.activity.audit({ id: null, username: `agent:${paired.hostId}`, ip: req.ip }, "host.paired", paired.hostId, {
      name: paired.name,
      keyFingerprint: paired.keyFingerprint,
    });
    return paired;
  });

  app.get("/api/agent/ws", { websocket: true }, (socket) => {
    ctx.hostHub.handleSocket(socket);
  });

  // Single-use signed HTTP streaming transfers (keep multi-GB payloads off JSON WS frames).
  await app.register(async (transferScope) => {
    transferScope.addContentTypeParser("application/octet-stream", (_req, payload, done) => {
      done(null, payload);
    });

    transferScope.post<{ Params: { id: string } }>("/api/agent/transfers/:id", async (req) => {
      const record = ctx.transfers.consume(req.params.id, req.headers[TRANSFER_HEADER], "upload");
      return ctx.transfers.receiveUpload(record, req.body as Readable);
    });

    transferScope.get<{ Params: { id: string } }>("/api/agent/transfers/:id", async (req, reply) => {
      const record = ctx.transfers.consume(req.params.id, req.headers[TRANSFER_HEADER], "download");
      const { stream, size, sha256 } = await ctx.transfers.openDownload(record);
      reply.header("Content-Type", "application/octet-stream");
      reply.header("Content-Length", size);
      if (sha256) reply.header("X-Content-Sha256", sha256);
      return reply.send(stream);
    });
  });
}
