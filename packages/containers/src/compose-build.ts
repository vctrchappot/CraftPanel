import path from "node:path";
import { applicationDefinitionSchema, DEFAULT_APP_MEMORY_MB, DEFAULT_APP_PROCESSES, parseImage, resolveValue } from "@craftpanel/shared";
import { assertId, EngineError, LABEL, projectName, volumeName, type DeployRequest } from "./engine";

const PINNED = /^[a-z0-9][a-z0-9._:/-]{0,300}@sha256:[a-f0-9]{64}$/;

/** Whether `folder` is one of the allowed folders or inside one. */
export function isAllowedFolder(folder: string, allowed: string[]): boolean {
  const clean = path.posix.normalize(folder).replace(/(.)\/+$/, "$1");
  return allowed.some((a) => {
    const root = path.posix.normalize(a).replace(/(.)\/+$/, "$1");
    return root !== "/" && (clean === root || clean.startsWith(root + "/"));
  });
}

/** Checks a request from outside; everything the deployment is built from has passed here. */
export function checkRequest(id: string, request: DeployRequest, hostFolders: string[]): DeployRequest {
  assertId(id);
  const parsed = applicationDefinitionSchema.safeParse(request?.definition);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new EngineError("not_allowed", `${issue.path.join(".")}: ${issue.message}`);
  }
  const definition = parsed.data;
  for (const s of definition.services) {
    const pinned = Object.hasOwn(request.images, s.image) ? request.images[s.image] : undefined;
    if (typeof pinned !== "string" || !PINNED.test(pinned)) throw new EngineError("bad_request", `The image ${s.image} is not pinned to a digest`);
    const want = parseImage(s.image);
    const got = parseImage(pinned);
    if (want.registry !== got.registry || want.repository !== got.repository) throw new EngineError("not_allowed", `${pinned} is not a version of ${s.image}`);
    for (const f of s.hostFolders)
      if (!isAllowedFolder(f.source, hostFolders))
        throw new EngineError("not_allowed", `The folder ${f.source} is not allowed for applications`, "The administrator of this computer allows folders in /etc/craftpanel/containers.env (CRAFTPANEL_CONTAINERS_HOST_FOLDERS).");
    for (const v of s.volumes) {
      const generation = Object.hasOwn(request.volumes, v.name) ? request.volumes[v.name] : undefined;
      if (!Number.isSafeInteger(generation) || generation! < 1) throw new EngineError("bad_request", `The volume ${v.name} has no generation`);
    }
  }
  for (const v of Object.values(request.secrets ?? {})) if (typeof v !== "string" || v.includes("\0")) throw new EngineError("bad_request", "Invalid value");
  return { definition, images: request.images, volumes: request.volumes, secrets: request.secrets ?? {}, autoStart: request.autoStart === true, recreate: request.recreate === true };
}

/** Compose replaces `$NAME` in every text of its file; nothing here is meant that way. */
function escape<T>(v: T): T {
  if (typeof v === "string") return v.replace(/\$/g, () => "$$") as T;
  if (Array.isArray(v)) return v.map(escape) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, escape(x)])) as T;
  return v;
}

/**
 * The Compose file (as JSON) for a checked request, and the environment that hands over the secret files. Safe defaults
 * are written here and have no counterpart in the definition, so no caller can leave them out.
 */
export function buildCompose(id: string, instance: string, request: DeployRequest): { file: string; env: Record<string, string> } {
  const { definition, secrets } = request;
  const labels = { [LABEL.application]: id, [LABEL.instance]: instance };
  const env: Record<string, string> = {};
  const files = [...new Set(definition.services.flatMap((s) => s.secretFiles.map((f) => f.secret)))];
  files.forEach((name, i) => (env[`CP_SECRET_${i}`] = resolveValue(`\${${name}}`, secrets)));
  const volumes = [...new Set(definition.services.flatMap((s) => s.volumes.map((v) => v.name)))];

  const services = Object.fromEntries(definition.services.map((s) => {
    const memory = s.memoryMb ?? DEFAULT_APP_MEMORY_MB;
    const processes = s.processes ?? DEFAULT_APP_PROCESSES;
    return [s.name, {
      image: request.images[s.image],
      labels,
      ...(s.command ? { command: s.command } : {}),
      ...(s.entrypoint ? { entrypoint: s.entrypoint } : {}),
      ...(s.user ? { user: s.user } : {}),
      ...(s.workingDir ? { working_dir: s.workingDir } : {}),
      environment: Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, resolveValue(v, secrets)])),
      ...(s.secretFiles.length ? { secrets: s.secretFiles.map((f) => ({ source: `s${files.indexOf(f.secret)}`, target: `/run/secrets/${f.file}` })) } : {}),
      ports: s.ports.filter((p) => p.exposure !== "internal" && p.host !== null).map((p) => ({
        target: p.container, published: String(p.host), protocol: p.protocol, mode: "host", ...(p.exposure === "local" ? { host_ip: "127.0.0.1" } : {}),
      })),
      volumes: [
        ...s.volumes.map((v) => ({ type: "volume", source: v.name, target: v.path, read_only: v.readOnly })),
        ...s.hostFolders.map((v) => ({ type: "bind", source: v.source, target: v.path, read_only: v.readOnly, bind: { create_host_path: false } })),
      ],
      ...(s.tmpfs.length ? { tmpfs: s.tmpfs } : {}),
      depends_on: Object.fromEntries(s.dependsOn.map((d) => [d.service, { condition: { started: "service_started", healthy: "service_healthy", completed: "service_completed_successfully" }[d.condition] }])),
      ...(s.healthcheck === "none" ? { healthcheck: { disable: true } } : s.healthcheck ? { healthcheck: {
        test: ["NONE", "CMD", "CMD-SHELL"].includes(s.healthcheck.test[0]!) ? s.healthcheck.test : ["CMD", ...s.healthcheck.test],
        interval: `${s.healthcheck.interval}s`, timeout: `${s.healthcheck.timeout}s`, retries: s.healthcheck.retries, start_period: `${s.healthcheck.startPeriod}s`,
      } } : {}),
      // Swap would let a container past its memory limit.
      ...(memory ? { mem_limit: `${memory}m`, memswap_limit: `${memory}m` } : {}),
      ...(s.cpuPercent ? { cpus: s.cpuPercent / 100 } : {}),
      ...(processes ? { pids_limit: processes } : {}),
      ...(s.shmMb ? { shm_size: `${s.shmMb}m` } : {}),
      // Raw packets let a container impersonate its neighbours.
      cap_drop: s.capDrop.includes("ALL") ? ["ALL"] : [...new Set(["NET_RAW", "MKNOD", ...s.capDrop])],
      ...(s.capAdd.length ? { cap_add: s.capAdd } : {}),
      security_opt: ["no-new-privileges:true"],
      read_only: s.readOnlyRoot,
      init: s.init,
      ...(s.stopSignal ? { stop_signal: s.stopSignal } : {}),
      stop_grace_period: `${s.stopGraceSeconds}s`,
      restart: request.autoStart ? "unless-stopped" : "on-failure:5",
      logging: { driver: "local", options: { "max-size": "10m", "max-file": "3" } },
    }];
  }));

  const file = {
    name: projectName(id),
    services,
    networks: { default: { labels } },
    // Created beforehand with CraftPanel's labels, so Compose never makes or deletes one.
    volumes: Object.fromEntries(volumes.map((v) => [v, { name: volumeName(id, v, request.volumes[v]!), external: true }])),
    secrets: Object.fromEntries(files.map((_, i) => [`s${i}`, { environment: `CP_SECRET_${i}` }])),
  };
  return { file: JSON.stringify(escape(file)), env };
}

