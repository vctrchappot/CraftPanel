import type { ConsoleLine, TunnelStatus } from "@craftpanel/shared";
import { conflict, SOFTWARE_INFO } from "@craftpanel/shared";
import type { Actor } from "../activity";
import type { GameService } from "../game";
import { OFF, record, requireOwnEntrance, type ServerRow, type TunnelDeps, type TunnelRow } from "./shared";

const PROJECT = "qANg5Jrr";
const MATCH = /\be4mc/i;

/**
 * The domain in "[12:00:00] [e4mc/INFO]: Domain assigned: brave-fox.eu.e4mc.link". The message has to follow the log
 * prefix directly, so nobody can plant another address through the chat.
 */
export function e4mcDomain(text: string): string | null {
  return /^(?:\[[^\]]*\]\s*)*:?\s*(?:\([^)]*\)\s*)?Domain assigned: ((?:[a-z0-9-]+\.)+e4mc\.link)\s*$/i.exec(text)?.[1] ?? null;
}

/** e4mc: a mod that connects the server to its own relay and prints a new address at every start. */
export class E4mcService {
  constructor(private d: TunnelDeps, private game: GameService) {
    d.servers.agent.on("lines", (id: string, lines: ConsoleLine[]) => void this.read(id, lines).catch(() => undefined));
  }

  private async read(id: string, lines: ConsoleLine[]) {
    const domain = lines.map((l) => e4mcDomain(l.text)).findLast(Boolean);
    if (domain) await this.d.store.save(id, { e4mcAddress: domain });
  }

  /** Servers that started while the dashboard was away. */
  async sync(rows: Map<string, ServerRow>) {
    for (const row of rows.values()) if (this.supported(row) && this.d.servers.agent.isRunning(row.id)) await this.read(row.id, this.d.servers.agent.history(row.id));
  }

  supported(row: ServerRow) { return SOFTWARE_INFO[row.software].modLoader !== null; }

  private async mod(row: ServerRow) {
    return (await this.game.plugins(row)).filter((p) => MATCH.test(`${p.main ?? ""} ${p.file}`)).sort((a, b) => Number(b.enabled) - Number(a.enabled))[0];
  }

  async status(row: ServerRow, t: TunnelRow | null): Promise<(TunnelStatus & { installed: boolean }) | null> {
    if (!this.supported(row)) return null;
    const mod = await this.mod(row);
    if (!mod?.enabled) return { ...OFF, installed: !!mod };
    const address = this.address(row.id, t);
    if (address) return { state: "online", address, message: null, hint: null, installed: true };
    if (this.d.servers.agent.status(row.id) !== "running") return { state: "starting", address: null, message: "The address appears once the server has started", hint: null, installed: true };
    if (this.d.servers.restartRequired.has(row.id)) return { state: "starting", address: null, message: "Restart the server to get an address", hint: null, installed: true };
    return { state: "starting", address: null, message: "Waiting for an address from e4mc", hint: null, installed: true };
  }

  /** The address of the current run. */
  address(id: string, t: TunnelRow | null): string | null {
    return t?.e4mcAddress && this.d.servers.agent.connected && this.d.servers.agent.isRunning(id) ? t.e4mcAddress : null;
  }

  async set(row: ServerRow, enabled: boolean, actor: Actor) {
    if (!this.supported(row)) throw conflict("e4mc needs a Fabric or NeoForge server");
    if (enabled) {
      await requireOwnEntrance(this.d.proxies, row);
      await this.game.ensureAddon(row, { project: PROJECT, match: MATCH }, actor);
    } else {
      const mod = await this.mod(row);
      if (mod?.enabled) await this.game.togglePlugin(row, mod.file, false, actor);
    }
    await record(this.d, row, actor, enabled ? "opened" : "closed", "e4mc", "e4mc");
  }
}
