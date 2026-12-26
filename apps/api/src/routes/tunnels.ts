import type { FastifyInstance, FastifyRequest } from "fastify";
import { canAccess, externalCheckSchema, ngrokToggleSchema, publicAddressSchema, tunnelTestSchema, tunnelToggleSchema, vpsSettingsSchema, vpsToggleSchema } from "@craftpanel/shared";
import { actorOf, requirePermission, type AppContext } from "../context";
import { parse } from "../validate";

type IdParams = { Params: { id: string } };

/** Reaching a server from the internet (Network tab). */
export async function tunnelRoutes(app: FastifyInstance, ctx: AppContext) {
  const { tunnels, servers } = ctx;
  const view = async (req: FastifyRequest<IdParams>) => tunnels.view(await servers.row(req.params.id), { mayLink: canAccess(req.user!, "app.configure") });
  // Opening a tunnel talks to somebody else's service.
  const limited = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

  app.get<IdParams>("/api/servers/:id/tunnels", async (req) => {
    requirePermission(req, "network.manage");
    return view(req);
  });
  type Toggle = { enabled: boolean; port?: number; address?: string };
  const toggle = (name: string, set: (row: Awaited<ReturnType<typeof servers.row>>, body: Toggle, actor: ReturnType<typeof actorOf>) => Promise<void>, permission: "network.manage" | "plugins.manage" = "network.manage") =>
    app.put<IdParams>(`/api/servers/:id/tunnels/${name}`, limited, async (req) => {
      requirePermission(req, "network.manage");
      // These install or switch plugins and mods.
      if (permission !== "network.manage") requirePermission(req, permission);
      await set(await servers.row(req.params.id), parse(name === "vps" ? vpsToggleSchema : name === "ngrok" ? ngrokToggleSchema : tunnelToggleSchema, req.body) as Toggle, actorOf(req));
      return view(req);
    });
  toggle("playit", (row, b, actor) => tunnels.playit.set("java", row, b.enabled, actor));
  toggle("playit-bedrock", (row, b, actor) => tunnels.playit.set("bedrock", row, b.enabled, actor));
  toggle("pinggy", (row, b, actor) => tunnels.setSsh("pinggy", row, b.enabled, actor));
  toggle("ngrok", (row, b, actor) => tunnels.setSsh("ngrok", row, b.enabled, actor, { ngrokAddress: b.address }));
  toggle("vps", (row, b, actor) => tunnels.setSsh("vps", row, b.enabled, actor, { vpsPort: b.port }));
  toggle("upnp", (row, b, actor) => tunnels.setUpnp(row, b.enabled, actor));
  toggle("real-ips", (row, b, actor) => tunnels.setRealIps(row, b.enabled, actor));
  toggle("e4mc", (row, b, actor) => tunnels.setAddon("e4mc", row, b.enabled, actor), "plugins.manage");
  toggle("minekube", (row, b, actor) => tunnels.setAddon("minekube", row, b.enabled, actor), "plugins.manage");
  toggle("bedrock", (row, b, actor) => tunnels.setBedrock(row, b.enabled, actor), "plugins.manage");
  for (const [name, kind] of [["playit", "java"], ["playit-bedrock", "bedrock"]] as const)
    app.delete<IdParams>(`/api/servers/:id/tunnels/${name}`, limited, async (req) => {
      requirePermission(req, "network.manage");
      await tunnels.playit.remove(kind, await servers.row(req.params.id), actorOf(req));
      return view(req);
    });
  app.post<IdParams>("/api/servers/:id/tunnels/test", limited, async (req) => {
    requirePermission(req, "network.manage");
    return tunnels.test(await servers.row(req.params.id), parse(tunnelTestSchema, req.body).provider);
  });
  app.post<IdParams>("/api/servers/:id/network/check-from-outside", limited, async (req) => {
    requirePermission(req, "network.manage");
    return tunnels.checkFromOutside(await servers.row(req.params.id), parse(externalCheckSchema, req.body).target);
  });
  app.put<IdParams>("/api/servers/:id/tunnels/manual", async (req) => {
    requirePermission(req, "network.manage");
    await tunnels.setManual(await servers.row(req.params.id), parse(publicAddressSchema, req.body).address, actorOf(req));
    return view(req);
  });

  // The playit.gg account belongs to the whole panel, so only the owner links it.
  app.post("/api/tunnels/playit/link", limited, async (req, reply) => {
    requirePermission(req, "app.configure");
    await tunnels.playit.link(actorOf(req));
    return reply.code(204).send();
  });
  app.post("/api/tunnels/playit/link/cancel", async (req, reply) => {
    requirePermission(req, "app.configure");
    tunnels.playit.cancelLink();
    return reply.code(204).send();
  });
  app.delete("/api/tunnels/playit/link", async (req, reply) => {
    requirePermission(req, "app.configure");
    await tunnels.playit.unlink(actorOf(req));
    return reply.code(204).send();
  });

  // The relay server gets the panel's key, so it is a panel-wide choice too.
  app.put("/api/tunnels/vps", limited, async (req, reply) => {
    requirePermission(req, "app.configure");
    await tunnels.setVps(parse(vpsSettingsSchema, req.body), actorOf(req));
    return reply.code(204).send();
  });
  app.delete("/api/tunnels/vps", async (req, reply) => {
    requirePermission(req, "app.configure");
    await tunnels.setVps(null, actorOf(req));
    return reply.code(204).send();
  });
}
