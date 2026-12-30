import fsp from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import { pipeline } from "node:stream/promises";
import { EngineError, type ContainerEngine } from "./engine";

export const CONTAINER_PROTOCOL = 1;
/** Large enough for a definition with its secrets. */
const MAX_BODY = 4 * 1024 * 1024;

/** One line of an answer: something along the way, then exactly one result or error. */
export type ServiceMessage = { event: unknown[] } | { result: unknown } | { error: { code: string; message: string; hint?: string } };

type Send = (...event: unknown[]) => void;
/** Every call the dashboard can make. There is no way to hand Docker anything else. */
const CALLS: Record<string, (engine: ContainerEngine, a: any[], send: Send, signal: AbortSignal) => Promise<unknown>> = {
  info: (e) => e.info(),
  list: (e) => e.list(),
  watch: (e, _a, send, signal) => e.watch((id) => send(id), signal),
  resolve: (e, [image, auth]) => e.resolve(String(image), auth ?? null),
  pull: (e, [image, auth], send) => e.pull(String(image), auth ?? null, send),
  removeImage: (e, [image]) => e.removeImage(String(image)),
  deploy: (e, [id, request], send) => e.deploy(String(id), request, send),
  start: (e, [id]) => e.start(String(id)),
  stop: (e, [id]) => e.stop(String(id)),
  restart: (e, [id]) => e.restart(String(id)),
  remove: (e, [id]) => e.remove(String(id)),
  removeVolumes: (e, [id, keep]) => e.removeVolumes(String(id), Array.isArray(keep) ? keep.map(String) : []),
  followLogs: (e, [id, tail], send, signal) => e.followLogs(String(id), Number(tail) || 0, (line) => send(line), signal),
  stats: (e, [id]) => e.stats(String(id)),
};

/**
 * The container service: the only process of an installation that reaches Docker, and it offers nothing but
 * {@link CALLS}. HTTP over a Unix socket that only CraftPanel's group can open; no TCP listener.
 */
export class ContainerService {
  private server = http.createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));

  constructor(private engine: ContainerEngine, private socket: string) {
    // Deployments and archives take their time.
    this.server.requestTimeout = 0;
    this.server.timeout = 0;
  }

  async listen() {
    const alive = await new Promise<boolean>((resolve) => {
      const probe = net.connect(this.socket);
      probe.once("connect", () => { probe.destroy(); resolve(true); });
      probe.once("error", () => resolve(false));
    });
    if (alive) throw new Error("The container service is already running");
    await fsp.rm(this.socket, { force: true });
    const before = process.umask(0o117); // the socket is never open to others, not even for a moment
    try {
      await new Promise<void>((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(this.socket, () => { this.server.off("error", reject); resolve(); });
      });
    } finally { process.umask(before); }
  }

  async close() {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://service");
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    const volume = /^\/v1\/volume$/.test(url.pathname);
    try {
      if (volume) {
        const q = url.searchParams;
        const args = [q.get("id") ?? "", q.get("volume") ?? "", Number(q.get("generation")), q.get("image") ?? ""] as const;
        if (req.method === "GET") {
          const tar = await this.engine.exportVolume(...args);
          res.setHeader("content-type", "application/x-tar");
          // On an error the connection breaks off, which the other side can tell from a complete archive.
          return await pipeline(tar, res);
        }
        await this.engine.importVolume(...args, req);
        return this.answer(res, { result: null });
      }
      const call = /^\/v1\/call\/([a-zA-Z]+)$/.exec(url.pathname)?.[1] ?? "";
      if (req.method !== "POST" || !Object.hasOwn(CALLS, call)) return this.answer(res, { error: { code: "unknown_call", message: "The container service doesn't know this call", hint: "Update CraftPanel's container service." } });
      let body = "";
      for await (const d of req.setEncoding("utf8")) if ((body += d).length > MAX_BODY) throw new EngineError("too_large", "The request is too large");
      const args = JSON.parse(body || "[]") as unknown;
      if (!Array.isArray(args)) throw new EngineError("bad_request", "Invalid request");
      res.setHeader("content-type", "application/x-ndjson");
      res.flushHeaders();
      const send: Send = (...event) => { if (!res.destroyed && res.writableLength < 16 * 1024 * 1024) res.write(JSON.stringify({ event } satisfies ServiceMessage) + "\n"); };
      const result = await CALLS[call]!(this.engine, args, send, abort.signal);
      this.answer(res, { result: result ?? null });
    } catch (err) {
      if (abort.signal.aborted) return;
      const e = err as Error & { code?: string; hint?: string };
      this.answer(res, { error: { code: err instanceof EngineError ? err.code : "failed", message: e.message, ...(err instanceof EngineError && err.hint ? { hint: err.hint } : {}) } });
    }
  }

  private answer(res: ServerResponse, message: ServiceMessage) {
    if (res.headersSent && !String(res.getHeader("content-type")).includes("ndjson")) return void res.destroy();
    if (!res.headersSent) res.setHeader("content-type", "application/x-ndjson");
    res.end(JSON.stringify(message) + "\n");
  }
}
