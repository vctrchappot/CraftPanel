import fs from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { applicationCreateSchema, applicationHostSchema, applicationHostUpdateSchema, applicationTunnelSchema, applicationUpdateSchema, badRequest, composeImportSchema, hostCheckSchema, imageLookupSchema, METRIC_RANGES, PORT_PROTOCOLS, registrySchema, type ApplicationDefinition, type MetricRange } from "@craftpanel/shared";
import { importCompose } from "@craftpanel/containers";
import { actorOf, noContent, requirePermission, type AppContext } from "../context";
import { parse } from "../validate";

type IdParams = { Params: { id: string } };

/** Hosted applications. Users limited to single servers get none of these permissions. */
export async function applicationRoutes(app: FastifyInstance, ctx: AppContext) {
  const { applications: directory, applicationBackups: backups, applicationTunnels: tunnels } = ctx;
  // What only this computer has: ports, sign-ins for registries, tunnels.
  const docker = directory.docker;
  /** Permission first, so the answer reveals nothing; then whether the section is on. */
  const allow = async (req: FastifyRequest, permission: Parameters<typeof requirePermission>[1]) => {
    requirePermission(req, permission);
    await directory.requireEnabled();
  };
  const limited = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

  app.get("/api/applications/state", async (req) => {
    requirePermission(req, "application.view");
    return directory.state();
  });
  app.put("/api/applications/state", async (req) => {
    requirePermission(req, "app.configure");
    const { enabled } = parse(z.strictObject({ enabled: z.boolean() }), req.body);
    if (!enabled) await tunnels.suspend();
    const state = await directory.setEnabled(enabled, actorOf(req));
    if (enabled) void tunnels.sync().catch(() => undefined);
    return state;
  });

  app.get("/api/applications", async (req) => {
    await allow(req, "application.view");
    return directory.list();
  });
  app.post("/api/applications", limited, async (req, reply) => {
    await allow(req, "application.create");
    const input = parse(applicationCreateSchema, req.body);
    requireExposure(req, input.definition, null);
    return reply.code(202).send(await directory.on(input.host).create(input, actorOf(req)));
  });
  app.post("/api/applications/import", limited, async (req) => {
    await allow(req, "application.create");
    return importCompose(parse(composeImportSchema, req.body).text);
  });
  app.post("/api/applications/image", limited, async (req) => {
    await allow(req, "application.create");
    const { image, host } = parse(imageLookupSchema, req.body);
    return directory.on(host).inspectImage(image);
  });
  app.get<{ Querystring: { port?: string; protocol?: string; application?: string } }>("/api/applications/port", async (req) => {
    await allow(req, "application.create");
    const q = parse(z.object({ port: z.coerce.number().int().min(1).max(65535), protocol: z.enum(PORT_PROTOCOLS).default("tcp"), application: z.string().max(20).optional() }), req.query);
    return { port: await docker.ports.suggest(q, q.application) };
  });

  // Sign-ins for private registries hold somebody's credentials: owners only.
  app.get("/api/applications/registries", async (req) => {
    await allow(req, "registry.manage");
    return docker.registries();
  });
  app.post("/api/applications/registries", limited, async (req) => {
    await allow(req, "registry.manage");
    await docker.addRegistry(parse(registrySchema, req.body), actorOf(req));
    return docker.registries();
  });
  app.delete<IdParams>("/api/applications/registries/:id", async (req, reply) => {
    await allow(req, "registry.manage");
    await docker.removeRegistry(req.params.id, actorOf(req));
    return noContent(reply);
  });

  app.get<IdParams>("/api/applications/:id", async (req) => {
    await allow(req, "application.view");
    const detail = await (await directory.of(req.params.id)).detail(req.params.id);
    // Settings may hold more than their authors think about; only people who can change them see them.
    return canConfigure(req) ? detail : { ...detail, definition: { services: detail.definition.services.map((s) => ({ ...s, env: {}, command: null, entrypoint: null, healthcheck: null })) } };
  });
  app.put<IdParams>("/api/applications/:id", async (req) => {
    await allow(req, "application.configure");
    const input = parse(applicationUpdateSchema, req.body);
    const backend = await directory.of(req.params.id);
    if (input.definition) requireExposure(req, input.definition, (await backend.detail(req.params.id)).definition);
    return backend.update(req.params.id, input, actorOf(req));
  });
  app.delete<IdParams & { Querystring: { backup?: string; forget?: string } }>("/api/applications/:id", async (req, reply) => {
    await allow(req, "application.delete");
    await (await directory.of(req.params.id)).remove(req.params.id, { backup: req.query.backup !== "0", forget: req.query.forget === "1" }, actorOf(req));
    return noContent(reply);
  });
  for (const action of ["start", "stop", "restart"] as const)
    app.post<IdParams>(`/api/applications/:id/${action}`, limited, async (req) => {
      await allow(req, "application.control");
      const backend = await directory.of(req.params.id);
      await backend.control(req.params.id, action, actorOf(req));
      return backend.summary(req.params.id);
    });
  app.post<IdParams>("/api/applications/:id/secrets/reveal", limited, async (req) => {
    await allow(req, "application.configure");
    return { value: await docker.reveal(req.params.id, parse(z.strictObject({ name: z.string().max(64) }), req.body).name, actorOf(req)) };
  });
  app.get<IdParams & { Querystring: { range?: string } }>("/api/applications/:id/metrics", async (req) => {
    await allow(req, "application.view");
    const range = req.query.range ?? "1h";
    if (!(METRIC_RANGES as readonly string[]).includes(range)) throw badRequest(`Unknown range: ${range}`);
    return (await directory.of(req.params.id)).history(req.params.id, range as MetricRange);
  });

  app.get<IdParams>("/api/applications/:id/revisions", async (req) => {
    await allow(req, "application.view");
    return (await directory.of(req.params.id)).revisions(req.params.id);
  });
  app.post<IdParams>("/api/applications/:id/updates/check", limited, async (req) => {
    await allow(req, "application.configure");
    const backend = await directory.of(req.params.id);
    await backend.checkUpdates(req.params.id);
    return backend.detail(req.params.id);
  });
  app.post<IdParams>("/api/applications/:id/update", limited, async (req, reply) => {
    await allow(req, "application.configure");
    await (await directory.of(req.params.id)).startUpdate(req.params.id, actorOf(req));
    return reply.code(202).send({ ok: true });
  });
  /** What the platform may still refuse is found out before the answer; the rest is the job's. */
  const under = (work: Promise<unknown>) => { work.catch(() => undefined); return Promise.race([work, new Promise((r) => setTimeout(r, 1500))]); };
  app.get<IdParams>("/api/applications/:id/versions", async (req) => {
    await allow(req, "application.view");
    return (await directory.of(req.params.id)).versions(req.params.id);
  });
  app.post<IdParams>("/api/applications/:id/rollback", limited, async (req, reply) => {
    await allow(req, "application.configure");
    const { version } = parse(z.strictObject({ version: z.string().min(1).max(64) }), req.body);
    await under((await directory.of(req.params.id)).rollback(req.params.id, version, actorOf(req)));
    return reply.code(202).send({ ok: true });
  });
  app.delete<IdParams>("/api/applications/:id/pending", limited, async (req, reply) => {
    await allow(req, "application.configure");
    await (await directory.of(req.params.id)).cancel(req.params.id, actorOf(req));
    return noContent(reply);
  });

  // ---- platforms: connected by owners, because each holds a credential --------------------------------

  app.get("/api/application-hosts", async (req) => {
    await allow(req, "application.hosts");
    return { hosts: await directory.hosts.list(), kinds: directory.hosts.types.map(({ kind, name }) => ({ kind, name })) };
  });
  app.post("/api/application-hosts", limited, async (req, reply) => {
    await allow(req, "application.hosts");
    await directory.hosts.add(parse(applicationHostSchema, req.body), actorOf(req));
    return reply.code(201).send({ ok: true });
  });
  app.put<IdParams>("/api/application-hosts/:id", limited, async (req) => {
    await allow(req, "application.hosts");
    await directory.hosts.update(req.params.id, parse(applicationHostUpdateSchema, req.body), actorOf(req));
    return { ok: true };
  });
  app.delete<IdParams & { Querystring: { forget?: string } }>("/api/application-hosts/:id", async (req, reply) => {
    await allow(req, "application.hosts");
    await directory.removeHost(req.params.id, req.query.forget === "1", actorOf(req));
    return noContent(reply);
  });
  app.get<IdParams>("/api/application-hosts/:id/nodes", async (req) => {
    await allow(req, "application.create");
    return directory.remote.nodes(req.params.id);
  });
  app.post<IdParams>("/api/application-hosts/:id/check", async (req) => {
    await allow(req, "application.create");
    return { issues: await directory.remote.check(req.params.id, parse(hostCheckSchema, req.body).definition) };
  });

  // ---- backups ----------------------------------------------------------------------------

  app.get<IdParams>("/api/applications/:id/backups", async (req) => {
    await allow(req, "application.view");
    return (await directory.of(req.params.id)).backups(req.params.id);
  });
  app.post<IdParams>("/api/applications/:id/backups", limited, async (req, reply) => {
    await allow(req, "application.backup");
    void (await directory.of(req.params.id)).createBackup(req.params.id, "manual", actorOf(req)).catch(() => undefined);
    return reply.code(202).send({ ok: true });
  });
  type BackupParams = { Params: { id: string; backup: string } };
  app.post<BackupParams>("/api/applications/:id/backups/:backup/restore", limited, async (req, reply) => {
    await allow(req, "application.restore");
    await under((await directory.of(req.params.id)).restoreBackup(req.params.id, req.params.backup, actorOf(req)));
    return reply.code(202).send({ applicationId: req.params.id });
  });
  app.delete<BackupParams>("/api/applications/:id/backups/:backup", async (req, reply) => {
    await allow(req, "application.delete");
    await (await directory.of(req.params.id)).deleteBackup(req.params.id, req.params.backup, actorOf(req));
    return noContent(reply);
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
    return network((await docker.row(req.params.id)).id);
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
