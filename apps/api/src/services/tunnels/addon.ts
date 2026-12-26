import { setTomlKey, setYamlKey } from "@craftpanel/config";
import type { AddonTunnelStatus, ConsoleLine } from "@craftpanel/shared";
import { conflict, SOFTWARE_INFO } from "@craftpanel/shared";
import type { Actor } from "../activity";
import type { GameService } from "../game";
import { OFF, record, requireOwnEntrance, type ServerRow, type TunnelDeps, type TunnelRow } from "./shared";

export type AddonTunnel = "e4mc" | "minekube";

interface Addon {
  label: string;
  /** On Modrinth. */
  project: string;
  match: RegExp;
  column: "e4mcAddress" | "minekubeAddress";
  supports: (row: ServerRow) => boolean;
  needs: string;
}

/**
 * The line has to look exactly as the add-on's own logger writes it, so nobody can plant another address through the
 * chat or `/say`: those come from the server thread or without the add-on's name.
 * "[12:00:00] [quic/INFO]: Domain assigned: …", "[12:00:00 INFO]: [connect] Your public address: …"
 */
const ADDRESS: Record<AddonTunnel, RegExp> = {
  e4mc: /^\[[^\]]*\] \[(?!Server thread)[^\]/]*\/INFO\](?: \[[^\]]*\])?: (?:\([^)]*\) )?Domain assigned: ((?:[a-z0-9-]{1,63}\.){1,5}e4mc\.link)\s*$/i,
  minekube: /^\[[^\]]*INFO\](?:: \[connect\]| \[connect\]:) Your public address: ([a-z0-9-]{1,63}\.play\.minekube\.net)\s*$/i,
};
export const addonAddress = (id: AddonTunnel, text: string): string | null => ADDRESS[id].exec(text)?.[1] ?? null;

const ADDONS: Record<AddonTunnel, Addon> = {
  e4mc: { label: "e4mc", project: "qANg5Jrr", match: /\be4mc/i, column: "e4mcAddress", supports: (r) => SOFTWARE_INFO[r.software].modLoader !== null, needs: "a Fabric or NeoForge server" },
  minekube: { label: "Minekube Connect", project: "minekube-connect", match: /minekube|\bconnect-(spigot|paper|velocity)/i, column: "minekubeAddress", supports: (r) => ["paper", "purpur", "velocity"].includes(r.software), needs: "a Paper, Purpur or Velocity server" },
};

/** Add-ons that connect the server to their own relay and print its address when it starts. */
export class AddonTunnels {
  constructor(private d: TunnelDeps, private game: GameService) {
    d.servers.agent.on("lines", (id: string, lines: ConsoleLine[]) => void this.read(id, lines).catch(() => undefined));
  }

  private async read(serverId: string, lines: ConsoleLine[]) {
    for (const id of ["e4mc", "minekube"] as const) {
      const address = lines.map((l) => addonAddress(id, l.text)).findLast(Boolean);
      if (address) await this.d.store.save(serverId, { [ADDONS[id].column]: address });
    }
  }

  /** Servers that started while the dashboard was away. */
  async sync(rows: Map<string, ServerRow>) {
    for (const row of rows.values()) if (this.offered(row) && this.d.servers.agent.isRunning(row.id)) await this.read(row.id, this.d.servers.agent.history(row.id));
  }

  /** The add-on for this server's software. */
  offered(row: ServerRow): AddonTunnel | null {
    return (["e4mc", "minekube"] as const).find((id) => ADDONS[id].supports(row)) ?? null;
  }

  /** The addresses belong to one run of the server. */
  async beforeStart(row: ServerRow, t: TunnelRow) {
    if (t.e4mcAddress || t.minekubeAddress) await this.d.store.save(row.id, { e4mcAddress: null, minekubeAddress: null });
  }

  private async jar(id: AddonTunnel, row: ServerRow) {
    return (await this.game.plugins(row)).filter((p) => ADDONS[id].match.test(`${p.main ?? ""} ${p.file}`)).sort((a, b) => Number(b.enabled) - Number(a.enabled))[0];
  }

  async enabled(id: AddonTunnel, row: ServerRow): Promise<boolean> {
    return ADDONS[id].supports(row) && !!(await this.jar(id, row))?.enabled;
  }

  /** null: not for this server's software. */
  async status(id: AddonTunnel, row: ServerRow, t: TunnelRow | null): Promise<AddonTunnelStatus | null> {
    if (!ADDONS[id].supports(row)) return null;
    const jar = await this.jar(id, row);
    if (!jar?.enabled) return { ...OFF, installed: !!jar };
    const address = this.address(id, row.id, t);
    if (address) return { state: "online", address, message: null, hint: null, installed: true };
    const waiting = (message: string) => ({ state: "starting" as const, address: null, message, hint: null, installed: true });
    if (this.d.servers.agent.status(row.id) !== "running") return waiting("The address appears once the server has started");
    if (this.d.servers.restartRequired.has(row.id)) return waiting("Restart the server to get an address");
    return waiting(`Waiting for an address from ${ADDONS[id].label}`);
  }

  /** The address of the current run. */
  address(id: AddonTunnel, serverId: string, t: TunnelRow | null): string | null {
    return (this.d.servers.agent.connected && this.d.servers.agent.isRunning(serverId) && t?.[ADDONS[id].column]) || null;
  }

  async set(id: AddonTunnel, row: ServerRow, enabled: boolean, actor: Actor) {
    const a = ADDONS[id];
    if (!a.supports(row)) throw conflict(`${a.label} needs ${a.needs}`);
    if (enabled) {
      await requireOwnEntrance(this.d.proxies, row);
      await this.game.ensureAddon(row, { project: a.project, match: a.match }, actor);
      if (id === "minekube") await this.prepareForMinekube(row, actor);
    } else {
      const jar = await this.jar(id, row);
      if (jar?.enabled) await this.game.togglePlugin(row, jar.file, false, actor);
    }
    await record(this.d, row, actor, enabled ? "opened" : "closed", id, a.label);
  }

  /**
   * Minekube checks accounts at its edge, so Mojang's chat signatures don't reach the server; with them required nobody
   * gets in. Its players all come from one local address, which Bukkit's connection throttle takes for one player.
   */
  private async prepareForMinekube(row: ServerRow, actor: Actor) {
    const sb = this.d.servers.sandbox(row);
    if (row.software === "velocity") {
      const before = await sb.readTextIfExists("velocity.toml");
      const after = setTomlKey(before ?? "", "force-key-authentication", "false");
      if (after !== before) await sb.writeText("velocity.toml", after);
      return;
    }
    if ((await this.game.readProperties(row)).values["enforce-secure-profile"] !== "false") await this.game.updateProperties(row, { "enforce-secure-profile": "false" }, actor);
    const before = await sb.readTextIfExists("bukkit.yml");
    const after = setYamlKey(before, ["settings", "connection-throttle"], "-1");
    if (after !== before) await sb.writeText("bukkit.yml", after);
  }
}
