import { z } from "zod";
import type { MetricRange } from "./types";

/**
 * Hosted applications: containers next to the game servers (docs/architecture/applications.md).
 *
 * `applicationDefinitionSchema` is the allowlist of everything CraftPanel can ask of a container. The dashboard, the
 * API and the container service all validate with it, and the service builds the deployment only from its fields. What
 * has no field here (privileged mode, host namespaces, devices, the Docker socket …) can't be expressed at all.
 */

const oneLine = (max: number) => z.string().max(max).refine((s) => !/[\0\r\n]/.test(s), "Must be a single line");
const text = (max: number) => z.string().max(max).refine((s) => !s.includes("\0"), "Must not contain a NUL character");

/** Names of services, volumes and the like. */
export const APP_NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/;
/** Names of environment variables and of the values they refer to. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const absolutePath = z.string().min(2).max(512).regex(/^\/[^\0\r\n:]*$/, "Must be an absolute path without a colon")
  .refine((p) => !p.split("/").includes(".."), "Must not contain ..");

/** The part of an image reference before the tag: optional registry, then the repository. */
const IMAGE = /^(?:(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
export const imageSchema = z.string().trim().min(1).max(400).regex(IMAGE, "This is not a valid image name, for example mariadb:11 or ghcr.io/owner/app:latest");

export const PORT_PROTOCOLS = ["tcp", "udp"] as const;
export type AppPortProtocol = (typeof PORT_PROTOCOLS)[number];
/** Who reaches a port: only the application itself, programs on this computer, or the network too. */
export const PORT_EXPOSURES = ["internal", "local", "network"] as const;
export type PortExposure = (typeof PORT_EXPOSURES)[number];

export const applicationPortSchema = z.strictObject({
  container: z.number().int().min(1).max(65535),
  protocol: z.enum(PORT_PROTOCOLS).default("tcp"),
  /** Port on this computer; null while it is internal. */
  host: z.number().int().min(1).max(65535).nullable().default(null),
  exposure: z.enum(PORT_EXPOSURES).default("internal"),
  label: oneLine(40).default(""),
  /** A page people open in the browser. */
  web: z.boolean().default(false),
});

/** Capabilities Docker grants by default; more than these two extra ones can't be added. */
export const DEFAULT_CONTAINER_CAPABILITIES = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID", "SETPCAP", "NET_BIND_SERVICE", "SYS_CHROOT", "SETFCAP", "AUDIT_WRITE"] as const;
export const EXTRA_CONTAINER_CAPABILITIES = ["IPC_LOCK", "SYS_NICE"] as const;
const capability = z.enum([...DEFAULT_CONTAINER_CAPABILITIES, ...EXTRA_CONTAINER_CAPABILITIES]);

export const DEFAULT_APP_MEMORY_MB = 512;
export const DEFAULT_APP_PROCESSES = 512;

const seconds = z.number().int().min(1).max(3600);

export const applicationServiceSchema = z.strictObject({
  name: z.string().regex(APP_NAME, "Use lower-case letters, digits, - and _"),
  image: imageSchema,
  command: z.array(text(8192)).max(100).nullable().default(null),
  entrypoint: z.array(text(8192)).max(100).nullable().default(null),
  user: z.string().regex(/^[A-Za-z0-9_.-]{1,64}(:[A-Za-z0-9_.-]{1,64})?$/).nullable().default(null),
  workingDir: absolutePath.or(z.literal("/")).nullable().default(null),
  /** `${NAME}` stands for a stored secret, `$$` for a dollar sign. */
  env: z.record(z.string().regex(ENV_NAME, "Not a valid variable name"), text(32_768)).default({}),
  /** Secrets as files under /run/secrets. */
  secretFiles: z.array(z.strictObject({ secret: z.string().regex(SECRET_NAME), file: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/) })).max(20).default([]),
  ports: z.array(applicationPortSchema).max(50).default([]),
  volumes: z.array(z.strictObject({ name: z.string().regex(APP_NAME), path: absolutePath, readOnly: z.boolean().default(false) })).max(20).default([]),
  /** Folders of this computer; only below the paths its administrator allowed. */
  hostFolders: z.array(z.strictObject({ source: absolutePath, path: absolutePath, readOnly: z.boolean().default(true) })).max(10).default([]),
  tmpfs: z.array(absolutePath).max(10).default([]),
  dependsOn: z.array(z.strictObject({ service: z.string().regex(APP_NAME), condition: z.enum(["started", "healthy", "completed"]).default("started") })).max(20).default([]),
  /** null: what the image brings; "none": switched off. */
  healthcheck: z.union([
    z.literal("none"),
    z.strictObject({ test: z.array(text(4096)).min(1).max(50), interval: seconds.default(30), timeout: seconds.default(10), retries: z.number().int().min(1).max(100).default(3), startPeriod: z.number().int().min(0).max(3600).default(30) }),
  ]).nullable().default(null),
  /** null: the default; 0: no limit. */
  memoryMb: z.number().int().min(0).max(4 * 1024 * 1024).refine((n) => n === 0 || n >= 16, "At least 16 MB").nullable().default(null),
  /** Percent of one core; null: no limit. */
  cpuPercent: z.number().int().min(5).max(100_000).nullable().default(null),
  processes: z.number().int().min(0).max(1_000_000).nullable().default(null),
  shmMb: z.number().int().min(1).max(65_536).nullable().default(null),
  capAdd: z.array(capability).max(20).default([]),
  /** "ALL" or single ones. */
  capDrop: z.array(z.union([z.literal("ALL"), capability, z.literal("NET_RAW"), z.literal("MKNOD")])).max(20).default([]),
  readOnlyRoot: z.boolean().default(false),
  init: z.boolean().default(false),
  stopSignal: z.string().regex(/^SIG[A-Z0-9+]{2,12}$/).nullable().default(null),
  stopGraceSeconds: z.number().int().min(1).max(600).default(30),
});

export const applicationDefinitionSchema = z.strictObject({ services: z.array(applicationServiceSchema).min(1).max(20) }).superRefine((d, ctx) => {
  const issue = (message: string, path: (string | number)[]) => ctx.addIssue({ code: "custom", message, path });
  const names = d.services.map((s) => s.name);
  const published = new Set<string>();
  d.services.forEach((s, i) => {
    if (names.indexOf(s.name) !== i) issue(`There are two services named "${s.name}"`, ["services", i, "name"]);
    const inside = new Set<string>();
    s.ports.forEach((p, j) => {
      const key = `${p.protocol}:${p.container}`;
      if (inside.has(key)) issue(`Port ${p.container}/${p.protocol} is listed twice`, ["services", i, "ports", j]);
      inside.add(key);
      if ((p.exposure === "internal") !== (p.host === null)) issue(p.host === null ? "Choose the port on this computer" : "An internal port has no port on this computer", ["services", i, "ports", j, "host"]);
      if (p.host === null) return;
      const host = `${p.protocol}:${p.host}`;
      if (published.has(host)) issue(`Port ${p.host}/${p.protocol} is used twice`, ["services", i, "ports", j, "host"]);
      published.add(host);
    });
    const mounts = [...s.volumes.map((v) => v.path), ...s.hostFolders.map((v) => v.path), ...s.tmpfs].map((p) => p.replace(/\/+$/, ""));
    mounts.forEach((m, j) => { if (mounts.indexOf(m) !== j) issue(`Two folders are mounted at ${m}`, ["services", i, "volumes"]); });
    s.dependsOn.forEach((dep, j) => { if (dep.service === s.name || !names.includes(dep.service)) issue(`"${dep.service}" is not another service of this application`, ["services", i, "dependsOn", j]); });
    for (const [name, value] of Object.entries(s.env)) if (referencesIn(value) === null) issue(`The value of ${name} has a $ that is not part of \${NAME}; write $$ for a dollar sign`, ["services", i, "env", name]);
  });
  // A circle would keep every service waiting for the others.
  const done = new Set<string>();
  for (let left = d.services, before = -1; left.length && left.length !== before;) {
    before = left.length;
    left = left.filter((s) => { const free = s.dependsOn.every((x) => done.has(x.service) || !names.includes(x.service)); if (free) done.add(s.name); return !free; });
    if (left.length === before) issue("The services wait for each other in a circle", ["services"]);
  }
});

export type ApplicationDefinition = z.output<typeof applicationDefinitionSchema>;
export type ApplicationDefinitionInput = z.input<typeof applicationDefinitionSchema>;
export type ApplicationService = ApplicationDefinition["services"][number];
export type ApplicationPort = z.output<typeof applicationPortSchema>;

// ---- values with references ----------------------------------------------------

/** Names of the secrets a value refers to, or null when it has a stray `$`. */
export function referencesIn(value: string): string[] | null {
  const out: string[] = [];
  const rest = value.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]{0,63})\}/g, (_, name?: string) => { if (name) out.push(name); return ""; });
  return rest.includes("$") ? null : out;
}

/** A plain text as a value in which nothing is replaced. */
export const literalValue = (s: string) => s.replace(/\$/g, () => "$$");

/** The plain text of a value without references, or null when it has some. */
export function plainValue(value: string): string | null {
  return referencesIn(value)?.length === 0 ? value.replace(/\$\$/g, () => "$") : null;
}

/** Fills in the secrets; `missing` is called for unknown ones. */
export function resolveValue(value: string, secrets: Record<string, string>): string {
  return value.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]{0,63})\}/g, (_, name?: string) => {
    if (!name) return "$";
    if (!Object.hasOwn(secrets, name)) throw new Error(`The value ${name} is not set`);
    return secrets[name]!;
  });
}

export function secretsOf(d: ApplicationDefinition): string[] {
  return [...new Set(d.services.flatMap((s) => [...Object.values(s.env).flatMap((v) => referencesIn(v) ?? []), ...s.secretFiles.map((f) => f.secret)]))].sort();
}

export const volumesOf = (d: ApplicationDefinition) => [...new Set(d.services.flatMap((s) => s.volumes.map((v) => v.name)))];

/** Splits an image name; Docker Hub's short names stay as people write them. */
export function parseImage(image: string): { registry: string; repository: string; tag: string | null; digest: string | null } {
  const [ref, digest = null] = image.split("@") as [string, string?];
  const slash = ref.indexOf("/");
  const first = slash > 0 ? ref.slice(0, slash) : "";
  const hasRegistry = /[.:]/.test(first) || first === "localhost";
  const path = hasRegistry ? ref.slice(slash + 1) : ref;
  const colon = path.lastIndexOf(":");
  const repository = colon > 0 ? path.slice(0, colon) : path;
  return { registry: hasRegistry ? first : "docker.io", repository: hasRegistry || repository.includes("/") ? repository : `library/${repository}`, tag: colon > 0 ? path.slice(colon + 1) : digest ? null : "latest", digest };
}

/** The image pinned to what a tag meant when it was looked up. */
export function pinnedImage(image: string, digest: string): string {
  const { registry, repository } = parseImage(image);
  return `${registry}/${repository}@${digest}`;
}

// ---- state ------------------------------------------------------------------------

/** "waiting": somebody on the platform's side has to agree first. */
export type ApplicationStatus = "unknown" | "waiting" | "stopped" | "deploying" | "starting" | "running" | "unhealthy" | "stopping" | "failed";

export interface ServiceState {
  name: string;
  /** Docker's word for it: created, running, paused, restarting, exited, dead; "missing" without a container. */
  state: "missing" | "created" | "running" | "paused" | "restarting" | "exited" | "dead";
  health: "starting" | "healthy" | "unhealthy" | null;
  exitCode: number | null;
  outOfMemory: boolean;
  startedAt: number | null;
  restarts: number;
}

/**
 * One status for the whole application: its worst service, and that service's name. A service that ended on its own
 * with code 0 did its job (a migration, for example) and doesn't count while another one runs.
 */
export function applicationStatus(services: ServiceState[], desiredRunning: boolean): { status: ApplicationStatus; service: string | null; detail: string | null } {
  if (!services.length) return { status: "stopped", service: null, detail: null };
  const live = services.filter((s) => s.state === "running" || s.state === "restarting" || s.state === "paused");
  if (!desiredRunning) return live.length ? { status: "running", service: null, detail: null } : { status: "stopped", service: null, detail: null };
  const why = (s: ServiceState) => (s.outOfMemory ? "Memory limit reached" : s.exitCode === null ? "Not running" : `Exited with code ${s.exitCode}`);
  const failed = services.find((s) => s.state === "dead" || s.state === "missing" || (s.state === "exited" && (s.exitCode !== 0 || !live.length)) || (s.state === "restarting" && s.restarts >= 3));
  if (failed) return { status: "failed", service: failed.name, detail: why(failed) };
  const unhealthy = services.find((s) => s.health === "unhealthy" && s.state === "running");
  if (unhealthy) return { status: "unhealthy", service: unhealthy.name, detail: "The health check fails" };
  const starting = services.find((s) => s.state === "created" || s.state === "restarting" || s.state === "paused" || s.health === "starting");
  if (starting) return { status: "starting", service: starting.name, detail: starting.state === "restarting" ? why(starting) : null };
  return { status: "running", service: null, detail: null };
}

// ---- capabilities -------------------------------------------------------------------

/** What an application can do; the dashboard shows only what is in here. */
export interface ApplicationCapabilities {
  web: boolean;
  network: boolean;
  tunnel: boolean;
  storage: boolean;
  /** More than one service. */
  services: boolean;
  updates: boolean;
  limits: boolean;
  connect: boolean;
  /** It can be started, stopped and restarted. */
  control: boolean;
  logs: boolean;
  metrics: boolean;
  /** Its settings can be changed after it was created. */
  configure: boolean;
  backups: boolean;
  /** Stored values can be looked up again. */
  reveal: boolean;
  /** Earlier versions of the images can be brought back on request. */
  rollback: boolean;
  /** Whether it starts with the computer can be chosen. */
  autoStart: boolean;
  backupCreate: boolean;
  backupRestore: boolean;
  backupDelete: boolean;
}

export function applicationCapabilities(d: ApplicationDefinition, o: { limits: boolean; connect: boolean }): ApplicationCapabilities {
  const ports = d.services.flatMap((s) => s.ports);
  return {
    web: ports.some((p) => p.web && p.protocol === "tcp" && p.exposure !== "internal"),
    network: ports.length > 0,
    tunnel: ports.some((p) => p.exposure !== "internal"),
    storage: volumesOf(d).length > 0,
    services: d.services.length > 1,
    updates: d.services.some((s) => parseImage(s.image).tag !== null && parseImage(s.image).digest === null),
    limits: o.limits,
    connect: o.connect,
    control: true,
    logs: true,
    metrics: true,
    configure: true,
    backups: volumesOf(d).length > 0,
    reveal: true,
    rollback: false,
    autoStart: true,
    backupCreate: true,
    backupRestore: true,
    backupDelete: true,
  };
}

// ---- places -----------------------------------------------------------------------------

/** `host` of applications on this computer. */
export const LOCAL_HOST = "local";

/** One address under which a platform makes a port of an application reachable. */
export interface ApplicationEndpoint {
  name: string;
  protocol: AppPortProtocol;
  host: string | null;
  port: number;
  url: string | null;
  open: boolean;
  message: string | null;
  scope: "private" | "network" | "public";
}

export interface HostQuota { used: number | null; limit: number | null }

/** A connected platform. Never holds its credential. */
export interface ApplicationHostInfo {
  id: string;
  kind: string;
  /** The kind in words. */
  provider: string;
  name: string;
  url: string;
  paused: boolean;
  connected: boolean;
  problem: string | null;
  hint: string | null;
  lastSeenAt: number | null;
  version: string | null;
  apiVersion: string | null;
  features: string[];
  quota: { workloads: HostQuota | null; memoryBytes: HostQuota | null; cpuPercent: HostQuota | null } | null;
  credentialExpiresAt: number | null;
  customCa: boolean;
  /** Applications of CraftPanel that run there. */
  applications: number;
}

/** As much of a platform as everybody sees who sees applications. */
export type ApplicationHostRef = Pick<ApplicationHostInfo, "id" | "provider" | "name" | "paused" | "connected" | "problem" | "hint" | "features">;

/** A version of the images that a platform remembers. */
export interface HostVersionInfo { id: string; until: number; images: Record<string, string> }
/** Why a definition can't run on a platform. */
export interface HostIssue { message: string; hint?: string }

export interface ApplicationHostNode { id: string; name: string; online: boolean; architecture: string | null; problem: string | null; memoryFreeBytes: number | null }

const hostUrl = z.string().trim().min(1).max(500);
const hostCredential = z.string().trim().min(1).max(8192).regex(/^[\x21-\x7e]+$/, "The credential must be one line without spaces");
const hostCa = z.string().max(64 * 1024).regex(/^\s*-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/, "Paste the certificate in PEM format").nullable();
export const applicationHostSchema = z.strictObject({ kind: z.string().min(1).max(40), name: oneLine(48).trim().min(1), url: hostUrl, credential: hostCredential, ca: hostCa.default(null) });
export const applicationHostUpdateSchema = z.strictObject({ name: oneLine(48).trim().min(1).optional(), url: hostUrl.optional(), credential: hostCredential.optional(), ca: hostCa.optional(), paused: z.boolean().optional() });
export type ApplicationHostInput = z.output<typeof applicationHostSchema>;
export type ApplicationHostUpdate = z.output<typeof applicationHostUpdateSchema>;

// ---- API ------------------------------------------------------------------------------

const secretValues = z.record(z.string().regex(SECRET_NAME), text(32_768).min(1));

export const applicationCreateSchema = z.strictObject({
  name: oneLine(48).trim().min(1),
  description: text(500).default(""),
  source: z.enum(["image", "compose", "blueprint"]),
  blueprint: z.string().max(64).nullable().default(null),
  definition: applicationDefinitionSchema,
  secrets: secretValues.default({}),
  autoStart: z.boolean().default(true),
  /** Where it runs: this computer, or a connected platform and one of its nodes (null: the platform chooses). */
  host: z.string().max(64).default(LOCAL_HOST),
  node: z.string().max(200).nullable().default(null),
});
/** `secrets` holds only new values; those left out stay as they are. */
export const applicationUpdateSchema = z.strictObject({
  name: oneLine(48).trim().min(1).optional(),
  description: text(500).optional(),
  autoStart: z.boolean().optional(),
  definition: applicationDefinitionSchema.optional(),
  secrets: secretValues.optional(),
});
export const composeImportSchema = z.strictObject({ text: z.string().min(1).max(128 * 1024) });
export const imageLookupSchema = z.strictObject({ image: imageSchema, host: z.string().max(64).default(LOCAL_HOST) });
export const hostCheckSchema = z.strictObject({ definition: applicationDefinitionSchema });
export const registrySchema = z.strictObject({
  host: z.string().trim().toLowerCase().regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/, "Enter the registry's host, for example ghcr.io").max(255),
  username: oneLine(255).min(1),
  token: text(8192).min(1),
});
export const applicationTunnelSchema = z.strictObject({
  port: z.string().regex(/^(tcp|udp):\d{1,5}$/),
  provider: z.enum(["vps", "upnp", "manual"]),
  enabled: z.boolean(),
  publicPort: z.number().int().min(1).max(65535).optional(),
  address: oneLine(253).trim().optional(),
});

export type ApplicationCreateInput = z.output<typeof applicationCreateSchema>;
export type ApplicationUpdateInput = z.output<typeof applicationUpdateSchema>;

export interface ApplicationSummary {
  id: string;
  name: string;
  description: string;
  source: "image" | "compose" | "blueprint";
  blueprint: string | null;
  status: ApplicationStatus;
  /** Which service causes the status and why. */
  statusService: string | null;
  statusDetail: string | null;
  images: string[];
  ports: (ApplicationPort & { service: string })[];
  updateAvailable: boolean;
  createdAt: number;
  /** The platform it runs on; null on this computer. */
  host: { id: string; name: string; node: string | null } | null;
  /** Where its ports answer, as the platform says; empty on this computer, where `ports` tells it. */
  endpoints: ApplicationEndpoint[];
}

/** One line of the connection card; a `secret` is shown on request. */
export interface ApplicationConnection { label: string; value: string | null; secret: string | null }

export interface ApplicationDetail extends ApplicationSummary {
  definition: ApplicationDefinition;
  capabilities: ApplicationCapabilities;
  services: ServiceState[];
  /** Names of the stored values, never the values. */
  secrets: string[];
  autoStart: boolean;
  desiredRunning: boolean;
  lastError: string | null;
  revision: { number: number; createdAt: number } | null;
  updatesCheckedAt: number | null;
  /** How another program, such as a plugin, connects; from the blueprint. */
  connection: ApplicationConnection[];
  /** A change that the platform hasn't applied yet. */
  pending: { kind: "create" | "configure" | "update"; approval: boolean; since: number } | null;
  /** Somebody changed it at the platform itself, so its settings there may differ from these. */
  drifted: boolean;
}

export interface ApplicationRevisionInfo {
  id: string;
  number: number;
  reason: "create" | "configure" | "update" | "restore" | "rollback";
  state: "deploying" | "active" | "replaced" | "failed";
  images: Record<string, string>;
  error: string | null;
  actor: string | null;
  createdAt: number;
}

export interface ApplicationBackupInfo {
  id: string;
  applicationId: string;
  applicationName?: string;
  filename: string;
  size: number;
  /** "platform": made and kept by the platform, for `reason`; it can't be downloaded. */
  kind: "manual" | "scheduled" | "pre-update" | "pre-restore" | "pre-delete" | "craftpanel" | "platform";
  reason?: string;
  status: "running" | "completed" | "failed";
  error: string | null;
  createdAt: number;
}

export interface ApplicationLogLine {
  /** Increases within one subscription. */
  seq: number;
  ts: number;
  service: string;
  stream: "stdout" | "stderr";
  text: string;
}

export interface ApplicationMetrics {
  ts: number;
  /** Percent of one core. */
  cpuPercent: number | null;
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
  /** Bytes per second. */
  rxPerSecond: number | null;
  txPerSecond: number | null;
}

export interface ApplicationMetricBucket {
  ts: number;
  cpuAvg: number | null;
  cpuMax: number | null;
  memoryAvg: number | null;
  memoryMax: number | null;
  /** Bytes per second. */
  rxAvg: number;
  txAvg: number;
}
export type ApplicationMetricHistory =
  | { range: "1h"; samples: ApplicationMetrics[] }
  | { range: Exclude<MetricRange, "1h">; resolutionMs: number; buckets: ApplicationMetricBucket[] };

export interface RegistryInfo { id: string; host: string; username: string; createdAt: number }

/** Whether applications can run here, and if not, what to do. */
export interface ApplicationsState {
  enabled: boolean;
  engine: {
    connected: boolean;
    version: string | null;
    architecture: string | null;
    limits: boolean;
    /** Host folders the administrator allows. */
    hostFolders: string[];
    problem: string | null;
    hint: string | null;
  };
  /** Connected platforms; without any, everything runs on this computer and nothing asks where. */
  hosts: ApplicationHostRef[];
}

export interface ComposeProblem { line: number | null; message: string; hint?: string }
/** What reading a Compose file gave. */
export interface ComposeImport {
  name: string | null;
  /** null while there are problems. */
  definition: ApplicationDefinition | null;
  /** Values the file expects from outside; to be entered and stored as secrets. */
  needs: string[];
  problems: ComposeProblem[];
  /** What CraftPanel does differently from the file. */
  notes: string[];
}

/** What an image says about itself, to fill in the form. */
export interface ImageInfo {
  image: string;
  digest: string | null;
  ports: { container: number; protocol: AppPortProtocol }[];
  volumes: string[];
  env: Record<string, string>;
  user: string | null;
  size: number;
}

export interface ApplicationTunnelInfo {
  port: string;
  /** Port on the own relay server. */
  publicPort: number | null;
  provider: "vps" | "upnp" | "manual";
  state: "off" | "starting" | "online" | "error";
  address: string | null;
  message: string | null;
  hint: string | null;
}
