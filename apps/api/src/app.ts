import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isIP } from "node:net";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import multipart from "@fastify/multipart";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import { AppError } from "@craftpanel/shared";
import { PathError } from "@craftpanel/backup";
import { isClientAllowed, isLoopback, isPrivateAddress, normalizeIp } from "@craftpanel/network";
import { SESSION_COOKIE, provesSession, safeEqual } from "./auth/sessions";
import type { AppContext } from "./context";
import { authRoutes } from "./routes/auth";
import { serverRoutes } from "./routes/servers";
import { fileRoutes } from "./routes/files";
import { systemRoutes } from "./routes/system";
import { appBackupRoutes } from "./routes/app-backups";
import { wsRoutes } from "./routes/ws";
import { mapRoutes } from "./routes/maps";
import { assistantRoutes } from "./routes/assistant";
import { applicationRoutes } from "./routes/applications";
import { tunnelRoutes } from "./routes/tunnels";
import { playerActionRoutes } from "./routes/player-actions";
import { isHostPeer, isRequestOriginAllowed, isSecureRequest, isTrustedProxy } from "./deployment";

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** Signing in; the answer is what carries the token. */
const CSRF_EXEMPT = new Set(["/api/auth/login", "/api/auth/login/2fa", "/api/auth/setup"]);

/** The path the router decided on. The raw URL can spell the same route differently (`/%61pi/…`), so no rule may look at that. */
const routePath = (req: FastifyRequest) => req.routeOptions.url ?? req.url.split("?")[0]!;

/** One counter per client: a program on this computer has all of 127.0.0.0/8, an IPv6 device a whole /64. */
export function rateLimitKey(address: string): string {
  const ip = normalizeIp(address);
  if (isLoopback(ip)) return "loopback";
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.split("%")[0]!.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) while (groups.length < 8 - (tail ? tail.split(":").length : 0)) groups.push("0");
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":");
}

/**
 * The dashboard's Content-Security-Policy per page. Exported pages carry inline scripts (Next.js puts the page's data
 * there), so each page allows exactly its own by their hashes: whatever text ends up in a page can't run as a script.
 */
export function pagePolicies(webDir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of fs.readdirSync(webDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".html")) continue;
    const file = path.join(entry.parentPath, entry.name);
    const hashes = [...fs.readFileSync(file, "utf8").matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${crypto.createHash("sha256").update(m[1]!).digest("base64")}'`);
    out.set(file, `default-src 'none'; script-src 'self' ${[...new Set(hashes)].join(" ")}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; ` +
      "frame-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  }
  return out;
}

export interface BuildOptions {
  logger?: boolean | object;
  isReady?: () => boolean;
  /**
   * Local control channel for installers: a token stored in the data directory (readable only by
   * the account running CraftPanel) allows a graceful shutdown from this machine. Windows has no
   * SIGTERM for other processes, so this is how an update stops CraftPanel and its servers cleanly.
   */
  control?: { token: string; shutdown: () => void };
}

export async function buildApp(ctx: AppContext, opts: BuildOptions = {}): Promise<FastifyInstance> {
  const tls = ctx.config.tls;
  const app = Fastify({
    logger: opts.logger ?? { level: ctx.config.logLevel },
    trustProxy: (address) => isTrustedProxy(ctx.config, address),
    requestTimeout: 120_000,
    bodyLimit: 6 * 1024 * 1024,
    ...(tls ? { https: { cert: fs.readFileSync(tls.certFile), key: fs.readFileSync(tls.keyFile) } } : {}),
  }) as unknown as FastifyInstance;

  // Network access policy (Settings → Remote access). Runs before everything else, including
  // the dashboard files and WebSocket upgrades. The host itself is always allowed.
  const deniedLogged = new Map<string, number>();
  app.addHook("onRequest", async (req, reply) => {
    const route = routePath(req);
    if (ctx.setup.activating && !["/api/auth/restore/status", "/api/health", "/api/control/shutdown"].includes(route))
      throw new AppError(503, "restoring", "CraftPanel is activating a restored backup. Try again shortly.");
    // Installers must be able to check/stop the internal listener, including behind HTTPS.
    const maintenance = isHostPeer(req.socket.remoteAddress ?? "") &&
      ["/api/health", "/api/ready", "/api/control/shutdown"].includes(route);
    if (maintenance) return;
    if (isTrustedProxy(ctx.config, req.socket.remoteAddress ?? "")) {
      const forwarded = req.headers["x-forwarded-for"];
      if (typeof forwarded !== "string" || !forwarded.split(",").every((ip) => isIP(normalizeIp(ip))))
        throw new AppError(403, "bad_forwarding_headers", "The reverse proxy did not provide a valid client address", "Configure the proxy to overwrite X-Forwarded-For and X-Forwarded-Proto on every request.");
    }
    const publicClient = !isPrivateAddress(req.ip);
    if ((!isSecureRequest(req, ctx.config) && (ctx.config.secureCookies || publicClient)) || (publicClient && !ctx.config.secureCookies))
      throw new AppError(403, "https_required", "HTTPS and Secure cookies are required for this connection", "Use the HTTPS dashboard address, or configure a trusted HTTPS reverse proxy.");
    // Restore status has its own unguessable capability and must work while SQLite is closed.
    if (ctx.setup.activating && route === "/api/auth/restore/status") return;
    const { dashboardAccess, allowedNetworks } = await ctx.settings.get();
    if (isClientAllowed(req.ip, dashboardAccess, allowedNetworks)) return;
    const now = Date.now();
    if ((deniedLogged.get(req.ip) ?? 0) < now - 600_000) {
      deniedLogged.set(req.ip, now);
      if (deniedLogged.size > 1000) deniedLogged.clear();
      req.log.warn(`Blocked dashboard access from ${req.ip} (allowed: ${dashboardAccess === "local" ? "this computer only" : "private networks and VPNs"}). Change this in Settings → Remote access.`);
    }
    return reply.code(403).type("text/plain; charset=utf-8").send("CraftPanel: access from your network is not allowed. The owner can change this in Settings → Remote access.");
  });

  await app.register(cookie);
  // Development only (dashboard on another port). The plugin allows just GET/HEAD/POST unless told otherwise.
  if (ctx.config.corsOrigins.length) await app.register(cors, { origin: ctx.config.corsOrigins, credentials: true, methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] });
  await app.register(rateLimit, { max: 600, timeWindow: "1 minute", keyGenerator: (req) => rateLimitKey(req.ip) });
  await app.register(multipart);
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  app.decorateRequest("user", null);
  app.decorateRequest("cookieOnly", false);

  app.addHook("onRequest", async (req, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "same-origin");
    const route = routePath(req);
    if (!route.startsWith("/api/")) return;
    reply.header("Cache-Control", "no-store");
    // Defense in depth: reject cross-site requests by Origin, then require the session's token.
    if (route === "/api/ws" && !isRequestOriginAllowed(req, ctx.config)) throw new AppError(403, "bad_origin", "WebSocket origin rejected");
    if (UNSAFE.has(req.method) && !isRequestOriginAllowed(req, ctx.config)) throw new AppError(403, "bad_origin", "Cross-origin request rejected");

    if (ctx.setup.activating) return;
    const session = await ctx.sessions.resolve(req.cookies[SESSION_COOKIE], { ip: req.ip });
    if (!session) return;
    // Browsers send cookies to every port of a host, also to a web server that a Minecraft plugin runs there. The cookie
    // alone therefore never signs anyone in: requests also carry the session's token, which only this origin can read.
    if (provesSession(session, req) || (req.method === "GET" && req.routeOptions.config.cookieIsEnough)) req.user = session;
    else if (UNSAFE.has(req.method) && !CSRF_EXEMPT.has(route)) throw new AppError(403, "csrf", "Invalid or missing CSRF token. Reload the page.");
    else req.cookieOnly = true;
  });

  app.setErrorHandler((err: Error, req, reply) => {
    // A streamed response (a proxied map file, a download) can break after its head went out, or the client can leave:
    // there is nothing left to say, and it is not a server fault worth a log entry.
    if (reply.raw.destroyed) return;
    if (reply.raw.headersSent) {
      reply.raw.destroy();
      return;
    }
    // A proxied or streamed reply may have set another content type already; the error body is JSON.
    reply.type("application/json; charset=utf-8");
    if (err instanceof AppError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, hint: err.hint, details: (err as AppError & { details?: unknown }).details } });
    }
    if (err instanceof PathError) return reply.code(400).send({ error: { code: "invalid_path", message: err.message } });
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ECONNRESET") return reply.code(502).send({ error: { code: "connection_reset", message: "A connection broke off while answering", hint: "Try again." } });
    if (code === "ENOENT") return reply.code(404).send({ error: { code: "not_found", message: "File or directory not found" } });
    if (code === "EEXIST") return reply.code(409).send({ error: { code: "conflict", message: "Already exists" } });
    if (code === "ENOSPC") return reply.code(507).send({ error: { code: "disk_full", message: "The disk is full", hint: "Free up space or move backups to another drive." } });
    if (code === "EBUSY") return reply.code(409).send({ error: { code: "in_use", message: "The file is in use by another process", hint: "Stop the server that uses it, then try again." } });
    if (code === "EACCES" || code === "EPERM") return reply.code(500).send({ error: { code: "permission_denied", message: "CraftPanel lacks filesystem permission for this operation" } });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: { code: (err as { code?: string }).code ?? "bad_request", message: err.message } });
    req.log.error(err);
    return reply.code(500).send({ error: { code: "internal", message: (req.user && err.message) || "Internal error" } });
  });

  await app.register(async (api) => {
    await authRoutes(api, ctx);
    await serverRoutes(api, ctx);
    await fileRoutes(api, ctx);
    await systemRoutes(api, ctx);
    await appBackupRoutes(api, ctx);
    await wsRoutes(api, ctx);
    await mapRoutes(api, ctx);
    await assistantRoutes(api, ctx);
    await playerActionRoutes(api, ctx);
    await tunnelRoutes(api, ctx);
    await applicationRoutes(api, ctx);
    api.get("/api/health", async () => ({ ok: true }));
    api.get("/api/ready", async (_req, reply) => {
      let ready = opts.isReady?.() ?? true;
      try { ctx.database.raw.prepare("SELECT 1").get(); } catch { ready = false; }
      reply.header("Cache-Control", "no-store");
      return reply.code(ready ? 200 : 503).send({ ok: ready });
    });
    api.post("/api/control/shutdown", async (req, reply) => {
      // The socket address, not req.ip: a proxy header must never make a request look local.
      const token = req.headers["x-craftpanel-control"];
      const local = isHostPeer(req.socket.remoteAddress ?? "");
      if (!opts.control || !local || typeof token !== "string" || !safeEqual(token, opts.control.token)) throw new AppError(403, "forbidden", "Not allowed");
      req.log.info("Shutdown requested by a local installer or update");
      setImmediate(opts.control.shutdown);
      return reply.code(202).send({ ok: true });
    });
  });

  // Serve the exported dashboard (production). In development Next.js serves it.
  const webDir = ctx.config.webDir;
  if (webDir && fs.existsSync(path.join(webDir, "index.html"))) {
    const policies = pagePolicies(webDir);
    await app.register(fastifyStatic, {
      root: webDir,
      prefix: "/",
      wildcard: true,
      index: ["index.html"],
      redirect: true,
      // The build writes .br/.gz copies next to each file; served when the browser accepts them.
      preCompressed: true,
      cacheControl: false,
      setHeaders(reply, file) {
        // Next.js puts content hashes in these file names, so they never change.
        reply.header("Cache-Control", /[\\/]_next[\\/]static[\\/]/.test(file) ? "public, max-age=31536000, immutable" : "no-cache");
        const policy = policies.get(path.normalize(file).replace(/\.(br|gz)$/, ""));
        if (policy) reply.header("Content-Security-Policy", policy);
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.code(404).send({ error: { code: "not_found", message: "Not found" } });
      return reply.code(404).type("text/html").sendFile("404.html");
    });
  }

  return app;
}
