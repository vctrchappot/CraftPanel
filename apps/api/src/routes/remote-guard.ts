import type { FastifyRequest } from "fastify";
import { eq, servers } from "@craftpanel/database";
import { canSeeServer, LOCAL_HOST_ID } from "@craftpanel/shared";
import type { AppContext } from "../context";
import { remoteUnsupported } from "../services/file-store";

/**
 * Server routes that work for servers on a remote host. Everything else under `/api/servers/:id`
 * reads or writes the server directory on the dashboard's own disk, so for a remote server it
 * answers a clear 501 instead of touching (or failing on) a path that only exists on the other machine.
 */
const REMOTE_SUPPORTED = new Set(
  [
    "",
    "/install",
    "/eula",
    "/start",
    "/stop",
    "/restart",
    "/kill",
    "/command",
    "/console",
    "/logs/latest",
    "/overview",
    "/properties",
    "/properties/raw",
    "/properties/export",
    "/metrics",
    "/icon",
    "/rules",
    "/rules/:ruleId",
    "/files",
    "/files/content",
    "/files/download",
    "/files/upload",
    "/files/mkdir",
    "/files/rename",
    "/backups",
  ].map((p) => `/api/servers/:id${p}`),
);

export function remoteGuard(ctx: AppContext) {
  return async (req: FastifyRequest) => {
    const url = req.routeOptions.url ?? "";
    if (!url.startsWith("/api/servers/:id") || REMOTE_SUPPORTED.has(url)) return;
    const id = (req.params as { id?: string }).id;
    // Who may not see the server gets the handler's 404, not a hint that it lives elsewhere.
    if (!id || !req.user || !canSeeServer(req.user, id)) return;
    const [row] = await ctx.database.db.select({ hostId: servers.hostId }).from(servers).where(eq(servers.id, id));
    if (row && row.hostId !== LOCAL_HOST_ID) throw remoteUnsupported("This feature");
  };
}
