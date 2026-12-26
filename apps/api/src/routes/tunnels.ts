import type { FastifyInstance, FastifyRequest } from "fastify";
import { canAccess, publicAddressSchema, tunnelToggleSchema } from "@craftpanel/shared";
import { actorOf, requirePermission, type AppContext } from "../context";
import { parse } from "../validate";

type IdParams = { Params: { id: string } };

/** Reaching a server from the internet without port forwarding (Network tab). */
export async function tunnelRoutes(app: FastifyInstance, ctx: AppContext) {
  const { tunnels, servers } = ctx;
  const view = async (req: FastifyRequest<IdParams>) => tunnels.view(await servers.row(req.params.id), { mayLink: canAccess(req.user!, "app.configure") });
  // Opening a tunnel talks to somebody else's service.
  const limited = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

  app.get<IdParams>("/api/servers/:id/tunnels", async (req) => {
    requirePermission(req, "network.manage");
    return view(req);
  });
  app.put<IdParams>("/api/servers/:id/tunnels/playit", limited, async (req) => {
    requirePermission(req, "network.manage");
    await tunnels.setPlayit(await servers.row(req.params.id), parse(tunnelToggleSchema, req.body).enabled, actorOf(req));
    return view(req);
  });
  app.delete<IdParams>("/api/servers/:id/tunnels/playit", limited, async (req) => {
    requirePermission(req, "network.manage");
    await tunnels.removePlayit(await servers.row(req.params.id), actorOf(req));
    return view(req);
  });
  app.put<IdParams>("/api/servers/:id/tunnels/pinggy", limited, async (req) => {
    requirePermission(req, "network.manage");
    await tunnels.setQuick(await servers.row(req.params.id), parse(tunnelToggleSchema, req.body).enabled, actorOf(req));
    return view(req);
  });
  app.put<IdParams>("/api/servers/:id/tunnels/manual", async (req) => {
    requirePermission(req, "network.manage");
    await tunnels.setManual(await servers.row(req.params.id), parse(publicAddressSchema, req.body).address, actorOf(req));
    return view(req);
  });

  // The playit.gg account belongs to the whole panel, so only the owner links it.
  app.post("/api/tunnels/playit/link", limited, async (req, reply) => {
    requirePermission(req, "app.configure");
    await tunnels.linkPlayit(actorOf(req));
    return reply.code(204).send();
  });
  app.post("/api/tunnels/playit/link/cancel", async (req, reply) => {
    requirePermission(req, "app.configure");
    tunnels.cancelLink();
    return reply.code(204).send();
  });
  app.delete("/api/tunnels/playit/link", async (req, reply) => {
    requirePermission(req, "app.configure");
    await tunnels.unlinkPlayit(actorOf(req));
    return reply.code(204).send();
  });
}
