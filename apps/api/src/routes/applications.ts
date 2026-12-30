import fs from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { applicationCreateSchema, applicationTunnelSchema, applicationUpdateSchema, badRequest, composeImportSchema, imageLookupSchema, METRIC_RANGES, PORT_PROTOCOLS, registrySchema, type ApplicationDefinition, type MetricRange } from "@craftpanel/shared";
import { importCompose } from "@craftpanel/containers";
import { actorOf, noContent, requirePermission, type AppContext } from "../context";
import { parseDefinition } from "../services/applications/service";
import { parse } from "../validate";

type IdParams = { Params: { id: string } };

/** Hosted applications. Users limited to single servers get none of these permissions. */
export async function applicationRoutes(app: FastifyInstance, ctx: AppContext) {
  const { applications, applicationBackups: backups, applicationTunnels: tunnels } = ctx;
  /** Permission first, so the answer reveals nothing; then whether the section is on. */
  const allow = async (req: FastifyRequest, permission: Parameters<typeof requirePermission>[1]) => {
    requirePermission(req, permission);
    await applications.requireEnabled();
  };
  const limited = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

  app.get("/api/applications/state", async (req) => {
    requirePermission(req, "application.view");
    return applications.state();
  });
  app.put("/api/applications/state", async (req) => {
    requirePermission(req, "app.configure");
    const { enabled } = parse(z.strictObject({ enabled: z.boolean() }), req.body);
    if (!enabled) await tunnels.suspend();
    const state = await applications.setEnabled(enabled, actorOf(req));
    if (enabled) void tunnels.sync().catch(() => undefined);
    return state;
  });

  app.get("/api/applications", async (req) => {
    await allow(req, "application.view");
    return applications.list();
  });
  app.post("/api/applications", limited, async (req, reply) => {
    await allow(req, "application.create");
    const input = parse(applicationCreateSchema, req.body);
    requireExposure(req, input.definition, null);
    return reply.code(202).send(await applications.create(input, actorOf(req)));
  });
  app.post("/api/applications/import", limited, async (req) => {
    await allow(req, "application.create");
    return importCompose(parse(composeImportSchema, req.body).text);
  });
  app.post("/api/applications/image", limited, async (req) => {
    await allow(req, "application.create");
    return applications.inspectImage(parse(imageLookupSchema, req.body).image);
  });
  app.get<{ Querystring: { port?: string; protocol?: string; application?: string } }>("/api/applications/port", async (req) => {
    await allow(req, "application.create");
    const q = parse(z.object({ port: z.coerce.number().int().min(1).max(65535), protocol: z.enum(PORT_PROTOCOLS).default("tcp"), application: z.string().max(20).optional() }), req.query);
    return { port: await applications.ports.suggest(q, q.application) };
  });

  // Sign-ins for private registries hold somebody's credentials: owners only.
  app.get("/api/applications/registries", async (req) => {
    await allow(req, "registry.manage");
    return applications.registries();
  });
  app.post("/api/applications/registries", limited, async (req) => {
    await allow(req, "registry.manage");
    await applications.addRegistry(parse(registrySchema, req.body), actorOf(req));
    return applications.registries();
  });
  app.delete<IdParams>("/api/applications/registries/:id", async (req, reply) => {
    await allow(req, "registry.manage");
    await applications.removeRegistry(req.params.id, actorOf(req));
    return noContent(reply);
  });

  app.get<IdParams>("/api/applications/:id", async (req) => {
    await allow(req, "application.view");
    const detail = await applications.detail(req.params.id);
    // Settings may hold more than their authors think about; only people who can change them see them.
    return canConfigure(req) ? detail : { ...detail, definition: { services: detail.definition.services.map((s) => ({ ...s, env: {}, command: null, entrypoint: null, healthcheck: null })) } };
  });
  app.put<IdParams>("/api/applications/:id", async (req) => {
    await allow(req, "application.configure");
    const input = parse(applicationUpdateSchema, req.body);
    if (input.definition) requireExposure(req, input.definition, parseDefinition(await applications.row(req.params.id)));
    return applications.update(req.params.id, input, actorOf(req));
  });
  app.delete<IdParams & { Querystring: { backup?: string } }>("/api/applications/:id", async (req, reply) => {
    await allow(req, "application.delete");
    const row = await applications.row(req.params.id);
    // Only a backup that worked allows the data to go.
    if (req.query.backup !== "0" && row.revisionId) await backups.create(row.id, "pre-delete", actorOf(req));
    await applications.remove(row.id, actorOf(req));
    return noContent(reply);
  });
  for (const [action, run] of [["start", "startApplication"], ["stop", "stopApplication"], ["restart", "restartApplication"]] as const)
    app.post<IdParams>(`/api/applications/:id/${action}`, limited, async (req) => {
      await allow(req, "application.control");
      await applications[run](req.params.id, actorOf(req));
      return applications.summary(await applications.row(req.params.id));
    });
  app.post<IdParams>("/api/applications/:id/secrets/reveal", limited, async (req) => {
    await allow(req, "application.configure");
    return { value: await applications.reveal(req.params.id, parse(z.strictObject({ name: z.string().max(64) }), req.body).name, actorOf(req)) };
  });
  app.get<IdParams & { Querystring: { range?: string } }>("/api/applications/:id/metrics", async (req) => {
    await allow(req, "application.view");
    const range = req.query.range ?? "1h";
    if (!(METRIC_RANGES as readonly string[]).includes(range)) throw badRequest(`Unknown range: ${range}`);
    return ctx.applicationMonitor.history((await applications.row(req.params.id)).id, range as MetricRange);
  });

  app.get<IdParams>("/api/applications/:id/revisions", async (req) => {
    await allow(req, "application.view");
    return applications.revisions(req.params.id);
  });
  app.post<IdParams>("/api/applications/:id/updates/check", limited, async (req) => {
    await allow(req, "application.configure");
    await applications.row(req.params.id);
    await applications.checkUpdates(req.params.id);
    return applications.detail(req.params.id);
  });
  app.post<IdParams>("/api/applications/:id/update", limited, async (req, reply) => {
    await allow(req, "application.configure");
    const row = await applications.row(req.params.id);
    if (!row.revisionId || !applications.running(row.id)) throw badRequest("Start the application before you update it", "Then CraftPanel can tell whether the new version works.");
    void applications.deploy(row.id, "update", actorOf(req)).catch(() => undefined);
    return reply.code(202).send({ ok: true });
  });

  // ---- backups ----------------------------------------------------------------------------

  app.get<IdParams>("/api/applications/:id/backups", async (req) => {
    await allow(req, "application.view");
    return backups.list((await applications.row(req.params.id)).id);
  });
  app.post<IdParams>("/api/applications/:id/backups", limited, async (req, reply) => {
    await allow(req, "application.backup");
    await applications.row(req.params.id);
    void backups.create(req.params.id, "manual", actorOf(req)).catch(() => undefined);
    return reply.code(202).send({ ok: true });
  });
  app.get("/api/application-backups", async (req) => {
    await allow(req, "application.restore");
    return backups.list(null);
  });
  app.post<IdParams>("/api/application-backups/:id/restore", limited, async (req, reply) => {
    await allow(req, "application.restore");
    const backup = await backups.get(req.params.id);
    // Problems found before anything changes are the answer; later ones are the job's.
    await Promise.race([backups.restore(backup.id, actorOf(req)), new Promise((r) => setTimeout(r, 1500))]);
    return reply.code(202).send({ applicationId: backup.applicationId });
  });
  app.get<IdParams>("/api/application-backups/:id/download", async (req, reply) => {
    await allow(req, "application.restore");
    const row = await backups.get(req.params.id);
    if (row.status !== "completed") throw badRequest("Backup is not complete");
    const file = await backups.file(row);
    const { size } = await fs.promises.stat(file);
    await ctx.activity.audit(actorOf(req), "application.backup_download", row.applicationId, { filename: row.filename });
    return reply.header("Content-Type", "application/zip").header("Content-Length", size).header("Content-Disposition", `attachment; filename="${row.filename}"`).send(fs.createReadStream(file));
  });
  app.delete<IdParams>("/api/application-backups/:id", async (req, reply) => {
    await allow(req, "application.delete");
    await backups.remove(req.params.id, actorOf(req));
    return noContent(reply);
  });

  // ---- internet access -------------------------------------------------------------------------

  const network = async (id: string) => ({ tunnels: await tunnels.list(id), relay: (await ctx.settings.get()).tunnelVps !== null });
  app.get<IdParams>("/api/applications/:id/tunnels", async (req) => {
    await allow(req, "application.expose");
    return network((await applications.row(req.params.id)).id);
  });
  app.put<IdParams>("/api/applications/:id/tunnels", limited, async (req) => {
    await allow(req, "application.expose");
    await tunnels.set(req.params.id, parse(applicationTunnelSchema, req.body), actorOf(req));
    return network(req.params.id);
  });
}

function canConfigure(req: FastifyRequest): boolean {
  try { requirePermission(req, "application.configure"); return true; } catch { return false; }
}

/** Opening another port to the network needs the permission for that. */
function requireExposure(req: FastifyRequest, next: ApplicationDefinition, now: ApplicationDefinition | null) {
  const open = (d: ApplicationDefinition | null) => (d?.services ?? []).flatMap((s) => s.ports.filter((p) => p.exposure === "network").map((p) => `${p.protocol}:${p.host}`));
  if (open(next).some((p) => !open(now).includes(p))) requirePermission(req, "application.expose");
}
