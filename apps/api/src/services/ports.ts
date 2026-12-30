import { applications, eq, isNotNull, serverTunnels, servers, type Database } from "@craftpanel/database";
import { isPortAvailable, isUdpPortAvailable } from "@craftpanel/network";
import { conflict, LOCAL_HOST, type ApplicationDefinition, type AppPortProtocol } from "@craftpanel/shared";

export interface PortUse { port: number; protocol: AppPortProtocol }
export const portKey = (p: PortUse) => `${p.protocol}:${p.port}`;

/** Ports of this computer an application takes. */
export const publishedPorts = (d: ApplicationDefinition): PortUse[] => d.services.flatMap((s) => s.ports.flatMap((p) => (p.host === null ? [] : [{ port: p.host, protocol: p.protocol }])));

/** Who has which port on this computer; those of applications on other platforms are none of its business. Servers and applications keep theirs while they are stopped. */
export class PortRegistry {
  constructor(private db: Database, private dashboardPort: number) {}

  /** `except`: the application asking, whose own ports are fine. */
  private async taken(except?: string): Promise<Map<string, string>> {
    const out = new Map<string, string>([[`tcp:${this.dashboardPort}`, "the CraftPanel dashboard"]]);
    for (const s of await this.db.select({ name: servers.name, port: servers.port }).from(servers)) out.set(`tcp:${s.port}`, `the server "${s.name}"`);
    const bedrock = await this.db.select({ name: servers.name, port: serverTunnels.bedrockPort }).from(serverTunnels).innerJoin(servers, eq(serverTunnels.serverId, servers.id)).where(isNotNull(serverTunnels.bedrockPort));
    for (const b of bedrock) for (const protocol of ["tcp", "udp"]) out.set(`${protocol}:${b.port}`, `Bedrock players of "${b.name}"`);
    for (const a of await this.db.select({ id: applications.id, name: applications.name, definition: applications.definition }).from(applications).where(eq(applications.hostId, LOCAL_HOST)))
      if (a.id !== except) for (const p of publishedPorts(JSON.parse(a.definition) as ApplicationDefinition)) out.set(portKey(p), `the application "${a.name}"`);
    return out;
  }

  /** The application that holds a TCP port, for new servers. */
  async applicationOn(port: number): Promise<string | null> {
    for (const a of await this.db.select({ name: applications.name, definition: applications.definition }).from(applications).where(eq(applications.hostId, LOCAL_HOST)))
      if (publishedPorts(JSON.parse(a.definition) as ApplicationDefinition).some((p) => p.protocol === "tcp" && p.port === port)) return a.name;
    return null;
  }

  private free(p: PortUse) { return p.protocol === "udp" ? isUdpPortAvailable(p.port) : isPortAvailable(p.port); }

  /** Refuses ports somebody else has. `mine`: ports this application's containers listen on already. */
  async check(wanted: PortUse[], o: { application?: string; mine?: PortUse[] } = {}) {
    const taken = await this.taken(o.application);
    const mine = new Set((o.mine ?? []).map(portKey));
    for (const p of wanted) {
      const owner = taken.get(portKey(p));
      const busy = owner ?? (!mine.has(portKey(p)) && !(await this.free(p)) ? "another program on this computer" : null);
      if (busy) throw conflict(`Port ${p.port} is used by ${busy}`, `Choose another one, for example ${await this.suggest(p, o.application)}.`);
    }
  }

  /** The wanted port or the next free one. */
  async suggest(wanted: PortUse, application?: string): Promise<number> {
    const taken = await this.taken(application);
    // Ports below 1024 often belong to the system.
    const from = wanted.port < 1024 ? wanted.port + 8000 : wanted.port;
    for (let port = from; port < Math.min(from + 200, 65536); port++) if (!taken.has(portKey({ ...wanted, port })) && (await this.free({ ...wanted, port }))) return port;
    throw conflict("No free port was found");
  }
}
