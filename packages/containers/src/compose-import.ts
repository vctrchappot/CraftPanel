import { isMap, isScalar, LineCounter, parseDocument, type Document } from "yaml";
import {
  applicationDefinitionSchema, DEFAULT_CONTAINER_CAPABILITIES, EXTRA_CONTAINER_CAPABILITIES, literalValue, SECRET_NAME,
  type ApplicationDefinition, type ApplicationDefinitionInput,
} from "@craftpanel/shared";

export interface ComposeProblem { line: number | null; message: string; hint?: string }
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

type Path = (string | number)[];
type ServiceInput = ApplicationDefinitionInput["services"][number];
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Keys that would reach beyond the container, with what to say about them. Everything unknown is refused too. */
const REFUSED: Record<string, string> = {
  privileged: "Privileged containers have full control over this computer",
  network_mode: "Every application has a network of its own",
  pid: "Sharing the computer's processes is not allowed",
  ipc: "Sharing the computer's memory segments is not allowed",
  uts: "Sharing the computer's host name is not allowed",
  userns_mode: "Leaving Docker's user namespace is not allowed",
  cgroup: "Changing the control group is not allowed",
  cgroup_parent: "Changing the control group is not allowed",
  devices: "Access to devices is not allowed",
  device_cgroup_rules: "Access to devices is not allowed",
  gpus: "Access to devices is not allowed",
  use_api_socket: "Access to Docker itself is not allowed",
  provider: "Providers run programs on this computer",
  build: "CraftPanel runs finished images and doesn't build them",
  extends: "Other files can't be included",
  env_file: "Other files can't be included",
  volumes_from: "Folders of other containers can't be used",
  sysctls: "Changing kernel settings is not allowed",
  runtime: "Choosing another runtime is not allowed",
  configs: "Config files are not supported",
  external_links: "Other applications can't be linked",
  extra_hosts: "Additional host names are not supported",
  post_start: "Commands after the start are not supported",
  pre_stop: "Commands before the stop are not supported",
};
const REFUSED_HINT: Record<string, string> = {
  build: "Publish the image to a registry and enter its name under image.",
  env_file: "Write the variables under environment.",
  extends: "Copy the settings into this file.",
  network_mode: "Publish the ports it needs under ports.",
  configs: "Put the file into a volume, or pass the settings as environment variables.",
};
/** Harmless keys without an effect here. */
const IGNORED: Record<string, string> = {
  container_name: "Container names are chosen by CraftPanel.",
  hostname: "Host names are not taken over; services reach each other by their service name.",
  labels: "Labels are not taken over.",
  logging: "Logs are kept by CraftPanel, up to 30 MB per service.",
  networks: "All services share one private network.",
  tty: "Terminals are not used.",
  stdin_open: "Terminals are not used.",
  restart: "Restarting is a setting of the application (start automatically).",
  pull_policy: "Images change only when you update the application.",
  ulimits: "The file's ulimits are not taken over; Docker's defaults apply.",
  annotations: "Annotations are not taken over.",
};

export function importCompose(text: string): ComposeImport {
  const problems: ComposeProblem[] = [];
  const notes = new Set<string>();
  const needs = new Set<string>();
  const lines = new LineCounter();
  const fail = (): ComposeImport => ({ name: null, definition: null, needs: [], problems, notes: [] });
  let doc: Document;
  let root: unknown;
  try {
    doc = parseDocument(text, { lineCounter: lines, merge: true, uniqueKeys: true, prettyErrors: false, schema: "core" });
    if (doc.errors.length) {
      for (const e of doc.errors.slice(0, 5)) problems.push({ line: lines.linePos(e.pos[0]).line || null, message: `This is not valid YAML: ${e.message}` });
      return fail();
    }
    root = doc.toJS({ maxAliasCount: 50 });
  } catch (err) {
    problems.push({ line: null, message: `This file can't be read: ${(err as Error).message}` });
    return fail();
  }

  const lineOf = (path: Path): number | null => {
    for (let n = path.length; n > 0; n--) {
      const parent = n > 1 ? doc.getIn(path.slice(0, n - 1), true) : doc.contents;
      const pair = isMap(parent) ? parent.items.find((i) => isScalar(i.key) && String(i.key.value) === String(path[n - 1])) : null;
      const range = (pair && isScalar(pair.key) ? pair.key.range : null) ?? (doc.getIn(path.slice(0, n), true) as { range?: [number, number, number] } | undefined)?.range;
      if (range) return lines.linePos(range[0]).line;
    }
    return null;
  };
  const problem = (path: Path, message: string, hint?: string) => void problems.push({ line: lineOf(path), message, ...(hint ? { hint } : {}) });

  /** Compose's variables. `secrets`: a variable without a default becomes a stored value; elsewhere it is a problem. */
  const interpolate = (v: string, path: Path, secrets: boolean): string =>
    v.replace(/\$(?:\$|\{([^{}]*)\}|([A-Za-z_][A-Za-z0-9_]*))|\$/g, (all, braced?: string, bare?: string) => {
      const plain = (s: string) => (secrets ? literalValue(s) : s);
      if (all === "$$") return plain("$");
      const m = bare ? [bare, bare, "", ""] : /^([A-Za-z_][A-Za-z0-9_]*)(:?[-?])?([^]*)$/.exec(braced ?? "");
      if (!m || !SECRET_NAME.test(m[1]!) || (!m[2] && m[3])) {
        problem(path, `"${all}" can't be understood`, "Use ${NAME} or ${NAME:-default}, and $$ for a dollar sign.");
        return "";
      }
      if (m[2]?.endsWith("-")) return plain(m[3]!);
      if (secrets) {
        needs.add(m[1]!);
        return `\${${m[1]}}`;
      }
      problem(path, `The value of ${m[1]} is missing`, "Replace the variable with its value.");
      return "";
    });
  const str = (v: unknown, path: Path): string | null => {
    if (typeof v === "string") return interpolate(v, path, false);
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    if (v !== null && v !== undefined) problem(path, "A text is expected here");
    return null;
  };
  const num = (v: unknown, path: Path): number | null => {
    const s = str(v, path);
    const n = s === null || !s.trim() ? NaN : Number(s);
    if (Number.isFinite(n)) return n;
    problem(path, "A number is expected here");
    return null;
  };
  const bool = (v: unknown, path: Path) => {
    const s = str(v, path);
    if (s !== "true" && s !== "false") problem(path, "true or false is expected here");
    return s === "true";
  };
  const list = (v: unknown, path: Path): unknown[] => {
    if (v === null || v === undefined) return [];
    if (Array.isArray(v)) return v;
    if (typeof v === "string") return [v];
    problem(path, "A list is expected here");
    return [];
  };
  const words = (v: unknown, path: Path): string[] | null => {
    if (v === null || v === undefined) return null;
    if (Array.isArray(v)) return v.map((x, i) => str(x, [...path, i]) ?? "");
    const s = str(v, path);
    const out = s === null ? null : splitWords(s);
    if (s !== null && !out) problem(path, "A quotation mark is not closed");
    return out;
  };
  const megabytes = (v: unknown, path: Path): number | null => {
    const m = /^\s*(\d+(?:\.\d+)?)\s*([bkmgt]?)i?b?\s*$/i.exec(str(v, path) ?? "");
    if (!m) { problem(path, "A size such as 512m or 1g is expected here"); return null; }
    const bytes = Number(m[1]) * 1024 ** ["", "k", "m", "g", "t"].indexOf(m[2]!.toLowerCase().replace("b", ""));
    return bytes ? Math.max(16, Math.ceil(bytes / 1024 ** 2)) : 0;
  };
  const secondsOf = (v: unknown, path: Path, min = 1): number | undefined => {
    const s = (str(v, path) ?? "").trim();
    const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/.exec(s);
    if (!s || !m) { problem(path, "A duration such as 30s or 1m30s is expected here"); return undefined; }
    return Math.max(min, Math.ceil(Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) + Number(m[4] ?? 0) / 1000));
  };

  if (!isObj(root) || !isObj(root.services)) {
    problems.push({ line: null, message: "This is not a Compose file: it has no services" });
    return fail();
  }
  for (const key of Object.keys(root)) {
    if (["services", "volumes", "networks", "secrets", "version", "name"].includes(key) || key.startsWith("x-")) continue;
    problem([key], key === "include" ? "Other files can't be included" : key === "configs" ? REFUSED.configs! : `"${key}" is not supported`);
  }
  if (root.networks !== undefined && root.networks !== null) {
    notes.add(IGNORED.networks!);
    for (const [name, n] of Object.entries(isObj(root.networks) ? root.networks : {})) {
      if (isObj(n) && n.external) problem(["networks", name], "Networks of other applications can't be used");
      else if (isObj(n) && (n.driver_opts || (n.driver && n.driver !== "bridge"))) problem(["networks", name], "Only Docker's normal private network is supported");
    }
  }
  const topVolumes = isObj(root.volumes) ? root.volumes : {};
  for (const [name, v] of Object.entries(topVolumes)) {
    if (!isObj(v)) continue;
    // `local` with driver options can point anywhere on the computer.
    if (v.external) problem(["volumes", name], "Volumes from outside this application can't be used");
    for (const key of Object.keys(v)) if (!["name", "labels", "external"].includes(key) && !(key === "driver" && v.driver === "local")) problem(["volumes", name, key], `"${key}" is not allowed for volumes`);
  }
  /** Secret name in the file → name of the stored value. */
  const topSecrets = new Map<string, string>();
  for (const [name, v] of Object.entries(isObj(root.secrets) ? root.secrets : {})) {
    const stored = isObj(v) && typeof v.environment === "string" ? v.environment : name.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase();
    if (!SECRET_NAME.test(stored)) problem(["secrets", name], "This name can't be used for a secret");
    if (isObj(v) && v.file) notes.add(`The secret "${name}" is not read from a file; enter its value here.`);
    topSecrets.set(name, stored);
  }

  const service = (name: string, raw: unknown): ServiceInput | null => {
    const at = (...p: Path): Path => ["services", name, ...p];
    if (!isObj(raw)) { problem(at(), "This service is empty"); return null; }
    if (raw.profiles !== undefined && list(raw.profiles, at("profiles")).length) {
      notes.add(`The service "${name}" belongs to a profile and is left out.`);
      return null;
    }
    const out: ServiceInput = { name: name.toLowerCase().replace(/[^a-z0-9_-]/g, "-"), image: "" };
    const ports: NonNullable<ServiceInput["ports"]> = [];
    const env: Record<string, string> = {};
    if (raw.image === undefined && raw.build === undefined) problem(at(), "The service has no image");

    for (const [key, v] of Object.entries(raw)) {
      const p = at(key);
      if (key.startsWith("x-")) continue;
      if (Object.hasOwn(REFUSED, key)) {
        // Switched off explicitly is what CraftPanel does anyway.
        if (v !== false && v !== null) problem(p, REFUSED[key]!, REFUSED_HINT[key]);
        continue;
      }
      if (Object.hasOwn(IGNORED, key)) {
        if (key !== "restart" || (v !== "always" && v !== "unless-stopped")) notes.add(IGNORED[key]!);
        continue;
      }
      switch (key) {
        case "image": out.image = str(v, p) ?? ""; break;
        case "command": out.command = words(v, p); break;
        case "entrypoint": out.entrypoint = words(v, p); break;
        case "user": out.user = str(v, p); break;
        case "working_dir": out.workingDir = str(v, p); break;
        case "read_only": out.readOnlyRoot = bool(v, p); break;
        case "init": out.init = bool(v, p); break;
        case "stop_signal": out.stopSignal = str(v, p); break;
        case "stop_grace_period": out.stopGraceSeconds = secondsOf(v, p); break;
        case "mem_limit": out.memoryMb = megabytes(v, p); break;
        case "shm_size": out.shmMb = megabytes(v, p); break;
        case "cpus": { const n = num(v, p); out.cpuPercent = n ? Math.max(5, Math.round(n * 100)) : null; break; }
        case "pids_limit": { const n = num(v, p); out.processes = n === null ? null : Math.max(0, n); break; }
        case "tmpfs": out.tmpfs = list(v, p).map((x, i) => (str(x, [...p, i]) ?? "").split(":")[0]!); break;
        case "mem_reservation": case "memswap_limit": case "mem_swappiness": notes.add("Only the memory limit itself is taken over; containers don't use swap."); break;
        case "environment":
          if (Array.isArray(v)) v.forEach((x, i) => {
            const s = typeof x === "string" ? x : "";
            const eq = s.indexOf("=");
            // A name alone means "from the outside".
            env[eq < 0 ? s : s.slice(0, eq)] = interpolate(eq < 0 ? `\${${s}}` : s.slice(eq + 1), [...p, i], true);
          });
          else if (isObj(v)) for (const [k, x] of Object.entries(v)) {
            if (isObj(x) || Array.isArray(x)) problem([...p, k], "A text is expected here");
            else env[k] = interpolate(x === null ? `\${${k}}` : String(x), [...p, k], true);
          }
          else if (v !== null) problem(p, "A list of variables is expected here");
          break;
        case "ports": list(v, p).forEach((x, i) => ports.push(...port(x, [...p, i]))); break;
        case "expose": list(v, p).forEach((x, i) => {
          const m = /^(\d+)(?:\/(tcp|udp))?$/.exec(str(x, [...p, i]) ?? "");
          if (m) ports.push({ container: Number(m[1]), protocol: (m[2] as "tcp") ?? "tcp", host: null, exposure: "internal" });
          else problem([...p, i], "A port such as 8080 is expected here");
        }); break;
        case "volumes": list(v, p).forEach((x, i) => mount(out, x, [...p, i])); break;
        case "secrets": out.secretFiles = list(v, p).flatMap((x, i) => {
          const source = typeof x === "string" ? x : isObj(x) ? String(x.source ?? "") : "";
          const target = isObj(x) && x.target ? String(x.target) : source;
          const secret = topSecrets.get(source);
          if (!secret) { problem([...p, i], `The secret "${source}" is not defined under secrets`); return []; }
          if (target.includes("/") && !target.startsWith("/run/secrets/")) { problem([...p, i], "Secrets are always placed in /run/secrets"); return []; }
          needs.add(secret);
          return [{ secret, file: target.replace("/run/secrets/", "") }];
        }); break;
        case "depends_on": out.dependsOn = Array.isArray(v) ? v.map((x) => ({ service: String(x), condition: "started" as const }))
          : Object.entries(isObj(v) ? v : {}).map(([dep, o]) => {
            const c = isObj(o) ? o.condition : undefined;
            return { service: dep, condition: c === "service_healthy" ? "healthy" as const : c === "service_completed_successfully" ? "completed" as const : "started" as const };
          }); break;
        case "healthcheck": out.healthcheck = health(v, p); break;
        case "cap_add": case "cap_drop": {
          const allowed: readonly string[] = [...DEFAULT_CONTAINER_CAPABILITIES, ...EXTRA_CONTAINER_CAPABILITIES, ...(key === "cap_drop" ? ["ALL"] : [])];
          const caps = list(v, p).flatMap((x, i) => {
            const cap = (str(x, [...p, i]) ?? "").toUpperCase().replace(/^CAP_/, "");
            if (allowed.includes(cap)) return [cap];
            // Dropping what a container never has changes nothing.
            if (key === "cap_add") problem([...p, i], `The capability ${cap} is not allowed`);
            return [];
          });
          if (key === "cap_add") out.capAdd = caps as ServiceInput["capAdd"];
          else out.capDrop = caps as ServiceInput["capDrop"];
          break;
        }
        case "security_opt": list(v, p).forEach((x, i) => { if (!/^no-new-privileges(?:[:=]true)?$/.test(String(x))) problem([...p, i], "Weakening the container's protection is not allowed"); }); break;
        case "deploy": deploy(out, v, p); break;
        case "platform": problem(p, "The image's version for this computer is always used"); break;
        default: problem(p, `"${key}" is not supported`);
      }
    }
    // `expose` and `ports` may name the same port; the published one counts.
    out.ports = ports.filter((a, i) => !ports.some((b, j) => i !== j && a.container === b.container && a.protocol === b.protocol && (b.host !== null) && (a.host === null || j < i)));
    if (out.ports.length < ports.length && ports.filter((x) => x.host !== null).length > out.ports.length) notes.add("A container port can be published once; further entries are left out.");
    out.env = env;
    return out;
  };

  const port = (v: unknown, path: Path): NonNullable<ServiceInput["ports"]> => {
    let host: string | null = null;
    let published: string | null = null;
    let target: string;
    let protocol = "tcp";
    if (isObj(v)) {
      host = v.host_ip === undefined ? null : str(v.host_ip, path);
      published = v.published === undefined ? null : str(v.published, path);
      target = str(v.target, path) ?? "";
      protocol = v.protocol === undefined ? "tcp" : (str(v.protocol, path) ?? "");
    } else {
      const m = /^(?:(?:(\[[0-9a-f:.]+\]|[0-9.]+):)?(\d+(?:-\d+)?)?:)?(\d+(?:-\d+)?)(?:\/(\w+))?$/i.exec(str(v, path) ?? "");
      if (!m) { problem(path, "A port such as 8080:80 is expected here", "Put it in quotation marks."); return []; }
      host = m[1] ?? null; published = m[2] ?? null; target = m[3]!; protocol = m[4] ?? "tcp";
    }
    const range = (s: string) => { const [a, b] = s.split("-").map(Number); return { from: a!, count: (b ?? a!) - a! + 1 }; };
    const inside = range(target);
    const outside = range(published ?? target);
    if (protocol !== "tcp" && protocol !== "udp") { problem(path, `The protocol ${protocol} is not supported`); return []; }
    if (!(inside.count >= 1) || inside.count > 20 || inside.count !== outside.count) { problem(path, "Port ranges need the same length on both sides, at most 20 ports"); return []; }
    if (published === null) notes.add("Ports without a port on this computer get the same number.");
    const exposure = host && /^(127\.|\[?::1\]?$)/.test(host) ? "local" as const : "network" as const;
    if (host && exposure === "network" && !["0.0.0.0", "[::]", "::"].includes(host)) notes.add("Ports bound to one address of this computer are published on all of them.");
    return Array.from({ length: inside.count }, (_, i) => ({ container: inside.from + i, protocol: protocol as "tcp" | "udp", host: outside.from + i, exposure }));
  };

  const mount = (out: ServiceInput, v: unknown, path: Path) => {
    let source: string | null = null;
    let target: string;
    let readOnly = false;
    if (isObj(v)) {
      const type = v.type ?? "volume";
      for (const key of Object.keys(v)) if (!["type", "source", "src", "target", "destination", "dst", "read_only", "readonly", "volume", "bind", "tmpfs", "consistency"].includes(key)) problem(path, `"${key}" is not supported for folders`);
      target = str(v.target ?? v.destination ?? v.dst, path) ?? "";
      if (type === "tmpfs") { (out.tmpfs ??= []).push(target); return; }
      if (type !== "volume" && type !== "bind") { problem(path, `Folders of the type "${String(type)}" are not supported`); return; }
      if (isObj(v.bind) && v.bind.propagation) problem(path, "Mount propagation is not allowed");
      if (isObj(v.volume) && v.volume.subpath) problem(path, "Parts of volumes can't be mounted");
      source = v.source === undefined && v.src === undefined ? null : str(v.source ?? v.src, path);
      readOnly = v.read_only === true || v.readonly === true;
    } else {
      const parts = (str(v, path) ?? "").split(":");
      if (parts.length === 1) target = parts[0]!;
      else {
        source = parts[0]!;
        target = parts[1]!;
        const flags = (parts[2] ?? "").split(",").filter(Boolean);
        readOnly = flags.includes("ro");
        if (parts.length > 3 || flags.some((f) => !["ro", "rw", "z", "Z", "cached", "delegated", "consistent"].includes(f))) problem(path, "These folder options are not allowed");
      }
    }
    target = target.replace(/(.)\/+$/, "$1");
    if (source && /docker\.sock$|^\/(?:var\/)?run(?:\/|$)/.test(source)) { problem(path, "Access to Docker itself is not allowed", "Programs that manage containers can't be hosted here."); return; }
    if (source?.startsWith("/")) { (out.hostFolders ??= []).push({ source, path: target, readOnly }); return; }
    if (source && /^[.~]/.test(source)) {
      const last = source.split("/").pop() ?? "";
      if (/[^.]\.[a-z0-9]{1,5}$/i.test(last)) { problem(path, `The file ${source} doesn't exist here`, "Pass its settings as environment variables, or use an image that contains it."); return; }
      notes.add(`The folder ${source} becomes a new, empty volume.`);
    }
    const name = (source ?? target).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "data";
    (out.volumes ??= []).push({ name, path: target, readOnly });
  };

  const health = (v: unknown, path: Path): ServiceInput["healthcheck"] => {
    if (!isObj(v)) { problem(path, "A health check is expected here"); return null; }
    if (v.disable === true || (Array.isArray(v.test) && v.test[0] === "NONE")) return "none";
    for (const key of Object.keys(v)) if (!["test", "interval", "timeout", "retries", "start_period", "start_interval", "disable"].includes(key)) problem([...path, key], `"${key}" is not supported`);
    if (v.test === undefined) { notes.add("A health check without a test of its own is left to the image."); return null; }
    const test = Array.isArray(v.test) ? (words(v.test, [...path, "test"]) ?? []) : ["CMD-SHELL", str(v.test, [...path, "test"]) ?? ""];
    const part = (key: string, min = 1) => (v[key] === undefined ? undefined : secondsOf(v[key], [...path, key], min));
    return { test, interval: part("interval"), timeout: part("timeout"), startPeriod: part("start_period", 0), retries: v.retries === undefined ? undefined : (num(v.retries, [...path, "retries"]) ?? undefined) };
  };

  const deploy = (out: ServiceInput, v: unknown, path: Path) => {
    if (!isObj(v)) return;
    for (const [key, x] of Object.entries(v)) {
      if (key === "resources" && isObj(x)) {
        const l = isObj(x.limits) ? x.limits : {};
        if (l.memory !== undefined) out.memoryMb = megabytes(l.memory, [...path, "resources", "limits", "memory"]);
        if (l.cpus !== undefined) { const n = num(l.cpus, [...path, "resources", "limits", "cpus"]); out.cpuPercent = n ? Math.max(5, Math.round(n * 100)) : null; }
        if (l.pids !== undefined) out.processes = num(l.pids, [...path, "resources", "limits", "pids"]);
        if (isObj(x.reservations) && x.reservations.devices) problem([...path, "resources", "reservations", "devices"], REFUSED.devices!);
        else if (x.reservations) notes.add("Reserved resources are not taken over, only limits.");
      } else if (key === "replicas" && Number(x) !== 1) problem([...path, key], "A service runs once");
      else if (key !== "replicas") notes.add(`"deploy.${key}" has no effect here.`);
    }
  };

  const services = Object.entries(root.services).flatMap(([name, raw]) => service(name, raw) ?? []);
  let definition: ApplicationDefinition | null = null;
  if (!problems.length) {
    const parsed = applicationDefinitionSchema.safeParse({ services });
    if (parsed.success) definition = parsed.data;
    else for (const i of parsed.error.issues.slice(0, 10)) {
      const [, index, ...rest] = i.path as [string, number, ...Path];
      const s = services[index];
      problems.push({ line: s ? lineOf(["services", s.name]) : null, message: `${s ? `${s.name}: ` : ""}${rest.length ? `${rest.join(".")}: ` : ""}${i.message}` });
    }
  }
  return { name: typeof root.name === "string" ? root.name.slice(0, 48) : null, definition, needs: [...needs].sort(), problems, notes: [...notes] };
}

/** Splits a command line at spaces like a shell does, with quotation marks and backslashes; null when a quote stays open. */
export function splitWords(s: string): string[] | null {
  const out: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && /["\\]/.test(s[i + 1] ?? "")) word += s[++i]!;
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ""; }
    else if (c === "\\" && i + 1 < s.length) word = (word ?? "") + s[++i]!;
    else if (/\s/.test(c)) { if (word !== null) out.push(word); word = null; }
    else word = (word ?? "") + c;
  }
  if (quote) return null;
  if (word !== null) out.push(word);
  return out;
}
