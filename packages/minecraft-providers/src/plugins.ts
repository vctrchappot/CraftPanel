import crypto from "node:crypto";
import type { AddonKind, PluginInfo } from "@craftpanel/shared";
import { childOf, readZipEntry, safePath, type FileRef, type SafePath } from "@craftpanel/backup";
import { download, fetchJson, USER_AGENT } from "./download";

const MODRINTH = "https://api.modrinth.com/v2";

/** Minimal YAML reader for the flat structure of plugin.yml / paper-plugin.yml. */
export function parsePluginYaml(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^([A-Za-z0-9_-]+):(.*)$/.exec(line);
    if (!m) continue;
    const [, key, rest] = m;
    const v = withoutComment(rest);
    if (v === "" || v === "|" || v === ">") {
      // Block list ("- a") or nested map; collect list items only.
      const items: string[] = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        const li = lines[++i].trim();
        if (li.startsWith("-") && li.length > 1) items.push(unquote(li.slice(1).trim()));
      }
      out[key] = items.length ? items : v === "" ? null : "";
    } else if (v.startsWith("[")) {
      out[key] = v
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((s) => unquote(s.trim()))
        .filter(Boolean);
    } else out[key] = unquote(v);
  }
  return out;
}

/** Drops a trailing ` # comment`. No regex: add-ons bring these texts, and long runs of spaces make `\s+#` quadratic. */
function withoutComment(value: string): string {
  for (let at = value.indexOf("#"); at > 0; at = value.indexOf("#", at + 1)) if (value[at - 1] === " " || value[at - 1] === "\t") return value.slice(0, at).trim();
  return value.trim();
}

function unquote(s: string): string {
  return s.replace(/^(['"])(.*)\1$/, "$2");
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : []);

export type AddonMeta = Omit<PluginInfo, "missingDependencies" | "duplicateOf" | "projectId" | "source"> & { provides: string[] };

/** Larger jars are listed without being read: a plugin may write any amount of data under a jar's name. */
const MAX_JAR_BYTES = 512 * 1024 * 1024;

async function jarFile(file: FileRef): Promise<{ sha1: string; size: number; base: string }> {
  const at = safePath(file);
  const { size } = await at.dir.stat(at.rel);
  if (size > MAX_JAR_BYTES) throw new Error(`${at.rel} is too large for an add-on`);
  return { sha1: await at.dir.hashFile(at.rel, "sha1"), size, base: at.rel.slice(at.rel.lastIndexOf("/") + 1) };
}

export async function inspectPluginJar(file: FileRef): Promise<AddonMeta> {
  const { sha1, size, base } = await jarFile(file);
  let meta: Record<string, unknown> = {};
  try {
    const yml = (await readZipEntry(file, "paper-plugin.yml")) ?? (await readZipEntry(file, "plugin.yml"));
    if (yml) meta = parsePluginYaml(yml.toString("utf8"));
  } catch {
    /* not a valid jar */
  }
  return {
    file: base,
    enabled: base.endsWith(".jar"),
    name: (meta.name as string) ?? null,
    version: meta.version != null ? String(meta.version) : null,
    description: (meta.description as string) ?? null,
    authors: [...asList(meta.author), ...asList(meta.authors)],
    apiVersion: meta["api-version"] != null ? String(meta["api-version"]) : null,
    depend: asList(meta.depend),
    softDepend: asList(meta.softdepend),
    main: (meta.main as string) ?? null,
    provides: asList(meta.provides),
    size,
    sha1,
  };
}

/** Dependencies every Fabric server provides itself. */
const FABRIC_BUILTINS = new Set(["minecraft", "java", "fabricloader", "fabric-loader"]);

const authorName = (a: unknown) => (typeof a === "string" ? a : a && typeof a === "object" && "name" in a ? String(a.name) : null);
const keysOf = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v) : []);

/** Read a Fabric mod's fabric.mod.json. */
export async function inspectModJar(file: FileRef): Promise<AddonMeta> {
  const { sha1, size, base } = await jarFile(file);
  let meta: Record<string, unknown> = {};
  try {
    const json = await readZipEntry(file, "fabric.mod.json");
    // Some mods have raw line breaks inside strings, which JSON.parse rejects.
    if (json) meta = JSON.parse(json.toString("utf8").replace(/[\r\n\t]+/g, " "));
  } catch {
    /* not a Fabric mod */
  }
  const id = typeof meta.id === "string" ? meta.id : null;
  return {
    file: base,
    enabled: base.endsWith(".jar"),
    name: typeof meta.name === "string" ? meta.name : id,
    version: meta.version != null ? String(meta.version) : null,
    description: typeof meta.description === "string" ? meta.description : null,
    authors: (Array.isArray(meta.authors) ? meta.authors : []).map(authorName).filter((a): a is string => !!a),
    apiVersion: null,
    depend: keysOf(meta.depends).filter((d) => !FABRIC_BUILTINS.has(d)),
    softDepend: [...keysOf(meta.recommends), ...keysOf(meta.suggests)],
    main: id,
    provides: [...(id ? [id] : []), ...asList(meta.provides)],
    size,
    sha1,
  };
}

/** Dependencies every NeoForge server provides itself. */
const NEOFORGE_BUILTINS = new Set(["minecraft", "neoforge", "forge", "java"]);

/**
 * Minimal reader for META-INF/neoforge.mods.toml: the [[mods]] entries (modId, displayName,
 * version, authors, description) and [[dependencies.<id>]] entries (modId, type).
 */
export function parseModsToml(text: string): { mods: Record<string, string>[]; dependencies: Record<string, string>[] } {
  const mods: Record<string, string>[] = [];
  const dependencies: Record<string, string>[] = [];
  let current: Record<string, string> | null = null;
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    // Many mods keep the template's comments: "[[mods]] #mandatory".
    const table = /^\[\[\s*([A-Za-z0-9_."-]+)\s*\]\]\s*(#.*)?$/.exec(line);
    if (table) {
      current = {};
      if (table[1] === "mods") mods.push(current);
      else if (table[1].startsWith("dependencies")) dependencies.push(current);
      else current = null;
      continue;
    }
    if (line.startsWith("[")) {
      current = null;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=(.*)$/.exec(line);
    if (!kv || !current) continue;
    let value = kv[2].trim();
    if (value.startsWith("'''") || value.startsWith('"""')) {
      // Multi-line string: collect until the closing quotes.
      const q = value.slice(0, 3);
      let body = value.slice(3);
      while (!body.includes(q) && i + 1 < lines.length) body += " " + lines[++i].trim();
      value = body.slice(0, body.indexOf(q));
    } else {
      const quoted = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(value);
      value = quoted ? (quoted[1] ?? quoted[2] ?? "") : withoutComment(value);
    }
    current[kv[1]] = value.trim();
  }
  return { mods, dependencies };
}

/** Read a NeoForge mod's META-INF/neoforge.mods.toml. */
export async function inspectNeoForgeModJar(file: FileRef): Promise<AddonMeta> {
  const { sha1, size, base } = await jarFile(file);
  let toml: ReturnType<typeof parseModsToml> = { mods: [], dependencies: [] };
  try {
    const text = await readZipEntry(file, "META-INF/neoforge.mods.toml");
    if (text) toml = parseModsToml(text.toString("utf8"));
  } catch {
    /* not a NeoForge mod */
  }
  const main = toml.mods[0] ?? {};
  const ids = toml.mods.map((m) => m.modId).filter(Boolean);
  const deps = toml.dependencies.filter((d) => d.modId && !NEOFORGE_BUILTINS.has(d.modId) && !ids.includes(d.modId));
  const required = (d: Record<string, string>) => (d.type ? d.type.toLowerCase() === "required" : d.mandatory === "true");
  return {
    file: base,
    enabled: base.endsWith(".jar"),
    name: main.displayName ?? main.modId ?? null,
    // "${file.jarVersion}" is filled in from the manifest at runtime; it means nothing here.
    version: main.version && !main.version.includes("${") ? main.version : null,
    description: main.description ?? null,
    authors: main.authors ? main.authors.split(/,\s*/).filter(Boolean) : [],
    apiVersion: null,
    depend: [...new Set(deps.filter(required).map((d) => d.modId))],
    softDepend: [...new Set(deps.filter((d) => !required(d)).map((d) => d.modId))],
    main: main.modId ?? null,
    provides: ids,
    size,
    sha1,
  };
}

/** Modrinth loader of a server's mods. */
export type ModLoader = "fabric" | "neoforge" | "velocity";

/** Read a Velocity plugin's velocity-plugin.json (written by Velocity's annotation processor). */
export async function inspectVelocityPluginJar(file: FileRef): Promise<AddonMeta> {
  const { sha1, size, base } = await jarFile(file);
  let meta: Record<string, unknown> = {};
  try {
    const json = await readZipEntry(file, "velocity-plugin.json");
    if (json) meta = JSON.parse(json.toString("utf8"));
  } catch {
    /* not a Velocity plugin */
  }
  const id = typeof meta.id === "string" ? meta.id : null;
  const deps = (Array.isArray(meta.dependencies) ? meta.dependencies : []) as { id?: unknown; optional?: unknown }[];
  const ids = (list: typeof deps) => list.map((d) => d.id).filter((d): d is string => typeof d === "string");
  return {
    file: base,
    enabled: base.endsWith(".jar"),
    name: typeof meta.name === "string" ? meta.name : id,
    version: meta.version != null ? String(meta.version) : null,
    description: typeof meta.description === "string" ? meta.description : null,
    authors: asList(meta.authors),
    apiVersion: null,
    depend: ids(deps.filter((d) => !d.optional)),
    softDepend: ids(deps.filter((d) => d.optional)),
    main: typeof meta.main === "string" ? meta.main : null,
    provides: id ? [id] : [],
    size,
    sha1,
  };
}

export function inspectAddonJar(file: FileRef, kind: AddonKind = "plugins", loader: ModLoader = "fabric"): Promise<AddonMeta> {
  const inspect = kind === "plugins" ? (loader === "velocity" ? inspectVelocityPluginJar : inspectPluginJar) : loader === "neoforge" ? inspectNeoForgeModJar : inspectModJar;
  return inspect(file);
}

export async function listAddonMetas(dir: FileRef, kind: AddonKind = "plugins", loader: ModLoader = "fabric"): Promise<AddonMeta[]> {
  const at = safePath(dir);
  const queue = (await at.dir.entries(at.rel).catch(() => [])).filter((e) => !e.dir && (e.name.endsWith(".jar") || e.name.endsWith(".jar.disabled")));
  const out: AddonMeta[] = [];
  const next = async () => {
    for (let e = queue.shift(); e; e = queue.shift()) {
      const file = e.name;
      const meta = await inspectAddonJar(childOf(at, file), kind, loader).catch((err: NodeJS.ErrnoException): AddonMeta | null =>
        // Gone meanwhile, or not readable: the list still shows what lies in the folder.
        err.code === "ENOENT" ? null : { file, enabled: file.endsWith(".jar"), name: null, version: null, description: null, authors: [], apiVersion: null, depend: [], softDepend: [], main: null, provides: [], size: e.size, sha1: "" });
      if (meta) out.push(meta);
    }
  };
  await Promise.all([next(), next(), next(), next()]);
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

export function baseAddonFile(file: string): string {
  return file.replace(/\.disabled$/i, "");
}

export type AddonCandidate = Pick<PluginInfo, "file" | "name" | "main" | "sha1"> & { provides?: string[] };

/** Whether two addon jars provide the same plugin or mod. */
export function sameAddon(a: AddonCandidate, b: AddonCandidate, _kind: AddonKind = "plugins", loader: ModLoader = "fabric"): boolean {
  if (baseAddonFile(a.file).toLowerCase() === baseAddonFile(b.file).toLowerCase()) return true;
  if (a.sha1 && b.sha1 && a.sha1 === b.sha1) return true;
  if (a.main && b.main && a.main.trim().toLowerCase() === b.main.trim().toLowerCase()) return true;
  if (a.name && b.name && a.name.trim().toLowerCase() === b.name.trim().toLowerCase()) return true;
  if ((loader === "velocity" || loader === "neoforge") && a.provides?.length && b.provides?.length) {
    const aIds = new Set(a.provides.map((id) => id.trim().toLowerCase()).filter(Boolean));
    if (b.provides.some((id) => aIds.has(id.trim().toLowerCase()))) return true;
  }
  return false;
}

export function findDuplicateAddon<T extends AddonCandidate>(
  candidate: AddonCandidate,
  existing: T[],
  kind: AddonKind = "plugins",
  loader: ModLoader = "fabric",
  ignoreFile?: string,
): T | undefined {
  const ignoredBase = ignoreFile ? baseAddonFile(ignoreFile).toLowerCase() : null;
  return existing.find((e) => {
    if (ignoredBase && baseAddonFile(e.file).toLowerCase() === ignoredBase) return false;
    return sameAddon(candidate, e, kind, loader);
  });
}

export class DuplicateAddonError extends Error {
  constructor(
    public readonly addonName: string,
    public readonly existingFile: string,
  ) {
    super(`${addonName} is already installed (${existingFile})`);
    this.name = "DuplicateAddonError";
  }
}

export interface InstallAddonOptions {
  kind?: AddonKind;
  loader?: ModLoader;
  /** Existing jar file being replaced during an update. */
  replaceFile?: string;
}

/**
 * List plugins or mods (enabled *.jar and disabled *.jar.disabled) and resolve
 * dependencies. Plugins depend on plugin names, mods on mod ids.
 */
export async function listPlugins(dir: FileRef, kind: AddonKind = "plugins", loader: ModLoader = "fabric"): Promise<PluginInfo[]> {
  const infos = await listAddonMetas(dir, kind, loader);
  const available = new Set(
    infos
      .filter((p) => p.enabled)
      .flatMap((p) => (kind === "mods" || loader === "velocity" ? p.provides : p.name ? [p.name] : []))
      .map((n) => n.toLowerCase()),
  );
  // Fabric API bundles its modules (fabric-networking-api-v1, …) as nested jars.
  const fabricApi = kind === "mods" && loader === "fabric" && available.has("fabric-api");
  const satisfied = (d: string) => available.has(d.toLowerCase()) || (fabricApi && (d === "fabric" || d.startsWith("fabric-")));
  return infos
    .map((info) => {
      const dup = infos.find((other) => other.file !== info.file && sameAddon(info, other, kind, loader));
      const { provides: _, ...p } = info;
      return {
        ...p,
        missingDependencies: p.depend.filter((d) => !satisfied(d)),
        ...(dup ? { duplicateOf: dup.file } : {}),
      };
    })
    .sort((a, b) => (a.name ?? a.file).localeCompare(b.name ?? b.file));
}

// ---- Modrinth ------------------------------------------------------------

export interface MarketplaceProject {
  id: string;
  slug: string;
  title: string;
  description: string;
  author: string;
  downloads: number;
  iconUrl: string | null;
  categories: string[];
  versions: string[];
  compatible: boolean;
  source: "modrinth" | "hangar";
  installed?: boolean;
  installedVersion?: string | null;
  installedFile?: string | null;
}

/** Modrinth loaders whose files a server of this kind can load. */
const LOADERS = (kind: AddonKind, loader: ModLoader) => (kind === "mods" || loader === "velocity" ? [loader] : ["paper", "spigot", "bukkit", "purpur", "folia"]);
/** Loaders to ask Modrinth for. */
const QUERY_LOADERS = (kind: AddonKind, loader: ModLoader) => (kind === "mods" || loader === "velocity" ? [loader] : ["paper", "spigot", "bukkit"]);

/** `mcVersion` null: no Minecraft version to match (Velocity plugins work across client versions). */
export async function searchModrinthPlugins(query: string, mcVersion: string | null, offset = 0, kind: AddonKind = "plugins", loader: ModLoader = "fabric"): Promise<{ hits: MarketplaceProject[]; total: number }> {
  const facets = JSON.stringify([
    [kind === "mods" ? "project_type:mod" : "project_type:plugin"],
    QUERY_LOADERS(kind, loader).map((l) => `categories:${l}`),
    ["server_side:required", "server_side:optional"],
  ]);
  const url = `${MODRINTH}/search?query=${encodeURIComponent(query)}&limit=20&offset=${offset}&index=${query ? "relevance" : "downloads"}&facets=${encodeURIComponent(facets)}`;
  const d = await fetchJson<{ hits: { project_id: string; slug: string; title: string; description: string; author: string; downloads: number; icon_url: string | null; categories: string[]; versions: string[] }[]; total_hits: number }>(url);
  return {
    total: d.total_hits,
    hits: d.hits.map((h) => ({
      id: h.project_id,
      slug: h.slug,
      title: h.title,
      description: h.description,
      author: h.author,
      downloads: h.downloads,
      iconUrl: h.icon_url,
      categories: h.categories,
      versions: h.versions,
      compatible: mcVersion === null || h.versions.includes(mcVersion),
      source: "modrinth",
    })),
  };
}

interface ModrinthVersion {
  id: string;
  project_id: string;
  name: string;
  version_number: string;
  game_versions: string[];
  loaders: string[];
  version_type: string;
  date_published: string;
  dependencies: { project_id: string | null; dependency_type: string }[];
  files: { url: string; filename: string; primary: boolean; size: number; hashes: { sha1: string; sha512: string } }[];
}

/** Versions of a project verified compatible with this Minecraft version and the server's loader. */
export async function compatibleModrinthVersions(projectId: string, mcVersion: string | null, kind: AddonKind = "plugins", loader: ModLoader = "fabric"): Promise<ModrinthVersion[]> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) throw new Error("Invalid project id");
  const games = mcVersion === null ? "" : `game_versions=${encodeURIComponent(JSON.stringify([mcVersion]))}&`;
  const url = `${MODRINTH}/project/${projectId}/version?${games}loaders=${encodeURIComponent(JSON.stringify(QUERY_LOADERS(kind, loader)))}`;
  const versions = await fetchJson<ModrinthVersion[]>(url);
  return versions.filter((v) => (mcVersion === null || v.game_versions.includes(mcVersion)) && v.loaders.some((l) => LOADERS(kind, loader).includes(l)));
}

export async function installModrinthVersion(
  versionId: string,
  plugins: FileRef,
  opts: InstallAddonOptions = {},
): Promise<{ file: string; projectId: string; version: string; requiredDependencies: string[] }> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(versionId)) throw new Error("Invalid version id");
  const kind = opts.kind ?? "plugins";
  const loader = opts.loader ?? "fabric";
  const v = await fetchJson<ModrinthVersion>(`${MODRINTH}/version/${versionId}`);
  const file = v.files.find((f) => f.primary) ?? v.files[0];
  if (!file) throw new Error("This version has no downloadable file");
  if (!/^[A-Za-z0-9 ._+()-]+\.jar$/.test(file.filename)) throw new Error("Unexpected plugin file name");
  const pluginsDir = safePath(plugins);
  await pluginsDir.dir.mkdir(pluginsDir.rel);

  const existing = await listAddonMetas(pluginsDir, kind, loader);
  const preDup = findDuplicateAddon({ file: file.filename, name: null, main: null, sha1: file.hashes.sha1 }, existing, kind, loader, opts.replaceFile);
  if (preDup) throw new DuplicateAddonError(preDup.name ?? file.filename, preDup.file);

  const stage = childOf(pluginsDir, `.${file.filename}.${crypto.randomUUID()}.staging`);
  try {
    await download({ url: file.url, destination: stage, checksum: { algorithm: "sha512", value: file.hashes.sha512 }, maxBytes: 200 * 1024 * 1024 });
    const candidate = { ...(await inspectAddonJar(stage, kind, loader)), file: file.filename };
    const current = await listAddonMetas(pluginsDir, kind, loader);
    const dup = findDuplicateAddon(candidate, current, kind, loader, opts.replaceFile);
    if (dup) throw new DuplicateAddonError(dup.name ?? candidate.name ?? file.filename, dup.file);
    await pluginsDir.dir.move(stage.rel, childOf(pluginsDir, file.filename).rel, { replace: true });
  } finally {
    await pluginsDir.dir.rm(stage.rel, { force: true });
  }
  return {
    file: file.filename,
    projectId: v.project_id,
    version: v.version_number,
    requiredDependencies: v.dependencies.filter((d) => d.dependency_type === "required" && d.project_id).map((d) => d.project_id!),
  };
}

/** Ask Modrinth for a newer compatible version of an installed file (identified by SHA-1). */
export async function checkModrinthUpdates(sha1s: string[], mcVersion: string | null, kind: AddonKind = "plugins", loader: ModLoader = "fabric"): Promise<Record<string, { versionId: string; versionNumber: string; projectId: string }>> {
  if (!sha1s.length) return {};
  const res = await fetch(`${MODRINTH}/version_files/update`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify({ hashes: sha1s, algorithm: "sha1", loaders: QUERY_LOADERS(kind, loader), ...(mcVersion === null ? {} : { game_versions: [mcVersion] }) }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Modrinth update check failed (HTTP ${res.status})`);
  const body = (await res.json()) as Record<string, ModrinthVersion>;
  const primarySha1 = (v: ModrinthVersion) => (v.files.find((f) => f.primary) ?? v.files[0])?.hashes.sha1;
  // Modrinth suggests the newest version of any type. Someone running a stable release only gets
  // stable updates; someone already on a beta/alpha keeps getting the newest one.
  const prerelease = Object.entries(body).filter(([hash, v]) => v.version_type !== "release" && primarySha1(v) !== hash);
  const installed: Record<string, ModrinthVersion> = prerelease.length
    ? await fetch(`${MODRINTH}/version_files`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
        body: JSON.stringify({ hashes: prerelease.map(([hash]) => hash), algorithm: "sha1" }),
        signal: AbortSignal.timeout(15000),
      }).then((r) => (r.ok ? (r.json() as Promise<Record<string, ModrinthVersion>>) : {}))
    : {};
  const out: Record<string, { versionId: string; versionNumber: string; projectId: string }> = {};
  for (const [hash, suggested] of Object.entries(body)) {
    let v: ModrinthVersion | undefined = suggested;
    const current = installed[hash];
    if (v.version_type !== "release" && current?.version_type === "release") {
      const releases = (await compatibleModrinthVersions(v.project_id, mcVersion, kind, loader)).filter((r) => r.version_type === "release");
      v = releases.sort((a, b) => Date.parse(b.date_published) - Date.parse(a.date_published))[0];
      if (v && Date.parse(v.date_published) <= Date.parse(current.date_published)) v = undefined;
    }
    if (v && primarySha1(v) !== undefined && primarySha1(v) !== hash) out[hash] = { versionId: v.id, versionNumber: v.version_number, projectId: v.project_id };
  }
  return out;
}
