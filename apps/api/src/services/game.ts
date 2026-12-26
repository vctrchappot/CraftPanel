import path from "node:path";
import crypto from "node:crypto";
import { AppError, badRequest, conflict, findInstalledAddon, isSecretKey, notFound, planPlayerAction, planWorldImport, SOFTWARE_INFO, softwareLabel, type AddonKind, type GameRuleInfo, type PlayerInspect, type PlayerProfile, type PlayerRosterEntry, type PlayerState, type PluginInfo, type WorldInfo } from "@craftpanel/shared";
import { PropertiesDocument, SETTINGS, SETTINGS_BY_KEY, parseJsonList, parseNbtFile, parseSnbt, isCompound, validateSetting, type BanEntry, type NbtCompound, type OpEntry, type WhitelistEntry } from "@craftpanel/config";
import { and, desc, asc, eq, events, playerSessions, servers as serversTable, sql, type Database } from "@craftpanel/database";
import { childOf, createZip, extractZip, listZip, readZipEntry, type SafePath } from "@craftpanel/backup";
import {
  baseAddonFile,
  checkModrinthUpdates,
  compatibleModrinthVersions,
  detectGamerules,
  ensureTextures,
  findItemTexture,
  DuplicateAddonError,
  findDuplicateAddon,
  HANGAR_SLUG,
  HANGAR_VERSION_ID,
  hangarVersions,
  inspectAddonJar,
  installFloodgatePlugin,
  installHangarVersion,
  installModrinthVersion,
  listAddonMetas,
  listPlugins,
  lookupProfile,
  searchHangarPlugins,
  searchModrinthPlugins,
  type ModLoader,
  toHangarVersion,
} from "@craftpanel/minecraft-providers";
import type { AppConfig } from "../config";
import type { ActivityService, Actor } from "./activity";
import { INFO_PLUGIN_FILE, isInfoPlugin } from "./info-pack";
import { cachedSkin } from "./skins";
import { MAX_SESSION_MS, normalizeAdvancements, normalizeStats, readPlayerInspect, readPlayerState, summarizeActivity } from "./player-profile";
import { SAVE_OFF, type ServerRow, type ServerService } from "./servers";

/** UUID Minecraft assigns to players in offline mode (name-based v3). */
export function offlineUuid(name: string): string {
  const hash = crypto.createHash("md5").update(`OfflinePlayer:${name}`, "utf8").digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Which jars in plugins/ came from Hangar (project + version), for update checks. */
const FABRIC_API = "P7dR8mSH";
const HANGAR_INDEX = ".craftpanel-hangar.json";
/** Which jars in plugins/ or mods/ came from Modrinth (project + version), for duplicate detection. */
const MODRINTH_INDEX = ".craftpanel-modrinth.json";
const MODRINTH_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Player files (statistics, advancements, NBT) are a few hundred KB at most; anything bigger isn't one. */
const PLAYER_FILE_LIMIT = 8 * 1024 * 1024;

const MANAGED_KEYS = new Set(SETTINGS.filter((s) => s.managed).map((s) => s.key));

export class GameService {
  constructor(
    private db: Database,
    private servers: ServerService,
    private activity: ActivityService,
    private config: AppConfig,
  ) {}

  /** Worlds, players, game rules and server.properties belong to Minecraft servers, not to a proxy. */
  private requireGameServer(row: ServerRow) {
    if (SOFTWARE_INFO[row.software].proxy) throw conflict(`${softwareLabel(row.software)} is a proxy: it has no worlds, players or server.properties of its own.`, "Manage those on the servers behind the proxy.");
  }

  private running(row: ServerRow) {
    return this.servers.agent.isRunning(row.id) && this.servers.agent.status(row.id) === "running";
  }

  // ---- server.properties --------------------------------------------------

  async readProperties(row: ServerRow) {
    this.requireGameServer(row);
    const text = (await this.servers.sandbox(row).readTextIfExists("server.properties")) ?? "";
    const doc = PropertiesDocument.parse(text);
    return { raw: text, values: doc.toObject(), catalog: SETTINGS };
  }

  /** server.properties without passwords and keys (rcon.password, management-server-secret …), for everyone who may only look. */
  async readPropertiesWithoutSecrets(row: ServerRow) {
    const { values, catalog } = await this.readProperties(row);
    const doc = new PropertiesDocument();
    for (const [k, v] of Object.entries(values)) doc.set(k, isSecretKey(k) ? "" : v, { multiline: true });
    return { raw: doc.serialize(), values: doc.toObject(), catalog };
  }

  async updateProperties(row: ServerRow, values: Record<string, string>, actor: Actor) {
    this.requireGameServer(row);
    const errors: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) {
      if (MANAGED_KEYS.has(k)) errors[k] = "Managed by CraftPanel. Change it on the Network or Worlds page.";
      else {
        const e = validateSetting(k, v);
        if (e) errors[k] = e;
      }
    }
    if (Object.keys(errors).length) throw Object.assign(badRequest("Some settings are invalid"), { details: errors });
    const sb = this.servers.sandbox(row);
    const doc = PropertiesDocument.parse((await sb.readTextIfExists("server.properties")) ?? "");
    for (const [k, v] of Object.entries(values)) doc.set(k, v, { multiline: SETTINGS_BY_KEY.get(k)?.multiline });
    if (values.hardcore === "true") doc.set("difficulty", "hard");
    await sb.writeText("server.properties", doc.serialize());
    if (values["max-players"]) await this.db.update(serversTable).set({ maxPlayers: Number(values["max-players"]) }).where(eq(serversTable.id, row.id));
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.audit(actor, "server.properties_update", row.id, { keys: Object.keys(values) });
    await this.activity.event(row.id, "config.updated", `Updated ${Object.keys(values).length} setting(s)`, { actor });
  }

  /** Replace server.properties from raw text (raw editor / import). */
  async replaceProperties(row: ServerRow, raw: string, actor: Actor) {
    this.requireGameServer(row);
    if (raw.length > 256 * 1024) throw badRequest("File too large");
    const doc = PropertiesDocument.parse(raw);
    const errors: string[] = [];
    for (const [k, v] of Object.entries(doc.toObject())) {
      if (MANAGED_KEYS.has(k)) continue;
      const e = SETTINGS_BY_KEY.has(k) ? validateSetting(k, v) : null;
      if (e) errors.push(`${k}: ${e}`);
    }
    if (errors.length) throw badRequest(`Invalid values — ${errors.slice(0, 5).join("; ")}`);
    await this.servers.sandbox(row).writeText("server.properties", doc.serialize());
    await this.servers.syncManagedProperties(row);
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.audit(actor, "server.properties_replace", row.id);
  }

  // ---- gamerules ------------------------------------------------------------

  async gamerules(row: ServerRow): Promise<{ rules: GameRuleInfo[]; live: boolean }> {
    this.requireGameServer(row);
    if (!row.javaPath) throw conflict("Java is not configured for this server yet");
    const defs = await detectGamerules({ mcVersion: row.mcVersion, javaPath: row.javaPath, cacheDir: this.config.layout.cache });
    const live = this.running(row);
    const rules: GameRuleInfo[] = [];
    for (const d of defs) {
      let value: string | null = null;
      if (live) {
        const m = await this.servers.agent.query(row.id, `gamerule ${d.name}`, /^Game ?rule .{0,120}?(?:currently set to|is set to|is currently)[:\s]+(\S+)$|^Incorrect argument for command|^Unknown or incomplete command/i, {
          timeoutMs: 2000,
        });
        value = m?.[1] ? m[1].replace(/[."]$/, "") : null;
      }
      rules.push({ ...d, value });
    }
    return { rules, live };
  }

  async setGamerule(row: ServerRow, name: string, value: string, actor: Actor) {
    this.requireGameServer(row);
    if (!this.running(row)) throw conflict("Game rules can only be changed while the server is running");
    const defs = await detectGamerules({ mcVersion: row.mcVersion, javaPath: row.javaPath!, cacheDir: this.config.layout.cache });
    const def = defs.find((d) => d.name === name);
    if (!def) throw badRequest(`Game rule ${name} does not exist in Minecraft ${row.mcVersion}`);
    if (def.type === "boolean" && value !== "true" && value !== "false") throw badRequest("Value must be true or false");
    if (def.type === "integer" && !/^-?\d+$/.test(value)) throw badRequest("Value must be a whole number");
    const m = await this.servers.agent.query(row.id, `gamerule ${name} ${value}`, /^Game ?rule .*now set to|^Incorrect argument|^Invalid|^Unknown/i, { timeoutMs: 3000 });
    if (!m || /Incorrect|Invalid|Unknown/i.test(m[0])) throw badRequest(`The server rejected the change${m ? `: ${m[0]}` : ""}`);
    await this.activity.audit(actor, "gamerule.set", row.id, { name, value });
    await this.activity.event(row.id, "gamerule.set", `Game rule ${name} set to ${value}`, { actor });
  }

  // ---- players -------------------------------------------------------------

  async players(row: ServerRow) {
    this.requireGameServer(row);
    const sb = this.servers.sandbox(row);
    const [whitelist, ops, bans, ipBans, props] = await Promise.all([
      sb.readTextIfExists("whitelist.json").then((t) => parseJsonList<WhitelistEntry>(t)),
      sb.readTextIfExists("ops.json").then((t) => parseJsonList<OpEntry>(t)),
      sb.readTextIfExists("banned-players.json").then((t) => parseJsonList<BanEntry>(t)),
      sb.readTextIfExists("banned-ips.json").then((t) => parseJsonList<BanEntry>(t)),
      sb.readTextIfExists("server.properties").then((t) => PropertiesDocument.parse(t ?? "")),
    ]);
    const history = await this.db.select().from(playerSessions).where(eq(playerSessions.serverId, row.id)).orderBy(desc(playerSessions.joinedAt)).limit(200);
    const online = this.servers.agent.info(row.id).players;
    return {
      online,
      whitelist,
      ops,
      bans,
      ipBans,
      whitelistEnabled: props.get("white-list") === "true",
      onlineMode: props.get("online-mode") !== "false",
      history,
      roster: await this.roster(row, { whitelist, ops, bans }, online.map((p) => p.name)),
      live: this.running(row),
    };
  }

  /** Everyone this server has seen or listed: players from the session log plus whitelist, operator and ban entries. */
  private async roster(row: ServerRow, lists: { whitelist: WhitelistEntry[]; ops: OpEntry[]; bans: BanEntry[] }, onlineNames: string[]): Promise<PlayerRosterEntry[]> {
    const now = Date.now();
    const seen = await this.db
      .select({
        name: sql<string>`min(${playerSessions.name})`,
        uuid: sql<string | null>`max(${playerSessions.uuid})`,
        firstSeen: sql<number>`min(${playerSessions.joinedAt})`,
        lastSeen: sql<number>`max(${playerSessions.joinedAt})`,
        sessions: sql<number>`count(*)`,
        playtimeMs: sql<number>`sum(min(coalesce(${playerSessions.leftAt}, ${now}), ${playerSessions.joinedAt} + ${MAX_SESSION_MS}) - ${playerSessions.joinedAt})`,
      })
      .from(playerSessions)
      .where(eq(playerSessions.serverId, row.id))
      .groupBy(sql`lower(${playerSessions.name})`);
    const byName = new Map<string, PlayerRosterEntry>();
    const entry = (name: string, uuid: string | null): PlayerRosterEntry => {
      const key = name.toLowerCase();
      let e = byName.get(key);
      if (!e) byName.set(key, (e = { name, uuid, online: false, firstSeen: null, lastSeen: null, sessions: 0, playtimeMs: 0, whitelisted: false, opLevel: null, banned: false }));
      e.uuid ??= uuid;
      return e;
    };
    for (const s of seen) Object.assign(entry(s.name, s.uuid), { firstSeen: s.firstSeen, lastSeen: s.lastSeen, sessions: s.sessions, playtimeMs: s.playtimeMs ?? 0 });
    for (const w of lists.whitelist) entry(w.name, w.uuid).whitelisted = true;
    for (const o of lists.ops) entry(o.name, o.uuid).opLevel = o.level;
    for (const b of lists.bans) if (b.name) entry(b.name, b.uuid ?? null).banned = true;
    for (const n of onlineNames) entry(n, null).online = true;
    return [...byName.values()].sort((a, b) => Number(b.online) - Number(a.online) || (b.lastSeen ?? 0) - (a.lastSeen ?? 0) || a.name.localeCompare(b.name));
  }

  /**
   * One player's profile. Sessions and moderation state come from CraftPanel; statistics, advancements and the
   * inventory come from the files Minecraft keeps in the world folder (readable while the server runs, as of its
   * last save).
   */
  async playerProfile(row: ServerRow, name: string, tzOffsetMin: number): Promise<PlayerProfile> {
    this.requireGameServer(row);
    if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) throw badRequest("Not a valid Minecraft username");
    const sb = this.servers.sandbox(row);
    const lower = name.toLowerCase();
    const same = (e: { name?: string }) => e.name?.toLowerCase() === lower;
    const [whitelist, ops, bans, props, sessions, level] = await Promise.all([
      sb.readTextIfExists("whitelist.json").then((t) => parseJsonList<WhitelistEntry>(t)),
      sb.readTextIfExists("ops.json").then((t) => parseJsonList<OpEntry>(t)),
      sb.readTextIfExists("banned-players.json").then((t) => parseJsonList<BanEntry>(t)),
      sb.readTextIfExists("server.properties").then((t) => PropertiesDocument.parse(t ?? "")),
      this.db.select().from(playerSessions).where(and(eq(playerSessions.serverId, row.id), sql`lower(${playerSessions.name}) = ${lower}`)).orderBy(asc(playerSessions.joinedAt)),
      this.levelName(row),
    ]);
    const wl = whitelist.find(same);
    const op = ops.find(same);
    const ban = bans.find(same);
    if (!sessions.length && !wl && !op && !ban) throw notFound("Player");

    const live = this.servers.agent.info(row.id).players.find((p) => p.name.toLowerCase() === lower);
    const uuid = [...sessions].reverse().find((s) => s.uuid)?.uuid ?? wl?.uuid ?? op?.uuid ?? ban?.uuid ?? (props.get("online-mode") === "false" ? offlineUuid(name) : null) ?? live?.uuid ?? null;
    const safeUuid = uuid && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid) ? uuid.toLowerCase() : null;

    // Where Minecraft keeps per-player files: next to level.dat up to 1.21.x, under players/ in newer versions.
    const find = async (rels: string[]) => {
      for (const rel of rels) {
        const st = await sb.stat(rel).catch(() => null);
        if (st?.isFile() && st.size <= PLAYER_FILE_LIMIT) return { rel, mtime: st.mtimeMs };
      }
      return null;
    };
    const at = (dir: string, ext: string) => (safeUuid ? [`${level}/${dir}/${safeUuid}.${ext}`] : []);
    const [statsFile, advFile, dataFile] = await Promise.all([
      find([...at("stats", "json"), ...at("players/stats", "json")]),
      find([...at("advancements", "json"), ...at("players/advancements", "json")]),
      find([...at("playerdata", "dat"), ...at("players/data", "dat")]),
    ]);
    const json = async (f: { rel: string } | null) => {
      if (!f) return null;
      try {
        return JSON.parse((await sb.readFile(f.rel, PLAYER_FILE_LIMIT)).toString("utf8")) as unknown;
      } catch {
        return null;
      }
    };
    let state: PlayerProfile["state"] = null;
    let stateSource: PlayerProfile["stateSource"] = null;
    if (dataFile) {
      try {
        state = readPlayerState(parseNbtFile(await sb.readFile(dataFile.rel, PLAYER_FILE_LIMIT)));
        stateSource = "file";
      } catch {
        /* a file written mid-save or in a format we don't know: show the rest */
      }
    }

    // The file lags behind a player who is online; the running game doesn't.
    if (live) {
      const now = await this.liveState(row, name);
      if (now) [state, stateSource] = [now, "game"];
    }

    const mention = new RegExp(`(^|[^A-Za-z0-9_])${lower}($|[^A-Za-z0-9_])`, "i");
    const recent = await this.db
      .select()
      .from(events)
      .where(and(eq(events.serverId, row.id), sql`${events.kind} like 'player.%'`))
      .orderBy(desc(events.createdAt))
      .limit(400);

    const now = Date.now();
    return {
      name: sessions[sessions.length - 1]?.name ?? wl?.name ?? op?.name ?? ban?.name ?? name,
      uuid: safeUuid ?? uuid,
      online: !!live && this.running(row),
      onlineSince: live && this.running(row) ? live.joinedAt : null,
      whitelisted: !!wl,
      opLevel: op?.level ?? null,
      ban: ban ? { reason: ban.reason ?? null, created: ban.created ?? null, source: ban.source ?? null } : null,
      firstSeen: sessions[0]?.joinedAt ?? null,
      lastSeen: live ? now : (sessions[sessions.length - 1]?.leftAt ?? sessions[sessions.length - 1]?.joinedAt ?? null),
      activity: summarizeActivity(sessions, now, tzOffsetMin),
      stats: normalizeStats(await json(statsFile)),
      advancements: normalizeAdvancements(await json(advFile)),
      state,
      stateSource,
      events: recent.filter((e) => mention.test(e.message)).slice(0, 40),
      world: level,
      savedAt: Math.max(statsFile?.mtime ?? 0, advFile?.mtime ?? 0, dataFile?.mtime ?? 0) || null,
    };
  }

  /** The texture file for an item of this server's Minecraft version, or null; the first call downloads the textures. */
  async itemTexture(row: ServerRow, name: string): Promise<string | null> {
    this.requireGameServer(row);
    const dir = await ensureTextures({ mcVersion: row.mcVersion, cacheDir: this.config.layout.cache });
    return findItemTexture(dir, name);
  }

  private liveEntities = new Map<string, { at: number; data: Promise<NbtCompound | null> }>();

  /**
   * An online player's data as the running game has it right now, read with `data get entity`. Minecraft only writes
   * the player's file on saves, so this is what keeps the profile current. Answers are shared for a couple of seconds
   * so several open dashboards cost the server one query.
   */
  liveData(row: ServerRow, name: string): Promise<NbtCompound | null> {
    if (!this.running(row) || !/^[A-Za-z0-9_]{1,16}$/.test(name)) return Promise.resolve(null);
    const key = `${row.id}:${name.toLowerCase()}`;
    const hit = this.liveEntities.get(key);
    if (hit && Date.now() - hit.at < 2500) return hit.data;
    const data = (async () => {
      const m = await this.servers.agent.query(row.id, `data get entity ${name}`, new RegExp(`^${name} has the following entity data: (.*)$`), { timeoutMs: 3000 });
      if (!m) return null;
      try {
        const nbt = parseSnbt(m[1]);
        return isCompound(nbt) ? nbt : null;
      } catch {
        return null;
      }
    })();
    this.liveEntities.set(key, { at: Date.now(), data });
    return data;
  }

  /** Position, health, inventory and the like of an online player, as the running game has them right now. */
  async liveState(row: ServerRow, name: string): Promise<PlayerState | null> {
    const nbt = await this.liveData(row, name);
    return nbt ? readPlayerState(nbt) : null;
  }

  /** Abilities, tags, effects and plugin data of a player: from the running game when they are online, else from their saved file. */
  async inspectPlayer(row: ServerRow, name: string): Promise<PlayerInspect> {
    this.requireGameServer(row);
    if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) throw badRequest("Not a valid Minecraft username");
    const lower = name.toLowerCase();
    if (this.running(row) && this.servers.agent.info(row.id).players.some((p) => p.name.toLowerCase() === lower)) {
      const nbt = await this.liveData(row, name);
      if (nbt) return readPlayerInspect(nbt, "game", null);
    }
    const file = await this.playerDataFile(row, name);
    if (!file) throw notFound("Saved data for this player");
    try {
      return readPlayerInspect(parseNbtFile(await this.servers.sandbox(row).readFile(file.rel, PLAYER_FILE_LIMIT)), "file", file.mtime);
    } catch {
      throw conflict("The player's file could not be read", "Minecraft may be writing it right now. Try again in a moment.");
    }
  }

  /** The saved player file (`playerdata/<uuid>.dat`, or `players/data` in newer versions) of a player this server knows. */
  private async playerDataFile(row: ServerRow, name: string): Promise<{ rel: string; mtime: number } | null> {
    const sb = this.servers.sandbox(row);
    const lower = name.toLowerCase();
    const same = (e: { name?: string }) => e.name?.toLowerCase() === lower;
    const [whitelist, ops, bans, props, sessions, level] = await Promise.all([
      sb.readTextIfExists("whitelist.json").then((t) => parseJsonList<WhitelistEntry>(t)),
      sb.readTextIfExists("ops.json").then((t) => parseJsonList<OpEntry>(t)),
      sb.readTextIfExists("banned-players.json").then((t) => parseJsonList<BanEntry>(t)),
      sb.readTextIfExists("server.properties").then((t) => PropertiesDocument.parse(t ?? "")),
      this.db.select().from(playerSessions).where(and(eq(playerSessions.serverId, row.id), sql`lower(${playerSessions.name}) = ${lower}`)).orderBy(asc(playerSessions.joinedAt)),
      this.levelName(row),
    ]);
    const uuid = [...sessions].reverse().find((x) => x.uuid)?.uuid ?? whitelist.find(same)?.uuid ?? ops.find(same)?.uuid ?? bans.find(same)?.uuid ?? (props.get("online-mode") === "false" ? offlineUuid(name) : null);
    if (!uuid || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid)) return null;
    for (const rel of [`${level}/playerdata/${uuid.toLowerCase()}.dat`, `${level}/players/data/${uuid.toLowerCase()}.dat`]) {
      const st = await sb.stat(rel).catch(() => null);
      if (st?.isFile() && st.size <= PLAYER_FILE_LIMIT) return { rel, mtime: st.mtimeMs };
    }
    return null;
  }

  /**
   * Run one of the catalog's actions (teleport, effect, title, …) on an online player. The commands come from the
   * catalog with checked values; a line the game answers with an error stops the action and is shown to the user.
   */
  async playerDo(row: ServerRow, name: string, actionId: string, params: unknown, actor: Actor): Promise<string> {
    this.requireGameServer(row);
    planPlayerAction(actionId, name, params);
    if (!this.servers.agent.isRunning(row.id)) throw conflict("The server is not running", "Start it to act on players.");
    const online = this.servers.agent.info(row.id).players.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (!online) throw conflict(`${name} is not online`, "These actions need the player in the game.");
    // The server's spelling of the name, so the commands and the history match what Minecraft knows.
    const plan = planPlayerAction(actionId, online.name, params);
    for (const command of plan.commands) {
      const refused = await this.servers.agent.query(row.id, command, COMMAND_REFUSED, { timeoutMs: 600 });
      if (refused) throw new AppError(422, "command_failed", refused[0], "Minecraft refused the command. The console has the details; the game version may not support it.");
    }
    // The dashboard refetches right away; it must see what the action changed, not the answer cached a moment ago.
    this.liveEntities.delete(`${row.id}:${online.name.toLowerCase()}`);
    await this.activity.audit(actor, "player.action", row.id, { name: online.name, action: actionId, params });
    await this.activity.event(row.id, "player.action", plan.summary, { actor });
    return plan.summary;
  }

  skin(uuid: string) {
    return cachedSkin(this.config.layout.cache, uuid);
  }

  private async resolveUuid(row: ServerRow, name: string): Promise<{ uuid: string; name: string }> {
    const props = PropertiesDocument.parse((await this.servers.sandbox(row).readTextIfExists("server.properties")) ?? "");
    if (props.get("online-mode") === "false") return { uuid: offlineUuid(name), name };
    const p = await lookupProfile(name);
    if (!p) throw badRequest(`No Minecraft account named "${name}" exists`);
    return { uuid: p.id, name: p.name };
  }

  private async editList<T extends { name?: string }>(row: ServerRow, file: string, fn: (list: T[]) => T[]) {
    const sb = this.servers.sandbox(row);
    const list = parseJsonList<T>(await sb.readTextIfExists(file));
    await sb.writeText(file, JSON.stringify(fn(list), null, 2));
  }

  async playerAction(row: ServerRow, action: string, name: string, reason: string | undefined, actor: Actor) {
    this.requireGameServer(row);
    const live = this.servers.agent.isRunning(row.id);
    const r = reason?.trim() ? ` ${reason.trim()}` : "";
    const commands: Record<string, string> = {
      "whitelist-add": `whitelist add ${name}`,
      "whitelist-remove": `whitelist remove ${name}`,
      op: `op ${name}`,
      deop: `deop ${name}`,
      kick: `kick ${name}${r}`,
      ban: `ban ${name}${r}`,
      pardon: `pardon ${name}`,
    };
    const cmd = commands[action];
    if (!cmd) throw badRequest("Unknown player action");
    if (live) {
      await this.servers.sendCommand(row.id, cmd);
    } else {
      if (action === "kick") throw conflict("Players can only be kicked while the server is running");
      const lower = name.toLowerCase();
      const same = (e: { name?: string }) => e.name?.toLowerCase() === lower;
      if (action === "whitelist-add" || action === "op" || action === "ban") {
        const p = await this.resolveUuid(row, name);
        if (action === "whitelist-add") await this.editList<WhitelistEntry>(row, "whitelist.json", (l) => (l.some(same) ? l : [...l, { uuid: p.uuid, name: p.name }]));
        if (action === "op") await this.editList<OpEntry>(row, "ops.json", (l) => (l.some(same) ? l : [...l, { uuid: p.uuid, name: p.name, level: 4, bypassesPlayerLimit: false }]));
        if (action === "ban")
          await this.editList<BanEntry>(row, "banned-players.json", (l) =>
            l.some(same) ? l : [...l, { uuid: p.uuid, name: p.name, created: mcDate(), source: `CraftPanel (${actor.username})`, expires: "forever", reason: reason?.trim() || "Banned by an operator." }],
          );
      } else if (action === "whitelist-remove") await this.editList<WhitelistEntry>(row, "whitelist.json", (l) => l.filter((e) => !same(e)));
      else if (action === "deop") await this.editList<OpEntry>(row, "ops.json", (l) => l.filter((e) => !same(e)));
      else if (action === "pardon") await this.editList<BanEntry>(row, "banned-players.json", (l) => l.filter((e) => !same(e)));
    }
    await this.activity.audit(actor, `player.${action}`, row.id, { name, reason });
    await this.activity.event(row.id, `player.${action}`, `${actionLabel(action)} ${name}${reason ? ` (${reason})` : ""}`, { actor });
    // Give the server a moment to persist its JSON lists.
    if (live) await new Promise((r) => setTimeout(r, 400));
  }

  async ipBan(row: ServerRow, ip: string, reason: string | undefined, remove: boolean, actor: Actor) {
    this.requireGameServer(row);
    if (this.servers.agent.isRunning(row.id)) await this.servers.sendCommand(row.id, remove ? `pardon-ip ${ip}` : `ban-ip ${ip}${reason ? ` ${reason}` : ""}`);
    else
      await this.editList<BanEntry>(row, "banned-ips.json", (l) =>
        remove ? l.filter((e) => e.ip !== ip) : l.some((e) => e.ip === ip) ? l : [...l, { ip, created: mcDate(), source: `CraftPanel (${actor.username})`, expires: "forever", reason: reason || "Banned by an operator." }],
      );
    await this.activity.audit(actor, remove ? "player.pardon_ip" : "player.ban_ip", row.id, { ip });
    if (this.servers.agent.isRunning(row.id)) await new Promise((r) => setTimeout(r, 400));
  }

  async setWhitelistEnabled(row: ServerRow, enabled: boolean, actor: Actor) {
    this.requireGameServer(row);
    if (this.servers.agent.isRunning(row.id)) await this.servers.sendCommand(row.id, `whitelist ${enabled ? "on" : "off"}`);
    const sb = this.servers.sandbox(row);
    const doc = PropertiesDocument.parse((await sb.readTextIfExists("server.properties")) ?? "");
    doc.set("white-list", String(enabled));
    await sb.writeText("server.properties", doc.serialize());
    await this.activity.audit(actor, "player.whitelist_toggle", row.id, { enabled });
  }

  // ---- worlds ---------------------------------------------------------------

  async levelName(row: ServerRow) {
    const doc = PropertiesDocument.parse((await this.servers.sandbox(row).readTextIfExists("server.properties")) ?? "");
    return doc.get("level-name") || "world";
  }

  async worlds(row: ServerRow): Promise<WorldInfo[]> {
    this.requireGameServer(row);
    const active = await this.levelName(row);
    const sb = this.servers.sandbox(row);
    const candidates: { name: string; mtime: number }[] = [];
    for (const e of await sb.entries("")) {
      if (!e.dir) continue;
      const st = await sb.stat(`${e.name}/level.dat`).catch(() => null);
      if (st) candidates.push({ name: e.name, mtime: st.mtimeMs });
    }
    const names = new Set(candidates.map((c) => c.name));
    const out: WorldInfo[] = [];
    for (const c of candidates) {
      const base = c.name.replace(/_(nether|the_end)$/, "");
      if (base !== c.name && names.has(base)) continue; // Paper dimension folder, grouped below
      const dims = ["overworld"];
      // Up to 1.21: DIM-1/DIM1 (or Paper's world_nether…); from 26.1: dimensions/minecraft/<name>.
      for (const [dir, label] of [["DIM-1", "nether"], ["DIM1", "the_end"], ["dimensions/minecraft/the_nether", "nether"], ["dimensions/minecraft/the_end", "the_end"]] as const) {
        if (await sb.exists(`${c.name}/${dir}`)) dims.push(label);
      }
      let size = await this.worldSize(row, c.name);
      for (const suffix of ["_nether", "_the_end"]) {
        if (names.has(c.name + suffix)) {
          dims.push(suffix.slice(1));
          size += await this.worldSize(row, c.name + suffix);
        }
      }
      out.push({ name: c.name, active: c.name === active, size, modifiedAt: c.mtime, dimensions: [...new Set(dims)] });
    }
    // The configured world may not exist yet (generated on next start).
    if (!names.has(active)) out.unshift({ name: active, active: true, size: 0, modifiedAt: 0, dimensions: [] });
    return out.sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  }

  private worldSizes = new Map<string, { at: number; bytes: Promise<number> }>();

  /** Counting a big world's files takes a while; the figure is kept for half a minute. */
  private worldSize(row: ServerRow, folder: string): Promise<number> {
    const key = `${row.id}/${folder}`;
    const hit = this.worldSizes.get(key);
    if (hit && Date.now() - hit.at < 30_000) return hit.bytes;
    for (const [k, v] of this.worldSizes) if (Date.now() - v.at >= 30_000) this.worldSizes.delete(k);
    const bytes = this.servers.sandbox(row).size(folder);
    this.worldSizes.set(key, { at: Date.now(), bytes });
    return bytes;
  }

  async selectWorld(row: ServerRow, name: string, opts: { seed?: string; levelType?: string }, actor: Actor) {
    this.requireGameServer(row);
    const sb = this.servers.sandbox(row);
    await sb.stat(name).catch((err: NodeJS.ErrnoException) => { if (err.code !== "ENOENT") throw err; }); // may be new, but not outside or a link
    const doc = PropertiesDocument.parse((await sb.readTextIfExists("server.properties")) ?? "");
    doc.set("level-name", name);
    if (opts.seed !== undefined) doc.set("level-seed", opts.seed);
    if (opts.levelType) doc.set("level-type", opts.levelType);
    await sb.writeText("server.properties", doc.serialize());
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.event(row.id, "world.selected", `Active world set to "${name}"`, { actor });
    await this.activity.audit(actor, "world.select", row.id, { name });
  }

  async createWorld(row: ServerRow, name: string, seed: string | undefined, levelType: string | undefined, activate: boolean, actor: Actor) {
    this.requireGameServer(row);
    const sb = this.servers.sandbox(row);
    if (await sb.exists(name)) throw conflict(`A folder named "${name}" already exists`);
    if (!activate) throw badRequest("New worlds are generated by Minecraft when they become active");
    await this.selectWorld(row, name, { seed: seed ?? "", levelType }, actor);
    await this.activity.event(row.id, "world.created", `New world "${name}" will be generated on next start${seed ? ` (seed ${seed})` : ""}`, { actor });
  }

  private worldFolders(name: string) {
    return [name, `${name}_nether`, `${name}_the_end`];
  }

  async deleteWorld(row: ServerRow, name: string, actor: Actor) {
    this.requireGameServer(row);
    if (this.servers.agent.isRunning(row.id)) throw conflict("Stop the server before deleting a world");
    if ((await this.levelName(row)) === name) throw conflict("You cannot delete the active world. Select a different world first.");
    const sb = this.servers.sandbox(row);
    if (!(await sb.exists(path.posix.join(name, "level.dat")))) throw notFound("World");
    for (const f of this.worldFolders(name)) if (await sb.exists(f)) await sb.remove(f);
    await this.activity.event(row.id, "world.deleted", `World "${name}" deleted`, { actor, level: "warn" });
    await this.activity.audit(actor, "world.delete", row.id, { name });
  }

  /** Export a world (including Paper dimension folders) to a temporary zip. */
  async exportWorld(row: ServerRow, name: string): Promise<string> {
    this.requireGameServer(row);
    const sb = this.servers.sandbox(row);
    if (!(await sb.exists(path.posix.join(name, "level.dat")))) throw notFound("World");
    const live = this.running(row);
    try {
      if (live) {
        // Like backups: no autosave while the archive is written, so files stay consistent and readable.
        await this.servers.agent.query(row.id, "save-off", SAVE_OFF, { timeoutMs: 10000 });
        await this.servers.agent.query(row.id, "save-all flush", /^Saved the (game|world)/i, { timeoutMs: 60000, swallow: /^Saving/i });
      }
      const folders = new Set(this.worldFolders(name));
      for (const folder of folders) await this.servers.shareFiles(row, folder);
      const out = path.join(this.config.layout.tmp, `world-${crypto.randomUUID()}.zip`);
      await createZip({
        sourceDir: sb,
        destination: out,
        exclude: (rel) => !folders.has(rel.split("/")[0]) || /(^|\/)session\.lock$/.test(rel),
      });
      return out;
    } finally {
      if (live && this.servers.agent.isRunning(row.id)) await this.servers.agent.send(row.id, "save-on").catch(() => undefined);
    }
  }

  /**
   * Import a world from an uploaded zip. The world may sit at the top, in a wrapper folder, or (as Paper
   * stores it) next to its Nether and End folders; they all land under `name`, `name_nether` and `name_the_end`.
   */
  async importWorld(row: ServerRow, zipFile: string, name: string, activate: boolean, actor: Actor): Promise<{ name: string; dimensions: string[]; activated: boolean }> {
    this.requireGameServer(row);
    const sb = this.servers.sandbox(row);
    const result = planWorldImport((await listZip(zipFile)).map((e) => e.name));
    if (!result.ok) throw badRequest(result.message, result.hint);
    const { folders, dimensions } = result.plan;
    for (const f of folders) {
      if (await sb.exists(name + f.suffix)) throw conflict(`A folder named "${name + f.suffix}" already exists`, "Pick another name for the world.");
    }
    const created: string[] = [];
    try {
      for (const f of folders) {
        created.push(name + f.suffix);
        await sb.mkdir(name + f.suffix);
        await extractZip({ file: zipFile, destination: sb.sub(name + f.suffix), stripPrefix: f.source || undefined });
        if (await sb.exists(path.posix.join(name + f.suffix, "__MACOSX"))) await sb.remove(path.posix.join(name + f.suffix, "__MACOSX")); // macOS Finder's resource forks
      }
    } catch (err) {
      for (const dir of created) await sb.remove(dir).catch(() => undefined);
      throw err;
    }
    await this.activity.event(row.id, "world.imported", `World "${name}" imported (${dimensions.join(", ")})`, { actor });
    await this.activity.audit(actor, "world.import", row.id, { name });
    if (activate) await this.selectWorld(row, name, {}, actor);
    return { name, dimensions, activated: activate };
  }

  // ---- plugins --------------------------------------------------------------

  // Plugins (Paper, Purpur) and mods (Fabric, NeoForge) share these routes; the server's software decides which.

  private pluginsDir(row: ServerRow): SafePath {
    return { dir: this.servers.sandbox(row), rel: SOFTWARE_INFO[row.software].addons ?? "plugins" };
  }

  private requireAddons(row: ServerRow): AddonKind {
    const kind = SOFTWARE_INFO[row.software].addons;
    if (!kind) throw conflict("Vanilla servers cannot load plugins or mods.", "Use the migration assistant on the Plugins page to switch to Paper.");
    return kind;
  }

  private loader(row: ServerRow): ModLoader {
    return row.software === "velocity" ? "velocity" : (SOFTWARE_INFO[row.software].modLoader ?? "fabric");
  }

  /** The Minecraft version add-ons must support; a proxy's version is its own, so nothing is filtered. */
  private gameVersion(row: ServerRow): string | null {
    return SOFTWARE_INFO[row.software].proxy ? null : row.mcVersion;
  }

  private addonLabel(row: ServerRow) {
    return SOFTWARE_INFO[row.software].addons === "mods" ? "Mod" : "Plugin";
  }

  async plugins(row: ServerRow): Promise<PluginInfo[]> {
    const kind = SOFTWARE_INFO[row.software].addons;
    if (!kind) return [];
    const [list, hangar, modrinth] = await Promise.all([
      listPlugins(this.pluginsDir(row), kind, this.loader(row)),
      kind === "plugins" ? this.hangarIndex(row) : Promise.resolve({} as Record<string, { project: string; versionId: string }>),
      this.modrinthIndex(row),
    ]);
    // Jars deleted outside CraftPanel leave their index entries behind; a later jar with the same name must not inherit them.
    const present = new Set(list.map((p) => baseAddonFile(p.file)));
    for (const stale of new Set([...Object.keys(hangar), ...Object.keys(modrinth)].filter((f) => !present.has(f)))) {
      // Re-check on disk: an install may have finished since the listing was taken.
      const at = childOf(this.pluginsDir(row), stale);
      if ((await at.dir.exists(at.rel)) || (await at.dir.exists(`${at.rel}.disabled`))) continue;
      delete hangar[stale];
      delete modrinth[stale];
      await Promise.all([this.forgetHangar(row, stale), this.forgetModrinth(row, stale)]).catch(() => undefined);
    }
    return list.map((p) => {
      const base = baseAddonFile(p.file);
      if (hangar[base]) return { ...p, source: "hangar" as const, projectId: hangar[base].project };
      if (modrinth[base]) return { ...p, source: "modrinth" as const, projectId: modrinth[base].project };
      return p;
    });
  }

  private safePluginFile(file: string) {
    if (!/^[A-Za-z0-9 ._+()-]+\.jar(\.disabled)?$/.test(file)) throw badRequest("Invalid plugin file name");
    return file;
  }

  async togglePlugin(row: ServerRow, file: string, enabled: boolean, actor: Actor) {
    const kind = this.requireAddons(row);
    this.safePluginFile(file);
    const dir = this.pluginsDir(row);
    const base = baseAddonFile(file);
    const wanted = enabled ? base : `${base}.disabled`;
    if (file === wanted) return;
    const from = childOf(dir, file);
    const to = childOf(dir, wanted);
    if (!(await dir.dir.exists(from.rel))) throw notFound(this.addonLabel(row));
    if (await dir.dir.exists(to.rel)) throw conflict(`${wanted} already exists`, "Remove the duplicate file first.");
    if (enabled) {
      const loader = this.loader(row);
      const [candidate, existing] = await Promise.all([inspectAddonJar(from, kind, loader), listAddonMetas(dir, kind, loader)]);
      const dup = findDuplicateAddon(candidate, existing.filter((p) => p.enabled), kind, loader, file);
      if (dup) throw conflict(`${dup.name ?? base} is already enabled (${dup.file})`, "Disable or remove the other copy first.");
    }
    await this.jarOp(row, file, () => dir.dir.move(from.rel, to.rel));
    // Disabling/enabling CraftPanel's own info plugin is remembered, so it isn't reinstalled on the next start.
    if (base === INFO_PLUGIN_FILE) await this.servers.update(row.id, { infoCommand: enabled }, actor);
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.audit(actor, enabled ? "plugin.enable" : "plugin.disable", row.id, { file: base });
  }

  /** Windows locks the jars a running server has loaded: report that instead of a raw EBUSY/EPERM. */
  private async jarOp<T>(row: ServerRow, file: string, op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === "EBUSY" || code === "EPERM") && this.servers.agent.isRunning(row.id)) {
        throw conflict(`${file} is in use by the running server`, "Stop the server, then try again. Windows locks the jars a running server has loaded.");
      }
      throw err;
    }
  }

  async removePlugin(row: ServerRow, file: string, actor: Actor) {
    this.requireAddons(row);
    this.safePluginFile(file);
    const at = childOf(this.pluginsDir(row), file);
    const isOwnInfoPlugin = baseAddonFile(file) === INFO_PLUGIN_FILE && (await isInfoPlugin(at));
    await this.jarOp(row, file, () => at.dir.rm(at.rel));
    await Promise.all([this.forgetHangar(row, file), this.forgetModrinth(row, file)]);
    if (isOwnInfoPlugin) await this.servers.update(row.id, { infoCommand: false }, actor);
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.event(row.id, "plugin.removed", `${this.addonLabel(row)} ${file} removed`, { actor });
    await this.activity.audit(actor, "plugin.remove", row.id, { file });
  }

  /** Validate and move an uploaded jar into plugins/ (or mods/). */
  async installUploadedPlugin(row: ServerRow, tmpFile: string, filename: string, actor: Actor) {
    const kind = this.requireAddons(row);
    const loader = this.loader(row);
    const name = path.basename(filename).replace(/[^A-Za-z0-9 ._+()-]/g, "_");
    if (!name.endsWith(".jar")) throw badRequest(`Only .jar files can be installed as ${kind}`);
    if (kind === "mods" && loader === "neoforge") {
      if (!(await readZipEntry(tmpFile, "META-INF/neoforge.mods.toml").catch(() => null))) throw badRequest("This jar is not a NeoForge mod (no META-INF/neoforge.mods.toml)");
    } else if (kind === "mods") {
      if (!(await readZipEntry(tmpFile, "fabric.mod.json").catch(() => null))) throw badRequest("This jar is not a Fabric mod (no fabric.mod.json)");
    } else if (loader === "velocity") {
      if (!(await readZipEntry(tmpFile, "velocity-plugin.json").catch(() => null))) throw badRequest("This jar is not a Velocity plugin (no velocity-plugin.json)");
    } else {
      const meta = (await readZipEntry(tmpFile, "plugin.yml").catch(() => null)) ?? (await readZipEntry(tmpFile, "paper-plugin.yml").catch(() => null));
      if (!meta) throw badRequest("This jar is not a Bukkit/Paper plugin (no plugin.yml or paper-plugin.yml)");
    }
    const dir = this.pluginsDir(row);
    const [candidate, existing] = await Promise.all([inspectAddonJar(tmpFile, kind, loader).then((c) => ({ ...c, file: name })), listAddonMetas(dir, kind, loader)]);
    const dup = findDuplicateAddon(candidate, existing, kind, loader);
    if (dup) {
      if (dup.file.toLowerCase() === name.toLowerCase()) throw conflict(`${name} is already installed`);
      throw conflict(`${dup.name ?? candidate.name ?? name} is already installed (${dup.file})`, "Remove or update the existing file first instead of installing a second copy.");
    }
    await dir.dir.copyIn(tmpFile, childOf(dir, name).rel);
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.event(row.id, "plugin.installed", `${this.addonLabel(row)} ${name} uploaded`, { actor, level: "warn" });
    await this.activity.audit(actor, "plugin.upload", row.id, { file: name });
  }

  async installFromModrinth(row: ServerRow, projectId: string, versionId: string | undefined, actor: Actor) {
    const kind = this.requireAddons(row);
    const loader = this.loader(row);
    const installed = await this.plugins(row);
    const existingByInput = findInstalledAddon({ id: projectId, slug: projectId, title: projectId, source: "modrinth" }, installed);
    if (existingByInput) {
      throw conflict(
        `${existingByInput.name ?? existingByInput.file} is already installed (${existingByInput.file})`,
        "Use the Updates tab to install a newer version, or remove the existing file first.",
      );
    }
    const versions = await compatibleModrinthVersions(projectId, this.gameVersion(row), kind, loader);
    const chosen = versionId ? versions.find((v) => v.id === versionId) : versions.find((v) => v.version_type === "release") ?? versions[0];
    if (!chosen) throw conflict(`This ${this.addonLabel(row).toLowerCase()} has no version marked compatible with ${SOFTWARE_INFO[row.software].proxy ? "" : `Minecraft ${row.mcVersion} on `}${softwareLabel(row.software)}`);
    const existingByCanonical = installed.find((p) => p.projectId?.toLowerCase() === chosen.project_id.toLowerCase());
    if (existingByCanonical) {
      throw conflict(
        `${existingByCanonical.name ?? existingByCanonical.file} is already installed (${existingByCanonical.file})`,
        "Use the Updates tab to install a newer version, or remove the existing file first.",
      );
    }
    let res;
    try {
      res = await installModrinthVersion(chosen.id, this.pluginsDir(row), { kind, loader });
    } catch (err) {
      if (err instanceof DuplicateAddonError) {
        throw conflict(err.message, "Use the Updates tab to install a newer version, or remove the existing file first.");
      }
      throw err;
    }
    await this.rememberModrinth(row, res.file, res.projectId || projectId, chosen.id);
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.event(row.id, "plugin.installed", `${this.addonLabel(row)} ${res.file} installed from Modrinth`, { actor });
    await this.activity.audit(actor, "plugin.install", row.id, { projectId: res.projectId || projectId, versionId: chosen.id, file: res.file });
    return { ...res, version: chosen.version_number };
  }

  /**
   * Makes sure an add-on is there and switched on: enables a disabled copy, or installs it from Modrinth together with
   * Fabric API when it needs that. Returns whether anything changed.
   */
  async ensureAddon(row: ServerRow, addon: { project: string; match: RegExp }, actor: Actor): Promise<boolean> {
    const plugins = await this.plugins(row);
    const existing = plugins.filter((p) => addon.match.test(`${p.main ?? ""} ${p.name ?? ""} ${p.file}`));
    if (existing.some((p) => p.enabled)) return false;
    if (existing[0]) {
      await this.togglePlugin(row, existing[0].file, true, actor);
      return true;
    }
    const res = await this.installFromModrinth(row, addon.project, undefined, actor);
    if (SOFTWARE_INFO[row.software].modLoader === "fabric" && res.requiredDependencies.includes(FABRIC_API)) {
      const api = plugins.find((p) => /fabric api/i.test(p.name ?? "") || p.main === "fabric-api");
      if (api && !api.enabled) await this.togglePlugin(row, api.file, true, actor);
      else if (!api) await this.installFromModrinth(row, FABRIC_API, undefined, actor);
    }
    return true;
  }

  /** Floodgate for Paper and Velocity, from GeyserMC. Returns whether anything changed. */
  async ensureFloodgatePlugin(row: ServerRow, actor: Actor): Promise<boolean> {
    const existing = (await this.plugins(row)).filter((p) => /floodgate/i.test(`${p.name ?? ""} ${p.file}`));
    if (existing.some((p) => p.enabled)) return false;
    if (existing[0]) {
      await this.togglePlugin(row, existing[0].file, true, actor);
      return true;
    }
    const res = await installFloodgatePlugin(this.pluginsDir(row), row.software === "velocity" ? "velocity" : "spigot");
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.event(row.id, "plugin.installed", `${this.addonLabel(row)} ${res.file} installed from GeyserMC`, { actor });
    await this.activity.audit(actor, "plugin.install", row.id, { source: "geysermc", version: res.version, file: res.file });
    return true;
  }

  async searchModrinth(row: ServerRow, query: string, offset: number) {
    const [res, installed] = await Promise.all([
      searchModrinthPlugins(query, this.gameVersion(row), offset, this.requireAddons(row), this.loader(row)),
      this.plugins(row),
    ]);
    return {
      ...res,
      hits: res.hits.map((h) => {
        const match = findInstalledAddon(h, installed);
        return { ...h, installed: !!match, installedVersion: match?.version ?? null, installedFile: match?.file ?? null };
      }),
    };
  }

  async modrinthVersions(row: ServerRow, projectId: string) {
    return compatibleModrinthVersions(projectId, this.gameVersion(row), this.requireAddons(row), this.loader(row));
  }

  /** The small files next to the jars that say where they came from. */
  private async readIndex(row: ServerRow, name: string) {
    const at = childOf(this.pluginsDir(row), name);
    return JSON.parse((await at.dir.readFile(at.rel, 1024 * 1024)).toString("utf8")) as Record<string, { project?: unknown; versionId?: unknown }>;
  }
  private writeIndex(row: ServerRow, name: string, index: object) {
    const at = childOf(this.pluginsDir(row), name);
    return at.dir.writeFile(at.rel, JSON.stringify(index, null, 2));
  }

  private async modrinthIndex(row: ServerRow): Promise<Record<string, { project: string; versionId: string }>> {
    try {
      const raw = await this.readIndex(row, MODRINTH_INDEX);
      const out: Record<string, { project: string; versionId: string }> = {};
      for (const [file, e] of Object.entries(raw)) {
        if (typeof e?.project === "string" && MODRINTH_ID.test(e.project) && typeof e.versionId === "string" && MODRINTH_ID.test(e.versionId)) {
          out[file] = { project: e.project, versionId: e.versionId };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private async rememberModrinth(row: ServerRow, file: string, project: string, versionId: string) {
    const index = await this.modrinthIndex(row);
    index[baseAddonFile(file)] = { project, versionId };
    await this.writeIndex(row, MODRINTH_INDEX, index);
  }

  private async forgetModrinth(row: ServerRow, file: string) {
    const index = await this.modrinthIndex(row);
    const key = baseAddonFile(file);
    if (!(key in index)) return;
    delete index[key];
    await this.writeIndex(row, MODRINTH_INDEX, index);
  }

  // Hangar (PaperMC's repository): plugin servers only. Hangar can't look files up by hash, so
  // CraftPanel remembers which jars came from there in a small file next to them.

  private requirePluginServer(row: ServerRow) {
    if (this.requireAddons(row) !== "plugins") throw conflict("Hangar hosts Paper plugins; mod servers (Fabric, NeoForge) use mods from Modrinth.");
    if (SOFTWARE_INFO[row.software].proxy) throw conflict("CraftPanel installs Velocity plugins from Modrinth; Hangar is supported for Paper plugins only.");
  }

  private async hangarIndex(row: ServerRow): Promise<Record<string, { project: string; versionId: string }>> {
    try {
      const raw = await this.readIndex(row, HANGAR_INDEX);
      const out: Record<string, { project: string; versionId: string }> = {};
      for (const [file, e] of Object.entries(raw)) if (typeof e?.project === "string" && HANGAR_SLUG.test(e.project) && typeof e.versionId === "string" && HANGAR_VERSION_ID.test(e.versionId)) out[file] = { project: e.project, versionId: e.versionId };
      return out;
    } catch {
      return {};
    }
  }

  private async rememberHangar(row: ServerRow, file: string, project: string, versionId: string) {
    const index = await this.hangarIndex(row);
    index[baseAddonFile(file)] = { project, versionId };
    await this.writeIndex(row, HANGAR_INDEX, index);
  }

  private async forgetHangar(row: ServerRow, file: string) {
    const index = await this.hangarIndex(row);
    const key = baseAddonFile(file);
    if (!(key in index)) return;
    delete index[key];
    await this.writeIndex(row, HANGAR_INDEX, index);
  }

  async searchHangar(row: ServerRow, query: string, offset: number) {
    this.requirePluginServer(row);
    const [res, installed] = await Promise.all([
      searchHangarPlugins(query, row.mcVersion, offset),
      this.plugins(row),
    ]);
    return {
      ...res,
      hits: res.hits.map((h) => {
        const match = findInstalledAddon(h, installed);
        return { ...h, installed: !!match, installedVersion: match?.version ?? null, installedFile: match?.file ?? null };
      }),
    };
  }

  async hangarVersions(row: ServerRow, project: string) {
    this.requirePluginServer(row);
    if (!HANGAR_SLUG.test(project)) throw badRequest("Invalid Hangar project");
    return (await hangarVersions(project, row.mcVersion)).map(toHangarVersion);
  }

  async installFromHangar(row: ServerRow, project: string, versionId: string | undefined, actor: Actor) {
    this.requirePluginServer(row);
    if (!HANGAR_SLUG.test(project)) throw badRequest("Invalid Hangar project");
    if (versionId && !HANGAR_VERSION_ID.test(versionId)) throw badRequest("Invalid Hangar version");
    const installed = await this.plugins(row);
    const existing = findInstalledAddon({ id: project, slug: project, title: project, source: "hangar" }, installed);
    if (existing) {
      throw conflict(
        `${existing.name ?? project} is already installed (${existing.file})`,
        "Use the Updates tab to install a newer version, or remove the existing plugin first.",
      );
    }
    const chosen = versionId ?? (await hangarVersions(project, row.mcVersion))[0]?.id.toString();
    if (!chosen) throw conflict(`This plugin has no Hangar version marked compatible with Minecraft ${row.mcVersion}`);
    let res;
    try {
      res = await installHangarVersion(chosen, this.pluginsDir(row));
    } catch (err) {
      if (err instanceof DuplicateAddonError) {
        throw conflict(err.message, "Use the Updates tab to install a newer version, or remove the existing plugin first.");
      }
      throw badRequest((err as Error).message);
    }
    await this.rememberHangar(row, res.file, project, chosen);
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.event(row.id, "plugin.installed", `Plugin ${res.file} installed from Hangar`, { actor });
    await this.activity.audit(actor, "plugin.install", row.id, { source: "hangar", project, versionId: chosen, file: res.file });
    return res;
  }

  async pluginUpdates(row: ServerRow) {
    const kind = this.requireAddons(row);
    const plugins = await listPlugins(this.pluginsDir(row), kind, this.loader(row));
    // Jars installed from Hangar are checked there only; the same jar is often on Modrinth too, with other channels.
    const index = kind === "plugins" ? await this.hangarIndex(row) : {};
    const fromHangar = (p: { file: string }) => index[baseAddonFile(p.file)];
    const updates = await checkModrinthUpdates(plugins.filter((p) => !fromHangar(p)).map((p) => p.sha1), this.gameVersion(row), kind, this.loader(row));
    const out: { file: string; name: string | null; current: string | null; versionId: string; versionNumber: string; projectId: string; source: "modrinth" | "hangar" }[] = plugins
      .filter((p) => !fromHangar(p) && updates[p.sha1])
      .map((p) => ({ file: p.file, name: p.name, current: p.version, ...updates[p.sha1], source: "modrinth" }));
    if (kind === "plugins") {
      await Promise.all(
        plugins.map(async (p) => {
          const known = fromHangar(p);
          if (!known) return;
          const newest = (await hangarVersions(known.project, row.mcVersion).catch(() => []))[0];
          if (newest && String(newest.id) !== known.versionId) out.push({ file: p.file, name: p.name, current: p.version, versionId: String(newest.id), versionNumber: newest.name, projectId: known.project, source: "hangar" });
        }),
      );
    }
    return out;
  }

  async updatePlugin(row: ServerRow, file: string, versionId: string, actor: Actor, source: "modrinth" | "hangar" = "modrinth") {
    const kind = this.requireAddons(row);
    const loader = this.loader(row);
    this.safePluginFile(file);
    const dir = this.pluginsDir(row);
    const known = source === "hangar" ? (await this.hangarIndex(row))[baseAddonFile(file)] : undefined;
    if (source === "hangar" && !known) throw badRequest(`${file} was not installed from Hangar`);
    // Move the old jar aside first: if the running server has it locked, nothing is downloaded and
    // no second copy is left behind; if the install fails, it is put back.
    const at = path.posix.join(dir.rel, `.${file}.${crypto.randomUUID()}.replacing`);
    await this.jarOp(row, file, () => dir.dir.move(path.posix.join(dir.rel, file), at));
    let res: { file: string; projectId?: string };
    try {
      res = source === "hangar" ? await installHangarVersion(versionId, dir, { replaceFile: file }) : await installModrinthVersion(versionId, dir, { kind, loader, replaceFile: file });
    } catch (err) {
      await dir.dir.move(at, path.posix.join(dir.rel, file)).catch(() => {});
      if (err instanceof DuplicateAddonError) throw conflict(err.message);
      if (source === "hangar") throw badRequest((err as Error).message);
      throw err;
    }
    await dir.dir.rm(at, { force: true });
    if (source === "hangar") {
      if (res.file !== baseAddonFile(file)) await this.forgetHangar(row, file);
      await this.rememberHangar(row, res.file, known!.project, versionId);
      if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
      await this.activity.event(row.id, "plugin.updated", `${this.addonLabel(row)} ${file} updated to ${res.file}`, { actor });
      await this.activity.audit(actor, "plugin.update", row.id, { source: "hangar", file, versionId });
      return;
    }
    if (res.file !== baseAddonFile(file)) await this.forgetModrinth(row, file);
    await this.rememberModrinth(row, res.file, res.projectId!, versionId);
    if (this.servers.agent.isRunning(row.id)) this.servers.restartRequired.add(row.id);
    await this.activity.event(row.id, "plugin.updated", `${this.addonLabel(row)} ${file} updated to ${res.file}`, { actor });
    await this.activity.audit(actor, "plugin.update", row.id, { file, versionId });
  }
}

function mcDate() {
  // Minecraft format: 2024-01-31 12:00:00 +0000
  return new Date().toISOString().replace("T", " ").slice(0, 19) + " +0000";
}

/** First lines of the game's answer that mean a command did not run. */
const COMMAND_REFUSED = /^(?:Unknown |Incorrect argument|Expected |No (?:entity|player) was found|That player cannot be found|Invalid |Can't find element|Could not |Cannot |The sound is too far).*/i;

function actionLabel(a: string) {
  return (
    { "whitelist-add": "Whitelisted", "whitelist-remove": "Removed from whitelist:", op: "Granted operator to", deop: "Revoked operator from", kick: "Kicked", ban: "Banned", pardon: "Unbanned" } as Record<string, string>
  )[a] ?? a;
}
