import type { FastifyInstance } from "fastify";
import { canAccess, commandSchema, type WsClientMessage } from "@craftpanel/shared";
import type { AppContext } from "../context";
import type { ApplicationLogLine } from "@craftpanel/shared";
import { consoleFor, type HubClient } from "../hub";
import { isRequestOriginAllowed } from "../deployment";

/** Sends an application's log to one client, in bundles, for as long as it is subscribed. */
function followApplication(ctx: AppContext, client: HubClient, id: string): () => void {
  const abort = new AbortController();
  let lines: ApplicationLogLine[] = [];
  let seq = 0;
  let replay = true;
  const flush = setInterval(() => {
    if (!lines.length) return;
    ctx.hub.send(client, { type: "application-logs", applicationId: id, lines, ...(replay ? { replay } : {}) });
    replay = false;
    lines = [];
  }, 150);
  void (async () => {
    let tail = 500;
    // Docker or its service may restart while the page is open.
    while (!abort.signal.aborted) {
      await (await ctx.applications.of(id)).followLogs(id, tail, (line) => {
        // A program that floods its log loses the oldest of it, not the dashboard.
        if (lines.length >= 2000) lines.splice(0, 1000);
        lines.push({ ...line, seq: ++seq });
      }, abort.signal).catch(() => undefined);
      // Docker is asked for what is new only; a platform decides itself where it begins.
      tail = 0;
      await new Promise((r) => setTimeout(r, 3000));
    }
  })();
  return () => { clearInterval(flush); abort.abort(); };
}

/**
 * Real-time channel. Authenticated by the session cookie during the upgrade;
 * the Origin header is checked to prevent cross-site WebSocket hijacking.
 */
export async function wsRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get("/api/ws", { websocket: true }, (socket, req) => {
    const user = req.user;
    if (!user) {
      socket.close(4001, "Unauthenticated");
      return;
    }
    if (!isRequestOriginAllowed(req, ctx.config)) {
      socket.close(4003, "Origin not allowed");
      return;
    }
    if (user.twoFactorSetupRequired) {
      socket.close(4001, "Two-factor setup required");
      return;
    }
    const client: HubClient = { socket, userId: user.id, username: user.username, access: user, sessionId: user.sessionId, subscriptions: new Map() };
    ctx.hub.add(client);
    ctx.hub.send(client, { type: "hello", user: { id: user.id, username: user.username, role: user.role } });

    let alive = true;
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, 30000);
    socket.on("pong", () => (alive = true));

    socket.on("message", async (raw: Buffer) => {
      if (raw.length > 8192) return;
      let msg: WsClientMessage;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      try {
        switch (msg.type) {
          case "ping":
            return;
          case "subscribe": {
            if (typeof msg.serverId !== "string" || client.subscriptions.has(msg.serverId)) return;
            if (!canAccess(client.access, "console.read", msg.serverId)) return;
            await ctx.servers.row(msg.serverId);
            client.subscriptions.set(msg.serverId, ctx.agent.watch(msg.serverId));
            ctx.hub.send(client, { type: "status", serverId: msg.serverId, status: ctx.agent.status(msg.serverId) });
            ctx.hub.send(client, { type: "players", serverId: msg.serverId, players: ctx.agent.info(msg.serverId).players });
            ctx.hub.send(client, { type: "console", serverId: msg.serverId, lines: consoleFor(client.access, msg.serverId, ctx.agent.history(msg.serverId, 1000)), replay: true });
            const metrics = ctx.agent.latestMetrics(msg.serverId);
            if (metrics) ctx.hub.send(client, { type: "metrics", serverId: msg.serverId, metrics });
            return;
          }
          case "unsubscribe": {
            client.subscriptions.get(msg.serverId)?.();
            client.subscriptions.delete(msg.serverId);
            return;
          }
          case "application-subscribe": {
            const id = msg.applicationId;
            const key = `application:${id}`;
            if (typeof id !== "string" || client.subscriptions.has(key) || client.subscriptions.size >= 20 || !canAccess(client.access, "application.view")) return;
            await ctx.applications.requireEnabled();
            const backend = await ctx.applications.of(id);
            if (client.subscriptions.has(key) || !ctx.hub.clients.has(client)) return;
            client.subscriptions.set(key, canAccess(client.access, "application.logs") ? followApplication(ctx, client, id) : () => undefined);
            const metrics = await backend.latest(id);
            if (metrics) ctx.hub.send(client, { type: "application-metrics", applicationId: id, metrics });
            return;
          }
          case "application-unsubscribe": {
            const key = `application:${String(msg.applicationId)}`;
            client.subscriptions.get(key)?.();
            client.subscriptions.delete(key);
            return;
          }
          case "command": {
            if (!canAccess(client.access, "console.command", msg.serverId)) return ctx.hub.send(client, { type: "error", message: "You do not have permission to run commands" });
            const parsed = commandSchema.safeParse({ command: msg.command });
            if (!parsed.success) return ctx.hub.send(client, { type: "error", message: parsed.error.issues[0].message });
            await ctx.servers.sendCommand(msg.serverId, parsed.data.command);
            await ctx.activity.audit({ id: client.userId, username: client.username, ip: req.ip }, "console.command", msg.serverId, { command: parsed.data.command });
            return;
          }
        }
      } catch (err) {
        ctx.hub.send(client, { type: "error", message: (err as Error).message });
      }
    });

    socket.on("close", () => {
      clearInterval(heartbeat);
      ctx.hub.remove(client);
    });
  });
}
