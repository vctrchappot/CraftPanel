import http, { type IncomingMessage } from "node:http";
import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { eachJson } from "./docker";
import { EngineError, type ApplicationSnapshot, type ContainerEngine, type DeployRequest, type EngineInfo, type EngineLogLine, type EngineStats, type Progress, type RegistryAuth } from "./engine";
import type { ServiceMessage } from "./service";
import type { ImageInfo } from "@craftpanel/shared";

/** The dashboard's side of the container service. */
export class EngineClient implements ContainerEngine {
  constructor(private socket: string) {}

  private request(method: string, path: string, body?: string | Readable, signal?: AbortSignal): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.socket, method, path, signal, agent: false, headers: { host: "service" } });
      req.once("response", resolve);
      req.once("error", (err: NodeJS.ErrnoException) => reject(
        err.code === "ENOENT" || err.code === "ECONNREFUSED" ? new EngineError("no_service", "CraftPanel's container service isn't running", "On Linux, set it up with: sudo /opt/craftpanel/update.sh --with-applications")
        : err.code === "EACCES" ? new EngineError("no_service_access", "The dashboard may not use the container service", "Run the installer again with --with-applications.") : err));
      if (body && typeof body !== "string") pipeline(body, req).catch((err) => { req.destroy(err as Error); reject(err as Error); });
      else req.end(body);
    });
  }

  private async read<T>(res: IncomingMessage, onEvent?: (...e: any[]) => void): Promise<T> {
    let end: ServiceMessage | null = null;
    await eachJson<ServiceMessage>(res, (m) => { if ("event" in m) onEvent?.(...m.event); else end = m; });
    const last = end as ServiceMessage | null;
    if (last && "result" in last) return last.result as T;
    if (last && "error" in last) throw new EngineError(last.error.code, last.error.message, last.error.hint);
    throw new EngineError("connection_lost", "The connection to the container service broke off", "Check the application's state, then try again.");
  }

  private async call<T>(name: string, args: unknown[] = [], onEvent?: (...e: any[]) => void, signal?: AbortSignal): Promise<T> {
    return this.read<T>(await this.request("POST", `/v1/call/${name}`, JSON.stringify(args), signal), onEvent);
  }

  info() { return this.call<EngineInfo>("info"); }
  list() { return this.call<ApplicationSnapshot[]>("list"); }
  watch(onChange: (id: string) => void, signal: AbortSignal) { return this.call<void>("watch", [], onChange, signal); }
  resolve(image: string, auth: RegistryAuth | null) { return this.call<{ digest: string }>("resolve", [image, auth]); }
  pull(image: string, auth: RegistryAuth | null, onProgress: Progress) { return this.call<ImageInfo>("pull", [image, auth], onProgress); }
  removeImage(image: string) { return this.call<void>("removeImage", [image]); }
  deploy(id: string, request: DeployRequest, onProgress: Progress) { return this.call<void>("deploy", [id, request], onProgress); }
  start(id: string) { return this.call<void>("start", [id]); }
  stop(id: string) { return this.call<void>("stop", [id]); }
  restart(id: string) { return this.call<void>("restart", [id]); }
  remove(id: string) { return this.call<void>("remove", [id]); }
  removeVolumes(id: string, keep: string[]) { return this.call<void>("removeVolumes", [id, keep]); }
  followLogs(id: string, tail: number, onLine: (line: EngineLogLine) => void, signal: AbortSignal) { return this.call<void>("followLogs", [id, tail], onLine, signal); }
  stats(id: string) { return this.call<EngineStats | null>("stats", [id]); }

  private volumePath(id: string, volume: string, generation: number, image: string) {
    return `/v1/volume?${new URLSearchParams({ id, volume, generation: String(generation), image })}`;
  }
  async exportVolume(id: string, volume: string, generation: number, image: string): Promise<Readable> {
    const res = await this.request("GET", this.volumePath(id, volume, generation, image));
    if (res.headers["content-type"] !== "application/x-tar") return this.read<Readable>(res);
    const out = new PassThrough();
    // `pipeline` turns a connection that broke off into an error instead of a short archive.
    pipeline(res, out).catch(() => undefined);
    return out;
  }
  async importVolume(id: string, volume: string, generation: number, image: string, tar: Readable) {
    await this.read<void>(await this.request("PUT", this.volumePath(id, volume, generation, image), tar));
  }
}
