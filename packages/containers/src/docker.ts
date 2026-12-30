import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { parseImage, type ImageInfo, type ServiceState } from "@craftpanel/shared";
import { buildCompose, checkRequest, isAllowedFolder } from "./compose-build";
import { assertId, EngineError, LABEL, projectName, volumeName, type ApplicationSnapshot, type ContainerEngine, type DeployRequest, type EngineInfo, type EngineLogLine, type EngineStats, type Progress, type RegistryAuth } from "./engine";

/** Docker 25, the oldest release that speaks this version. Newer ones keep answering it. */
const API = "/v1.44";
const MIN_API = 1.44;
const REQUEST_TIMEOUT_MS = 60_000;
const COMPOSE_TIMEOUT_MS = 15 * 60_000;
const MAX_LINE = 8192;
/** Where a helper container sees the volume; the folder's own entry in the archive keeps its owner. */
const HELPER_ROOT = "/craftpanel";

export interface DockerOptions {
  socket: string;
  /** Tells installations on the same computer apart. */
  instance: string;
  hostFolders?: string[];
  /** The Docker CLI with the Compose plugin. */
  cli?: string;
}

interface Container { Id: string; State: string; Status: string; Labels: Record<string, string> }
interface Inspect {
  State: { Status: ServiceState["state"]; ExitCode: number; OOMKilled: boolean; StartedAt: string; Health?: { Status: string } };
  RestartCount: number;
}
type Query = Record<string, string | number | undefined>;

export class DockerEngine implements ContainerEngine {
  private hostFolders: string[];

  constructor(private o: DockerOptions) {
    this.hostFolders = o.hostFolders ?? [];
  }

  // ---- Engine API ---------------------------------------------------------------

  private open(method: string, path: string, o: { query?: Query; body?: unknown; stream?: Readable; headers?: Record<string, string>; signal?: AbortSignal; timeout?: number } = {}): Promise<IncomingMessage> {
    const query = new URLSearchParams(Object.entries(o.query ?? {}).filter((e) => e[1] !== undefined).map(([k, v]): [string, string] => [k, String(v)])).toString();
    const body = o.body === undefined ? undefined : JSON.stringify(o.body);
    return new Promise((resolve, reject) => {
      const req = http.request({
        socketPath: this.o.socket, method, path: `${path}${query ? `?${query}` : ""}`, signal: o.signal, agent: false,
        headers: { host: "docker", ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }), ...(o.stream ? { "content-type": "application/x-tar" } : {}), ...o.headers },
      });
      const timer = o.timeout === 0 ? null : setTimeout(() => req.destroy(new EngineError("timeout", "Docker didn't answer in time")), o.timeout ?? REQUEST_TIMEOUT_MS);
      req.once("error", (err: NodeJS.ErrnoException) => { if (timer) clearTimeout(timer); reject(unreachable(err)); });
      req.once("response", (res) => { if (timer) clearTimeout(timer); resolve(res); });
      if (o.stream) pipeline(o.stream, req).catch((err) => { req.destroy(err); reject(err); });
      else req.end(body);
    });
  }

  private async json<T>(method: string, path: string, o: Parameters<DockerEngine["open"]>[2] & { ok?: number[] } = {}): Promise<T> {
    const res = await this.open(method, path, o);
    const text = await readAll(res);
    const status = res.statusCode ?? 0;
    if (status >= 400 && !o.ok?.includes(status)) throw dockerError(status, text);
    try { return (text ? JSON.parse(text) : null) as T; } catch { return null as T; }
  }

  async info(): Promise<EngineInfo> {
    const v = await this.json<{ Version: string; ApiVersion: string; Arch: string; Os: string }>("GET", "/version", { timeout: 5000 });
    // "1.100" is newer than "1.44".
    const [major, minor] = v.ApiVersion.split(".").map(Number) as [number, number];
    if (major < 1 || (major === 1 && minor < Math.round((MIN_API % 1) * 100))) throw new EngineError("too_old", `Docker ${v.Version} is too old`, "Update Docker to version 25 or newer.");
    if (v.Os !== "linux") throw new EngineError("unsupported", "Docker runs Windows containers here", "Switch Docker to Linux containers.");
    const i = await this.json<{ MemoryLimit: boolean; CpuCfsQuota: boolean; PidsLimit: boolean }>("GET", `${API}/info`, { timeout: 10_000 });
    await this.composeVersion();
    return { version: v.Version, architecture: v.Arch, limits: i.MemoryLimit && i.CpuCfsQuota && i.PidsLimit, hostFolders: this.hostFolders };
  }

  private composeOk = false;
  private async composeVersion() {
    if (this.composeOk) return;
    const out = await this.run(["compose", "version", "--short"], {}).catch(() => null);
    if (!out || !/^v?[2-9]/.test(out.trim())) throw new EngineError("no_compose", "Docker's Compose plugin is missing", "Install the package docker-compose-plugin (or docker-compose-v2).");
    this.composeOk = true;
  }

  // ---- state ----------------------------------------------------------------------

  private containers(id?: string): Promise<Container[]> {
    const label = [`${LABEL.instance}=${this.o.instance}`, id ? `${LABEL.application}=${id}` : LABEL.application];
    return this.json<Container[]>("GET", `${API}/containers/json`, { query: { all: 1, filters: JSON.stringify({ label }) } })
      .then((all) => all.filter((c) => !(LABEL.helper in c.Labels)));
  }

  private async service(c: Container): Promise<ServiceState | null> {
    const i = await this.json<Inspect>("GET", `${API}/containers/${c.Id}/json`).catch(() => null); // removed meanwhile
    if (!i) return null;
    const s = i.State;
    const health = s.Health?.Status;
    const started = Date.parse(s.StartedAt);
    return {
      name: serviceOf(c), state: s.Status, health: s.Status === "running" && (health === "starting" || health === "healthy" || health === "unhealthy") ? health : null,
      exitCode: s.Status === "exited" || s.Status === "dead" || s.Status === "restarting" ? s.ExitCode : null, outOfMemory: s.OOMKilled,
      startedAt: started > 0 ? started : null, restarts: i.RestartCount,
    };
  }

  async list(): Promise<ApplicationSnapshot[]> {
    const out = new Map<string, ServiceState[]>();
    await Promise.all((await this.containers()).map(async (c) => {
      const s = await this.service(c);
      const id = c.Labels[LABEL.application]!;
      if (s) out.set(id, [...(out.get(id) ?? []), s]);
    }));
    return [...out].map(([id, services]) => ({ id, services: services.sort((a, b) => a.name.localeCompare(b.name)) }));
  }

  async watch(onChange: (id: string) => void, signal: AbortSignal) {
    const filters = JSON.stringify({ type: ["container"], label: [`${LABEL.instance}=${this.o.instance}`] });
    const res = await this.open("GET", `${API}/events`, { query: { filters }, signal, timeout: 0 });
    if (res.statusCode !== 200) throw dockerError(res.statusCode ?? 0, await readAll(res));
    await eachJson<{ Action?: string; Actor?: { Attributes?: Record<string, string> } }>(res, (e) => {
      const attributes = e.Actor?.Attributes ?? {};
      if (LABEL.helper in attributes || /^exec_/.test(e.Action ?? "")) return;
      if (attributes[LABEL.application]) onChange(attributes[LABEL.application]!);
    });
  }

  // ---- images -----------------------------------------------------------------------

  async resolve(image: string, auth: RegistryAuth | null) {
    const { registry, repository, tag, digest } = parseImage(image);
    const name = `${registry}/${repository}${digest ? `@${digest}` : `:${tag}`}`;
    const d = await this.json<{ Descriptor: { digest: string }; Platforms?: { architecture: string; os: string }[] }>("GET", `${API}/distribution/${name}/json`, { headers: authHeader(auth) })
      .catch((err) => { throw imageError(err, image); });
    const { Arch } = await this.json<{ Arch: string }>("GET", "/version");
    if (d.Platforms?.length && !d.Platforms.some((p) => p.architecture === Arch && p.os === "linux"))
      throw new EngineError("wrong_platform", `${image} isn't available for this computer's processor (${Arch})`, "Look for another image or tag.");
    return { digest: d.Descriptor.digest };
  }

  async pull(image: string, auth: RegistryAuth | null, onProgress: Progress): Promise<ImageInfo> {
    const { registry, repository, tag, digest } = parseImage(image);
    const repo = `${registry}/${repository}`;
    const ref = digest ? `${repo}@${digest}` : `${repo}:${tag}`;
    const inspect = () => this.json<{ RepoDigests?: string[]; Size: number; Config?: { ExposedPorts?: object; Volumes?: object; Env?: string[]; User?: string } }>("GET", `${API}/images/${ref}/json`);
    let info = digest ? await inspect().catch(() => null) : null;
    if (!info) {
      const res = await this.open("POST", `${API}/images/create`, { query: { fromImage: repo, tag: digest ?? tag! }, headers: authHeader(auth), timeout: 120_000 }).catch((err) => { throw imageError(err, image); });
      if (res.statusCode !== 200) throw imageError(dockerError(res.statusCode ?? 0, await readAll(res)), image);
      const layers = new Map<string, { now: number; all: number }>();
      let failure: string | null = null;
      // A stalled download must not hold the job forever.
      res.setTimeout(180_000, () => res.destroy(new EngineError("timeout", "The download stopped making progress")));
      await eachJson<{ id?: string; status?: string; error?: string; progressDetail?: { current?: number; total?: number } }>(res, (m) => {
        if (m.error) failure = m.error;
        const p = m.progressDetail;
        if (m.id && m.status === "Downloading" && p?.total) layers.set(m.id, { now: p.current ?? 0, all: p.total });
        else if (m.id && m.status === "Download complete" && layers.has(m.id)) layers.get(m.id)!.now = layers.get(m.id)!.all;
        else return;
        const sum = [...layers.values()].reduce((a, l) => ({ now: a.now + l.now, all: a.all + l.all }), { now: 0, all: 0 });
        onProgress(`Downloading ${image}`, Math.floor((sum.now / sum.all) * 100));
      });
      if (failure) throw imageError(new EngineError("docker", failure), image);
      info = await inspect();
    }
    const c = info.Config ?? {};
    return {
      image, digest: digest ?? info.RepoDigests?.map((d) => d.split("@")[1]!).find(Boolean) ?? null, size: info.Size, user: c.User || null, volumes: Object.keys(c.Volumes ?? {}),
      ports: Object.keys(c.ExposedPorts ?? {}).flatMap((p) => { const m = /^(\d+)\/(tcp|udp)$/.exec(p); return m ? [{ container: Number(m[1]), protocol: m[2] as "tcp" | "udp" }] : []; }),
      env: Object.fromEntries((c.Env ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])),
    };
  }

  /** Only drops the reference; Docker refuses while a container uses it. */
  async removeImage(image: string) {
    if (!/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image)) throw new EngineError("bad_request", "Invalid image");
    await this.json("DELETE", `${API}/images/${image}`, { ok: [404, 409] });
  }

  // ---- lifecycle ----------------------------------------------------------------------

  async deploy(id: string, raw: DeployRequest, onProgress: Progress) {
    const request = checkRequest(id, raw, this.hostFolders);
    for (const s of request.definition.services) for (const f of s.hostFolders) {
      // A link inside an allowed folder must not lead out of it.
      const real = await fsp.realpath(f.source).catch(() => null);
      if (!real) throw new EngineError("no_folder", `The folder ${f.source} doesn't exist or can't be opened`, "Create it, and let the account craftpanel-containers open it.");
      const roots = await Promise.all(this.hostFolders.map((r) => fsp.realpath(r).catch(() => r)));
      if (!isAllowedFolder(real, roots)) throw new EngineError("not_allowed", `The folder ${f.source} leads to ${real}, which is not allowed`);
    }
    const { file, env } = buildCompose(id, this.o.instance, request);
    for (const [volume, generation] of Object.entries(request.volumes))
      if (request.definition.services.some((s) => s.volumes.some((v) => v.name === volume))) await this.createVolume(id, volume, generation);
    onProgress("Starting containers");
    await this.compose(id, ["-f", "-", "--progress", "json", "up", "-d", "--pull", "never", "--no-build", "--remove-orphans", ...(request.recreate ? ["--force-recreate"] : [])], {
      input: file, env, onLine: (line) => {
        try {
          const m = JSON.parse(line) as { id?: string; text?: string };
          const name = m.id?.replace(/^Container /, "").replace(`${projectName(id)}-`, "").replace(/-\d+$/, "");
          if (m.id?.startsWith("Container ") && m.text) onProgress(`${name}: ${m.text.toLowerCase()}`);
        } catch { /* not a progress line */ }
      },
    });
  }

  start(id: string) { return this.compose(id, ["start"]); }
  stop(id: string) { return this.compose(id, ["stop"]); }
  restart(id: string) { return this.compose(id, ["restart"]); }

  async remove(id: string) {
    assertId(id);
    for (const c of await this.containers(id)) {
      await this.json("POST", `${API}/containers/${c.Id}/stop`, { ok: [304, 404], timeout: 660_000 });
      await this.json("DELETE", `${API}/containers/${c.Id}`, { query: { force: 1, v: 1 }, ok: [404] });
    }
    const filters = JSON.stringify({ label: [`${LABEL.instance}=${this.o.instance}`, `${LABEL.application}=${id}`] });
    for (const n of await this.json<{ Id: string }[]>("GET", `${API}/networks`, { query: { filters } })) await this.json("DELETE", `${API}/networks/${n.Id}`, { ok: [404] });
  }

  private async compose(id: string, args: string[], o: { input?: string; env?: Record<string, string>; onLine?: (line: string) => void } = {}): Promise<void> {
    assertId(id);
    await this.composeVersion();
    await this.run(["compose", "-p", projectName(id), ...args], o);
  }

  /** The Docker CLI: an argument list, no shell, and none of this process's environment. */
  private run(args: string[], o: { input?: string; env?: Record<string, string>; onLine?: (line: string) => void }): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.o.cli ?? "docker", args, {
        cwd: "/", shell: false, stdio: ["pipe", "pipe", "pipe"], timeout: COMPOSE_TIMEOUT_MS, killSignal: "SIGTERM",
        env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent", DOCKER_HOST: `unix://${this.o.socket}`, ...o.env },
      });
      let out = "";
      const errors: string[] = [];
      child.stdout.setEncoding("utf8").on("data", (d: string) => { if (out.length < 1e6) out += d; });
      let rest = "";
      child.stderr.setEncoding("utf8").on("data", (d: string) => {
        const lines = (rest + d).split(/\r?\n/);
        rest = lines.pop()!.slice(-65_536);
        for (const line of lines) { if (line.trim()) { errors.push(line); if (errors.length > 40) errors.shift(); } o.onLine?.(line); }
      });
      child.once("error", (err: NodeJS.ErrnoException) => reject(err.code === "ENOENT" ? new EngineError("no_cli", "Docker's command line program is missing", "Install the package docker-ce-cli (or docker-cli).") : err));
      child.once("close", (code, signal) => {
        if (code === 0) return resolve(out);
        if (rest.trim()) errors.push(rest);
        reject(signal ? new EngineError("timeout", "Docker didn't finish in time") : composeError(errors));
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(o.input ?? "");
    });
  }

  // ---- volumes ---------------------------------------------------------------------------

  private labels(id: string) { return { [LABEL.instance]: this.o.instance, [LABEL.application]: id }; }

  private async createVolume(id: string, volume: string, generation: number) {
    await this.json("POST", `${API}/volumes/create`, { body: { Name: volumeName(id, volume, generation), Labels: { ...this.labels(id), [LABEL.volume]: volume } } });
  }

  /** A container that is never started: Docker reads and writes its volume's files, owners included. */
  private async helper(id: string, volume: string, generation: number, image: string, readOnly: boolean): Promise<string> {
    const { Id } = await this.json<{ Id: string }>("POST", `${API}/containers/create`, {
      body: {
        Image: image, Entrypoint: ["-"], Cmd: [], Labels: { ...this.labels(id), [LABEL.helper]: "volume" },
        HostConfig: { NetworkMode: "none", Mounts: [{ Type: "volume", Source: volumeName(id, volume, generation), Target: `${HELPER_ROOT}/data`, ReadOnly: readOnly, VolumeOptions: { NoCopy: true } }] },
      },
    });
    return Id;
  }
  private async dropHelper(container: string) {
    await this.json("DELETE", `${API}/containers/${container}`, { query: { force: 1 }, ok: [404] }).catch(() => undefined);
  }

  async exportVolume(id: string, volume: string, generation: number, image: string): Promise<Readable> {
    assertVolume(id, volume, generation);
    const helper = await this.helper(id, volume, generation, image, true);
    try {
      const res = await this.open("GET", `${API}/containers/${helper}/archive`, { query: { path: `${HELPER_ROOT}/data` } });
      if (res.statusCode !== 200) throw dockerError(res.statusCode ?? 0, await readAll(res));
      res.once("close", () => void this.dropHelper(helper));
      return res;
    } catch (err) {
      await this.dropHelper(helper);
      throw err;
    }
  }

  async importVolume(id: string, volume: string, generation: number, image: string, tar: Readable) {
    try { await this.fillVolume(id, volume, generation, image, tar); }
    // An archive nobody reads to its end would keep its source open, such as the helper of an export.
    finally { tar.destroy(); }
  }

  private async fillVolume(id: string, volume: string, generation: number, image: string, tar: Readable) {
    assertVolume(id, volume, generation);
    const name = volumeName(id, volume, generation);
    if ((await this.open("GET", `${API}/volumes/${name}`).then((r) => { r.resume(); return r.statusCode; })) === 200) throw new EngineError("conflict", "The volume exists already");
    await this.createVolume(id, volume, generation);
    const helper = await this.helper(id, volume, generation, image, false);
    try {
      await this.json("PUT", `${API}/containers/${helper}/archive`, { query: { path: HELPER_ROOT }, stream: tar, timeout: 0 });
    } catch (err) {
      await this.dropHelper(helper);
      await this.json("DELETE", `${API}/volumes/${name}`, { ok: [404, 409] }).catch(() => undefined);
      throw err;
    }
    await this.dropHelper(helper);
  }

  async removeVolumes(id: string, keep: string[]) {
    assertId(id);
    const filters = JSON.stringify({ label: [`${LABEL.instance}=${this.o.instance}`, `${LABEL.application}=${id}`] });
    const { Volumes } = await this.json<{ Volumes: { Name: string }[] | null }>("GET", `${API}/volumes`, { query: { filters } });
    for (const v of Volumes ?? []) if (!keep.includes(v.Name)) await this.json("DELETE", `${API}/volumes/${v.Name}`, { ok: [404, 409] });
  }

  /** Helpers a crash left behind. */
  async tidy(): Promise<number> {
    let found = 0;
    const filters = JSON.stringify({ label: [`${LABEL.instance}=${this.o.instance}`, LABEL.helper] });
    for (const c of await this.json<Container[]>("GET", `${API}/containers/json`, { query: { all: 1, filters } })) { await this.dropHelper(c.Id); found++; }
    return found;
  }

  // ---- logs and statistics ------------------------------------------------------------------

  async followLogs(id: string, tail: number, onLine: (line: EngineLogLine) => void, signal: AbortSignal) {
    assertId(id);
    const following = new Set<string>();
    const last = new Map<string, string>(); // per container, Docker's own time of the newest line
    let first = true;
    // Containers come and go with restarts and updates; look for ones not followed yet.
    while (!signal.aborted) {
      for (const c of await this.containers(id)) {
        if (following.has(c.Id) || (!first && c.State !== "running")) continue;
        following.add(c.Id);
        const since = last.get(c.Id);
        void this.logStream(c, since ? { since: dockerTime(since) } : { tail: first ? Math.min(Math.max(Math.floor(tail), 0), 5000) : "all" }, signal, (ts, line) => {
          // Only lines from before this stream can be repeats: within it, stdout and stderr may arrive slightly out of order.
          if (since && ts <= since) return;
          if (ts > (last.get(c.Id) ?? "")) last.set(c.Id, ts);
          onLine(line);
        }).catch(() => undefined).finally(() => following.delete(c.Id));
      }
      first = false;
      await new Promise<void>((r) => { const t = setTimeout(done, 1500); signal.addEventListener("abort", done, { once: true }); function done() { clearTimeout(t); signal.removeEventListener("abort", done); r(); } });
    }
  }

  private async logStream(c: Container, query: Query, signal: AbortSignal, onLine: (ts: string, line: EngineLogLine) => void) {
    const res = await this.open("GET", `${API}/containers/${c.Id}/logs`, { query: { follow: 1, stdout: 1, stderr: 1, timestamps: 1, ...query }, signal, timeout: 0 });
    if (res.statusCode !== 200) { res.resume(); return; }
    const service = serviceOf(c);
    for await (const { stream, text } of demux(res)) {
      const space = text.indexOf(" ");
      const ts = text.slice(0, space);
      onLine(ts, { ts: Date.parse(ts) || Date.now(), service, stream, text: text.slice(space + 1).slice(0, MAX_LINE) });
    }
  }

  async stats(id: string): Promise<EngineStats | null> {
    assertId(id);
    const running = (await this.containers(id)).filter((c) => c.State === "running");
    const all = (await Promise.all(running.map((c) => this.json<RawStats>("GET", `${API}/containers/${c.Id}/stats`, { query: { stream: "false", "one-shot": "true" } }).catch(() => null)))).filter((s): s is RawStats => !!s?.cpu_stats?.cpu_usage);
    if (!all.length) return null;
    const sum = (f: (s: RawStats) => number) => all.reduce((n, s) => n + f(s), 0);
    const host = await this.hostMemory();
    const limits = all.map((s) => s.memory_stats?.limit ?? 0);
    return {
      ts: Date.now(), containers: running.map((c) => c.Id.slice(0, 12)).sort().join(), cpuNanos: sum((s) => s.cpu_stats.cpu_usage.total_usage),
      // The page cache can be given back at any time.
      memoryBytes: sum((s) => Math.max(0, (s.memory_stats?.usage ?? 0) - (s.memory_stats?.stats?.inactive_file ?? 0))),
      memoryLimitBytes: limits.some((l) => !l || l >= host) ? null : limits.reduce((a, b) => a + b, 0),
      rxBytes: sum((s) => Object.values(s.networks ?? {}).reduce((n, x) => n + x.rx_bytes, 0)), txBytes: sum((s) => Object.values(s.networks ?? {}).reduce((n, x) => n + x.tx_bytes, 0)),
    };
  }

  private memory: number | null = null;
  private async hostMemory() {
    return (this.memory ??= (await this.json<{ MemTotal: number }>("GET", `${API}/info`)).MemTotal);
  }
}

interface RawStats {
  cpu_stats: { cpu_usage: { total_usage: number } };
  memory_stats?: { usage?: number; limit?: number; stats?: { inactive_file?: number } };
  networks?: Record<string, { rx_bytes: number; tx_bytes: number }>;
}

const serviceOf = (c: Container) => c.Labels["com.docker.compose.service"] ?? "app";

function assertVolume(id: string, volume: string, generation: number) {
  assertId(id);
  if (!/^[a-z0-9][a-z0-9_-]{0,40}$/.test(volume) || !Number.isSafeInteger(generation) || generation < 1) throw new EngineError("bad_request", "Invalid volume");
}

/** Docker's `since` takes seconds with nanoseconds. */
function dockerTime(iso: string): string {
  const fraction = /\.(\d+)Z$/.exec(iso)?.[1] ?? "0";
  return `${Math.floor(Date.parse(iso) / 1000)}.${fraction.padEnd(9, "0")}`;
}

function authHeader(auth: RegistryAuth | null): Record<string, string> {
  if (!auth) return {};
  const value = { username: auth.username, password: auth.password, serveraddress: auth.host === "docker.io" ? "https://index.docker.io/v1/" : auth.host };
  return { "x-registry-auth": Buffer.from(JSON.stringify(value)).toString("base64url") };
}

async function readAll(res: IncomingMessage): Promise<string> {
  let out = "";
  for await (const d of res.setEncoding("utf8")) if (out.length < 64 * 1024 * 1024) out += d as string;
  return out;
}

export async function eachJson<T>(stream: Readable, on: (value: T) => void): Promise<void> {
  let rest = "";
  for await (const d of stream.setEncoding("utf8")) {
    const lines = (rest + (d as string)).split("\n");
    rest = lines.pop()!;
    for (const line of lines) if (line.trim()) on(JSON.parse(line) as T);
  }
  if (rest.trim()) on(JSON.parse(rest) as T);
}

/** Docker sends both outputs of a container in one stream: 8 bytes of header (kind, length), then that much text. */
export async function* demux(stream: AsyncIterable<Buffer>): AsyncGenerator<{ stream: "stdout" | "stderr"; text: string }> {
  let buffer: Buffer = Buffer.alloc(0);
  const rest = { stdout: "", stderr: "" };
  for await (const chunk of stream) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length >= 8) {
      const size = buffer.readUInt32BE(4);
      if (buffer.length < 8 + size) break;
      const kind = buffer[0] === 2 ? "stderr" as const : "stdout" as const;
      const lines = (rest[kind] + buffer.toString("utf8", 8, 8 + size)).split("\n");
      buffer = buffer.subarray(8 + size);
      rest[kind] = lines.pop()!.slice(0, 1 << 20);
      for (const text of lines) yield { stream: kind, text: text.replace(/\r$/, "") };
    }
  }
  for (const kind of ["stdout", "stderr"] as const) if (rest[kind]) yield { stream: kind, text: rest[kind] };
}

function unreachable(err: NodeJS.ErrnoException): Error {
  if (err.code === "ENOENT" || err.code === "ECONNREFUSED") return new EngineError("no_docker", "Docker isn't running on this computer", "Install Docker Engine, or start it with: sudo systemctl start docker");
  if (err.code === "EACCES") return new EngineError("no_access", "CraftPanel's container service may not use Docker", "It needs Docker's group. Run the installer again with --with-applications.");
  return err;
}

function dockerError(status: number, body: string): EngineError {
  let message = body.slice(0, 500);
  try { message = (JSON.parse(body) as { message?: string }).message ?? message; } catch { /* plain text */ }
  return new EngineError(status === 404 ? "not_found" : status === 409 ? "conflict" : "docker", message || `Docker answered with ${status}`);
}

function imageError(err: unknown, image: string): Error {
  const message = (err as Error).message ?? "";
  if (err instanceof EngineError && err.code === "wrong_platform") return err;
  if (/no matching manifest/i.test(message)) return new EngineError("wrong_platform", `${image} isn't available for this computer's processor`, "Look for another image or tag.");
  if (/unauthorized|denied|authentication required|forbidden|no basic auth/i.test(message)) return new EngineError("no_image_access", `${image} doesn't exist or needs a sign-in`, "Check the name. For a private image, add its registry under Settings → Applications.");
  if (/not found|manifest unknown|does not exist/i.test(message)) return new EngineError("no_image", `${image} was not found`, "Check the name and the tag.");
  if (/toomanyrequests|rate limit/i.test(message)) return new EngineError("rate_limit", "The registry allows no more downloads for now", "Add a sign-in for it under Settings → Applications, or try again later.");
  if (/no space left/i.test(message)) return new EngineError("disk_full", "The disk is full", "Free up space, then try again.");
  if (/dial tcp|no such host|timeout|i\/o timeout|connection refused|http: server gave HTTP response/i.test(message)) return new EngineError("registry_unreachable", `The registry of ${image} can't be reached`, "Check the name and this computer's internet connection. Registries need HTTPS.");
  return err as Error;
}

/** The last thing Compose said that explains the failure. */
function composeError(lines: string[]): EngineError {
  const texts = lines.map((l) => { try { const m = JSON.parse(l) as { message?: string; text?: string; details?: string; error?: boolean }; return m.message ?? m.details ?? m.text ?? ""; } catch { return l; } }).filter(Boolean);
  const message = (texts.findLast((t) => /error|failed|fail|cannot|unhealthy|denied|exit/i.test(t)) ?? texts.at(-1) ?? "Docker Compose failed").replace(/^Error response from daemon:\s*/i, "").slice(0, 600);
  const port = /(?:Bind for|listen (?:tcp|udp)\d?)\s+\S*?:(\d+)|failed to bind host port\s+(?:for\s+)?\S*?:(\d+)/i.exec(message);
  if (port || /port is already allocated|address already in use/i.test(message)) return new EngineError("port_in_use", `Port ${port?.[1] ?? port?.[2] ?? ""} is already in use on this computer`.replace("  ", " "), "Choose another port under Network.");
  if (/unhealthy/i.test(message)) return new EngineError("unhealthy", message, "Look at the logs of that service.");
  if (/executable file not found|exec: .*(?:no such file|permission denied|is a directory)|exec format error/i.test(message)) return new EngineError("bad_command", message, "Check the command, or leave it empty to use the image's own.");
  return new EngineError("docker", message);
}
