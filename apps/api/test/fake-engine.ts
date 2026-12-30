import crypto from "node:crypto";
import { Readable } from "node:stream";
import { checkRequest, EngineError, volumeName, type ContainerEngine, type DeployRequest, type EngineLogLine, type Progress, type RegistryAuth } from "@craftpanel/containers";
import type { ServiceState } from "@craftpanel/shared";

const digest = (s: string) => `sha256:${crypto.createHash("sha256").update(s).digest("hex")}`;

/** Behaves like Docker as far as the dashboard can tell; the policy check is the real one. */
export class FakeEngine implements ContainerEngine {
  apps = new Map<string, { request: DeployRequest; services: ServiceState[] }>();
  volumes = new Map<string, string>();
  /** What each tag means now; changing it is a new release. */
  releases = new Map<string, string>();
  /** Pinned images whose containers exit right away. */
  broken = new Set<string>();
  /** Downloaded images; nothing starts without its image. */
  images = new Set<string>();
  /** Runs after a download. */
  pulled: (image: string) => Promise<void> = async () => undefined;
  calls: string[] = [];
  auths: (RegistryAuth | null)[] = [];
  down = false;
  private changed = new Set<(id: string) => void>();
  private drops = new Set<(e: Error) => void>();

  release(image: string, version: string) { this.releases.set(image, digest(image + version)); return digest(image + version); }
  emit(id: string) { for (const c of this.changed) c(id); }
  private up() { if (this.down) throw new EngineError("no_service", "CraftPanel's container service isn't running", "Start it"); }
  drop() { this.down = true; for (const d of this.drops) d(new EngineError("connection_lost", "gone")); }

  async info() { this.up(); return { version: "29.0", architecture: "amd64", limits: true, hostFolders: ["/srv/media"] }; }
  async list() { this.up(); return [...this.apps].map(([id, a]) => ({ id, services: structuredClone(a.services) })); }
  async watch(on: (id: string) => void, signal: AbortSignal) {
    this.up();
    this.changed.add(on);
    try { await new Promise<void>((resolve, reject) => { this.drops.add(reject); signal.addEventListener("abort", () => resolve(), { once: true }); }); }
    finally { this.changed.delete(on); }
  }
  async resolve(image: string, auth: RegistryAuth | null) {
    this.up(); this.auths.push(auth);
    if (image.includes("missing")) throw new EngineError("no_image", `${image} was not found`, "Check the name and the tag.");
    return { digest: this.releases.get(image) ?? digest(image) };
  }
  async pull(image: string, _auth: RegistryAuth | null, on: Progress) { this.up(); on("Downloading", 50); this.images.add(image); await this.pulled(image); return { image, digest: image.split("@")[1] ?? null, ports: [{ container: 80, protocol: "tcp" as const }], volumes: ["/data"], env: {}, user: null, size: 1 }; }
  async removeImage(image: string) { this.calls.push(`removeImage ${image}`); this.images.delete(image); }
  async deploy(id: string, raw: DeployRequest) {
    this.up();
    const request = structuredClone(checkRequest(id, raw, ["/srv/media"]));
    for (const image of Object.values(request.images)) if (!this.images.has(image)) throw new EngineError("no_image", `No such image: ${image}`);
    this.calls.push(`deploy ${id}`);
    for (const s of request.definition.services) for (const v of s.volumes) { const n = volumeName(id, v.name, request.volumes[v.name]!); if (!this.volumes.has(n)) this.volumes.set(n, "empty"); }
    this.apps.set(id, { request, services: request.definition.services.map((s) => this.state(s.name, !this.broken.has(request.images[s.image]!))) });
    this.emit(id);
  }
  private state(name: string, ok: boolean): ServiceState { return { name, state: ok ? "running" : "exited", health: null, exitCode: ok ? null : 1, outOfMemory: false, startedAt: Date.now(), restarts: 0 }; }
  private set(id: string, patch: Partial<ServiceState>) { this.up(); for (const s of this.apps.get(id)?.services ?? []) Object.assign(s, patch); this.emit(id); }
  async start(id: string) { this.calls.push(`start ${id}`); this.set(id, { state: "running", exitCode: null }); }
  async stop(id: string) { this.calls.push(`stop ${id}`); this.set(id, { state: "exited", exitCode: 0 }); }
  async restart(id: string) { this.calls.push(`restart ${id}`); this.set(id, { state: "running", exitCode: null }); }
  crash(id: string) { this.set(id, { state: "exited", exitCode: 137, outOfMemory: true }); }
  async remove(id: string) { this.up(); this.apps.delete(id); this.emit(id); }
  async exportVolume(id: string, v: string, g: number) { this.up(); const data = this.volumes.get(volumeName(id, v, g)); if (data === undefined) throw new Error("no volume"); return Readable.from([Buffer.from(data)]); }
  async importVolume(id: string, v: string, g: number, _image: string, tar: Readable) { let s = ""; for await (const d of tar) s += d; if (this.volumes.has(volumeName(id, v, g))) throw new EngineError("conflict", "The volume exists already"); this.volumes.set(volumeName(id, v, g), s); }
  async removeVolumes(id: string, keep: string[]) { for (const n of [...this.volumes.keys()]) if (n.startsWith(`craftpanel-${id}-`) && !keep.includes(n)) this.volumes.delete(n); }
  async followLogs(_id: string, _tail: number, on: (l: EngineLogLine) => void, signal: AbortSignal) { on({ ts: 1, service: "app", stream: "stdout", text: "hello" }); await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })); }
  async stats() { return null; }
}
