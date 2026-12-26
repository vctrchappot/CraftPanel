import dgram from "node:dgram";
import { setYamlKey } from "@craftpanel/config";
import { BEDROCK_PORT, compatibleModrinthVersions, FLOODGATE_MOD, GEYSER, GEYSER_NETHERNET_BUILD, geyserBuild, VIAVERSION } from "@craftpanel/minecraft-providers";
import { isPortAvailable, lanAddresses } from "@craftpanel/network";
import { conflict, SOFTWARE_INFO, type ServerSoftware } from "@craftpanel/shared";
import type { Actor } from "../activity";
import type { GameService } from "../game";
import { requireOwnEntrance, type ServerRow, type TunnelDeps, type TunnelRow } from "./shared";

/** Where Geyser keeps its settings, and its jar's name on each software. */
const CONFIG: Partial<Record<ServerSoftware, string>> = {
  paper: "plugins/Geyser-Spigot/config.yml",
  purpur: "plugins/Geyser-Spigot/config.yml",
  velocity: "plugins/Geyser-Velocity/config.yml",
  fabric: "config/Geyser-Fabric/config.yml",
  neoforge: "config/Geyser-NeoForge/config.yml",
};
const IS_GEYSER = /\bgeyser-(spigot|velocity|fabric|neoforge)/i;
const IS_FLOODGATE = /floodgate/i;

/** Bedrock players (phones, consoles, Windows) on a Java server, through Geyser and Floodgate. */
export class BedrockService {
  constructor(private d: TunnelDeps, private game: GameService) {}

  unsupported(row: ServerRow): string | null {
    return CONFIG[row.software] ? null : `${SOFTWARE_INFO[row.software].label} runs no plugins or mods`;
  }

  /** Whether Geyser is installed and switched on right now, however it got there. */
  async enabled(row: ServerRow): Promise<boolean> {
    if (this.unsupported(row)) return false;
    return (await this.game.plugins(row)).some((p) => p.enabled && IS_GEYSER.test(`${p.name ?? ""} ${p.file}`));
  }

  async set(row: ServerRow, enabled: boolean, t: TunnelRow | null, actor: Actor) {
    const why = this.unsupported(row);
    if (why) throw conflict("Bedrock players can't join this server", `${why}. Switch it to Paper, Fabric or NeoForge first.`);
    let changed = false;
    if (enabled) {
      await requireOwnEntrance(this.d.proxies, row);
      const port = t?.bedrockPort ?? (await this.freePort(row.id));
      await this.requireCurrentGeyser(row);
      changed = await this.game.ensureAddon(row, { project: GEYSER, match: IS_GEYSER }, actor);
      if (SOFTWARE_INFO[row.software].modLoader) changed = (await this.game.ensureAddon(row, { project: FLOODGATE_MOD, match: IS_FLOODGATE }, actor)) || changed;
      else changed = (await this.game.ensureFloodgatePlugin(row, actor)) || changed;
      if (await this.needsViaVersion(row)) changed = (await this.game.ensureAddon(row, { project: VIAVERSION, match: /viaversion/i }, actor)) || changed;
      await this.d.store.save(row.id, { bedrockPort: port });
      await this.configure(row, { bedrockPort: port, playitBedrockEnabled: t?.playitBedrockEnabled ?? false, playitBedrockAddress: t?.playitBedrockAddress ?? null });
    } else {
      for (const p of await this.game.plugins(row))
        if (p.enabled && [IS_GEYSER, IS_FLOODGATE].some((r) => r.test(`${p.name ?? ""} ${p.file}`))) {
          await this.game.togglePlugin(row, p.file, false, actor);
          changed = true;
        }
      await this.d.store.save(row.id, { bedrockPort: null });
    }
    await this.d.activity.event(row.id, enabled ? "bedrock.enabled" : "bedrock.disabled", enabled ? "Bedrock players can join from the next start (Geyser and Floodgate)" : "Bedrock players are switched off from the next start", { actor });
    await this.d.activity.audit(actor, enabled ? "bedrock.enable" : "bedrock.disable", row.id);
    if (changed && this.d.servers.agent.isRunning(row.id)) this.d.servers.restartRequired.add(row.id);
  }

  /**
   * The settings CraftPanel looks after; Geyser fills in the rest when it starts. Geyser sends players the address to
   * play on, which has to be the tunnel's when there is one, next to the local ones for players at home.
   */
  async configure(row: ServerRow, t: Pick<TunnelRow, "bedrockPort" | "playitBedrockEnabled" | "playitBedrockAddress">) {
    const file = CONFIG[row.software];
    if (!file || !t.bedrockPort) return;
    const sb = this.d.servers.sandbox(row);
    const before = await sb.readTextIfExists(file);
    let text = setYamlKey(before, ["bedrock", "port"], String(t.bedrockPort));
    text = setYamlKey(text, ["bedrock", "transport"], "nethernet");
    text = setYamlKey(text, ["java", "auth-type"], "floodgate");
    const tunnel = t.playitBedrockEnabled ? t.playitBedrockAddress : null;
    // Geyser may have rewritten the list with one entry per line. An address someone entered for their own port forwarding is left alone.
    if (tunnel || advertisesPlayit(text)) {
      const local = lanAddresses().filter((a) => a.kind === "lan").map((a) => `${a.address}:${t.bedrockPort}`);
      text = setYamlKey(text, ["bedrock", "signaling", "advertise-addresses"], tunnel ? JSON.stringify([...local, tunnel]) : "[]");
    }
    if (text === before) return;
    await sb.mkdir(file.slice(0, file.lastIndexOf("/")));
    await sb.writeText(file, text);
  }

  /** Geyser speaks the newest Java version; an older Paper server needs ViaVersion to understand it. */
  private async needsViaVersion(row: ServerRow): Promise<boolean> {
    if (row.software !== "paper" && row.software !== "purpur") return false;
    // The Fabric builds of Geyser list exactly the versions they speak natively.
    const newest = (await compatibleModrinthVersions(GEYSER, null, "mods", "fabric"))[0];
    return !newest?.game_versions.includes(row.mcVersion);
  }

  /** Fabric and NeoForge versions Geyser no longer builds for only have builds today's Bedrock players can't join. */
  private async requireCurrentGeyser(row: ServerRow) {
    const { modLoader, addons, proxy } = SOFTWARE_INFO[row.software];
    if (!modLoader) return;
    const newest = (await compatibleModrinthVersions(GEYSER, proxy ? null : row.mcVersion, addons!, modLoader))[0];
    if (newest && (geyserBuild(newest.version_number) ?? 0) >= GEYSER_NETHERNET_BUILD) return;
    throw conflict(`Geyser has no current version for Minecraft ${row.mcVersion} on ${SOFTWARE_INFO[row.software].label}`, "Use the newest Minecraft version, or a Paper server, which works with older versions too.");
  }

  private async freePort(serverId: string): Promise<number> {
    const used = new Set((await this.d.store.all()).filter((t) => t.serverId !== serverId).map((t) => t.bedrockPort));
    for (let port = BEDROCK_PORT; port < BEDROCK_PORT + 100; port++) if (!used.has(port) && (await isPortAvailable(port)) && (await udpFree(port))) return port;
    throw conflict("No free port for Bedrock players was found");
  }
}

/** Whether Geyser's `advertise-addresses` (in one line or one entry per line) still names a playit.gg tunnel. */
export function advertisesPlayit(yaml: string): boolean {
  const lines = yaml.split("\n").map((l) => l.trim());
  let at = lines.findIndex((l) => l.startsWith("advertise-addresses:"));
  if (at < 0) return false;
  const entries = [lines[at]!];
  const inline = lines[at]!.includes("[");
  while (++at < lines.length && (inline ? !entries.at(-1)!.includes("]") : lines[at]!.startsWith("-"))) entries.push(lines[at]!);
  return entries.some((l) => /\b(?:ply|playit)\.gg/.test(l));
}

function udpFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = dgram.createSocket("udp4");
    s.once("error", () => { s.close(); resolve(false); });
    s.bind(port, "0.0.0.0", () => s.close(() => resolve(true)));
  });
}
