import crypto from "node:crypto";
import { DEFAULT_APP_MEMORY_MB, DEFAULT_APP_PROCESSES, parseImage, plainValue, type ApplicationDefinition, type ApplicationService, type ServiceState } from "@craftpanel/shared";
import { endpointName, type RemoteWorkload, type SpecIssue, type WorkloadPhase, type WorkloadSpec } from "../provider";
import { violation } from "../schema";
import { SCHEMAS, type BlueprintSpec, type Container, type Workload } from "./contract.gen";

/** Orbit wants a limit for everything; one core where the definition has none. */
const DEFAULT_CPUS = 1;
/** Characters that Orbit refuses in values (contract, `Container.env` and `Name`). */
const REFUSED = /["'`%$\\]/;
const REFUSED_ARG = /["'`%$\\;\r\n]/;

const digest = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

/** Names of volumes and secrets are short and plain there. The same name always becomes the same one, or data would be lost. */
export function plainName(name: string): string {
  const plain = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return plain && plain.length <= 20 ? plain : `${plain.slice(0, 12)}${digest(name).slice(0, 8)}`;
}

const cleanName = (s: string) => s.replace(/["'`%$\\\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "Application";

/** The services in an order in which each comes after those it waits for. */
function ordered(d: ApplicationDefinition): ApplicationService[] {
  const out: ApplicationService[] = [];
  const add = (s: ApplicationService) => { if (out.includes(s)) return; for (const dep of s.dependsOn) add(d.services.find((x) => x.name === dep.service)!); out.push(s); };
  d.services.forEach(add);
  return out;
}

function healthCommand(test: string[]): string[] | null {
  const words = test[0] === "CMD-SHELL" ? (test.length === 2 ? test[1]!.trim().split(/ +/) : null) : test[0] === "CMD" ? test.slice(1) : test;
  // Without quotes, variables and operators, a shell does nothing that the program alone wouldn't.
  return words?.length && words.every((w) => /^[A-Za-z0-9_./:=@,+-]{1,200}$/.test(w)) ? words : null;
}

/** Secrets by the variable that carries them, plain variables, and what fits neither. */
function values(s: ApplicationService): { env: Record<string, string>; secrets: { env: string; secret: string }[]; issues: SpecIssue[] } {
  const env: Record<string, string> = {};
  const secrets: { env: string; secret: string }[] = [];
  const issues: SpecIssue[] = [];
  const files = new Map(s.secretFiles.map((f) => [`/run/secrets/${f.file}`, f.secret]));
  for (const [name, value] of Object.entries(s.env)) {
    const plain = plainValue(value);
    // The convention of the official images: NAME_FILE is read into NAME. Orbit passes the value as NAME itself.
    if (plain !== null && name.endsWith("_FILE") && files.has(plain)) { secrets.push({ env: name.slice(0, -5), secret: files.get(plain)! }); files.delete(plain); continue; }
    if (plain !== null) {
      if (REFUSED.test(plain)) issues.push({ message: `The value of ${name} has a character that Orbit refuses`, hint: "Not possible are quotes, %, $, \\ and `. If it is a password, store it as a secret." });
      else env[name] = plain;
      continue;
    }
    const whole = /^\$\{([A-Za-z_][A-Za-z0-9_]{0,63})\}$/.exec(value);
    if (whole) secrets.push({ env: name, secret: whole[1]! });
    else issues.push({ message: `${name} mixes a secret with other text`, hint: "On Orbit a variable is either a secret or plain text." });
  }
  if (files.size) issues.push({ message: `${s.name} reads secrets from files`, hint: "Orbit passes secrets as variables only." });
  return { env, secrets, issues };
}

/** What Orbit has no field for. Found before anything is proposed, in words that name the setting. */
export function check(d: ApplicationDefinition): SpecIssue[] {
  const issues: SpecIssue[] = [];
  const names = new Map<string, string>();
  const owner = new Map<string, string>();
  const plain = (kind: string, name: string) => {
    const key = `${kind}:${plainName(name)}`;
    const other = names.get(key);
    if (other !== undefined && other !== name) issues.push({ message: `The ${kind}s ${other} and ${name} would have the same name on Orbit`, hint: "Rename one of them." });
    names.set(key, name);
  };
  for (const s of d.services) {
    const no = (message: string, hint?: string) => issues.push({ message: d.services.length > 1 ? `${s.name}: ${message}` : message, ...(hint ? { hint } : {}) });
    if (s.entrypoint) no("Orbit can't replace the program an image starts (entrypoint)");
    if (s.command?.some((a) => !a || REFUSED_ARG.test(a))) no("The command has a character that Orbit refuses", "Not possible are quotes, %, $, \\, ` and ;.");
    if (s.workingDir) no("Orbit can't set the working folder");
    if (s.hostFolders.length) no("Folders of a computer can't be used on Orbit", "Use storage instead.");
    if (s.tmpfs.length) no("Orbit has no temporary folders in memory besides its own /run");
    if (s.capAdd.length || s.capDrop.length) no("Orbit decides about capabilities itself", "It gives none, or a short fixed list to images that run as root.");
    if (s.shmMb !== null) no("Orbit can't set the size of shared memory");
    if (s.init) no("Orbit has no init process for containers");
    if (s.memoryMb === 0 || s.processes === 0) no("Orbit needs a limit for memory and processes");
    if (s.user && !/^\d{1,5}(:\d{1,5})?$/.test(s.user)) no("On Orbit a user is a number, for example 1000");
    if (s.dependsOn.some((x) => x.condition === "completed")) no("Orbit can't wait until another service has finished");
    if (s.healthcheck && s.healthcheck !== "none" && !healthCommand(s.healthcheck.test)) no("The health check needs a shell, which Orbit doesn't offer", "Use a single command without quotes, variables or operators.");
    for (const i of values(s).issues) no(i.message, i.hint);
    for (const x of values(s).secrets) plain("secret", x.secret);
    for (const v of s.volumes) {
      plain("volume", v.name);
      if (v.readOnly) no(`${v.name} can't be read-only on Orbit`);
      if (owner.has(v.name) && owner.get(v.name) !== s.name) no(`${v.name} is shared with ${owner.get(v.name)}, which Orbit can't do`);
      owner.set(v.name, s.name);
    }
  }
  if (issues.length) return issues;
  // Whatever else the contract limits, such as lengths and numbers.
  const wrong = violation(blueprintOf({ name: "Check", definition: d, images: Object.fromEntries(d.services.map((s) => [s.image, { pinned: `docker.io/library/check@sha256:${"0".repeat(64)}`, user: null }])) }), SCHEMAS.BlueprintSpec!, SCHEMAS, true);
  return wrong ? [{ message: `Orbit can't take this: ${wrong}` }] : [];
}

/** The definition as a blueprint. The version is made from the content: the same content is the same blueprint. */
export function blueprintOf(spec: WorkloadSpec): BlueprintSpec {
  const services = ordered(spec.definition);
  const containers = services.map((s): Container => {
    const image = spec.images[s.image]!;
    const { env, secrets } = values(s);
    const [user] = (s.user ?? image.user ?? "").split(":");
    // An image that names no user runs as root. Asking for that openly lets the administrator decide about it.
    const root = !user || user === "root" || /^0+$/.test(user);
    const h = s.healthcheck && s.healthcheck !== "none" ? s.healthcheck : null;
    const tag = parseImage(s.image).tag;
    return {
      name: s.name, image: image.pinned, ...(tag ? { tag } : {}),
      ...(s.command?.length ? { args: s.command } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      ...(secrets.length ? { secrets: secrets.map((x) => ({ env: x.env, name: plainName(x.secret) })) } : {}),
      ...(root ? { root: true } : s.user ? { user: Number(user) } : {}),
      writable: !s.readOnlyRoot,
      resources: { memory_mb: Math.max(s.memoryMb ?? DEFAULT_APP_MEMORY_MB, 32), cpus: s.cpuPercent === null ? DEFAULT_CPUS : Math.max(s.cpuPercent / 100, 0.1), pids: Math.max(s.processes ?? DEFAULT_APP_PROCESSES, 16) },
      ...(h ? { health: { command: healthCommand(h.test)!, interval_seconds: Math.max(h.interval, 5), start_seconds: Math.max(h.startPeriod, 30) } } : {}),
      ...(s.volumes.length ? { volumes: s.volumes.map((v) => ({ name: plainName(v.name), path: v.path })) } : {}),
      ...(s.ports.length ? { ports: s.ports.map((p) => ({ port: p.container, protocol: p.protocol })) } : {}),
      stop_seconds: s.stopGraceSeconds,
      ...(s.stopSignal ? { stop_signal: s.stopSignal as NonNullable<Container["stop_signal"]> } : {}),
    };
  });
  const endpoints = services.flatMap((s) => s.ports.filter((p) => p.host !== null).map((p) => ({
    name: endpointName(s.name, p), container: s.name, container_port: p.container, port: p.host! < 1024 ? p.host! + 8000 : p.host!, protocol: p.protocol, web: p.web && p.protocol === "tcp",
  })));
  const content = { name: cleanName(spec.name), description: "Proposed by CraftPanel", containers, ...(endpoints.length ? { endpoints } : {}) };
  const tag = parseImage(services[0]!.image).tag?.replace(/^[^A-Za-z0-9]+/, "").slice(0, 60);
  return { ...content, version: `${tag ? `${tag}-` : ""}${digest(JSON.stringify(content)).slice(0, 12)}` };
}

const PHASE: Record<string, WorkloadPhase> = {
  downloading: "working", backing_up: "working", restoring: "working", updating: "working",
  starting: "starting", running: "running", unhealthy: "unhealthy", stopping: "stopping", stopped: "stopped", failed: "failed", removed: "stopped", unknown: "unknown",
};
const SAYS: Record<string, string> = { downloading: "Downloading", backing_up: "Backing up", restoring: "Restoring", updating: "Updating" };
const time = (s: string | undefined) => (s ? Date.parse(s) || null : null);

export function workloadOf(w: Workload): RemoteWorkload {
  const pending = w.state === "pending";
  // Not confirmed yet: speak of what was asked for. States that a newer Orbit adds are unknown, not wrong.
  const phase = pending ? (w.desired_state === "running" ? "starting" : "stopping") : (PHASE[w.state] ?? "unknown");
  const used = new Map(w.usage.map((u) => [u.container, u]));
  const sum = (f: (u: Workload["usage"][number]) => number | undefined) => w.usage.reduce<number | null>((n, u) => { const v = f(u); return v === undefined ? n : (n ?? 0) + v; }, null);
  return {
    id: w.id, reference: w.reference, name: w.name, nodeId: w.node_id, proposalId: w.blueprint_id, revision: w.revision,
    wanted: w.desired_state === "stopped" ? "stopped" : w.desired_state === "removed" ? "removed" : "running",
    confirmed: !pending, phase, message: w.message ?? (pending ? "Waiting for the node" : (SAYS[w.state] ?? null)),
    services: w.containers.map((c): ServiceState => {
      const up = used.get(c.name);
      return {
        name: c.name, state: up ? "running" : phase === "failed" ? "dead" : phase === "stopped" ? "exited" : phase === "running" || phase === "unhealthy" ? "exited" : "created",
        health: up && phase === "unhealthy" && w.containers.length === 1 ? "unhealthy" : null, exitCode: null, outOfMemory: false, startedAt: up ? time(w.started_at) : null, restarts: up?.restarts ?? 0,
      };
    }),
    images: Object.fromEntries(w.containers.map((c) => [c.name, c.image])),
    endpoints: w.endpoints.map((e) => ({
      name: e.name, protocol: e.protocol, host: e.address ?? null, port: e.port, url: e.web && e.address ? `https://${e.address}:${e.port}/` : null, open: e.open, message: e.message ?? null,
      scope: e.reach === "home" ? "network" : e.reach === "public" ? "public" : "private",
    })),
    usage: w.usage.length ? {
      cpuPercent: sum((u) => u.cpu_percent), memoryBytes: sum((u) => u.memory_bytes) ?? 0, memoryLimitBytes: w.containers.reduce((n, c) => n + c.resources.memory_mb, 0) * 1024 ** 2, networkPerSecond: sum((u) => u.network_bytes_per_second),
    } : null,
    update: { running: w.update.in_progress, last: w.update.last ? { succeeded: w.update.last.succeeded, message: w.update.last.message ?? null, at: time(w.update.last.at) ?? 0 } : null },
    backup: { possible: w.backup.has_data, lastAt: time(w.backup.last_at), problem: w.backup.problem ?? null },
    versions: w.previous_versions.map((v) => ({ id: String(v.id), until: time(v.until) ?? 0, images: v.images })),
  };
}
