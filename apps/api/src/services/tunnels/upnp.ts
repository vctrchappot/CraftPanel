import dns from "node:dns/promises";
import { addMapping, deleteMapping, externalAddress, findGateway, getMapping, hostPort, isPrivateAddress, UpnpError, type Gateway, type PortProtocol } from "@craftpanel/network";
import { conflict, type TunnelStatus } from "@craftpanel/shared";
import { SYSTEM_ACTOR, type Actor } from "../activity";
import { OFF, Queues, record, requireOwnEntrance, target, type ServerRow, type TunnelDeps, type TunnelRow } from "./shared";

/** The router forgets a mapping after an hour unless it is renewed, so nothing stays open when CraftPanel is gone. */
const LEASE_S = 3600;
const RENEW_MS = 20 * 60_000;
const OURS = "CraftPanel";

type Port = { protocol: PortProtocol; port: number };
const parsePorts = (s: string): Port[] => s.split(",").filter(Boolean).map((p) => ({ protocol: p.split(":")[0] as PortProtocol, port: Number(p.split(":")[1]) }));

/** Port forwarding on the home router through UPnP, only for servers where someone switched it on. */
export class PortMapper {
  private states = new Map<string, TunnelStatus>();
  private mapped = new Map<string, Port[]>();
  private gateway: Gateway | null = null;
  private timer: NodeJS.Timeout | null = null;
  private queues = new Queues();

  constructor(private d: TunnelDeps, private opts: { ssdp?: { address: string; port: number } } = {}) {}

  status(t: TunnelRow | null): TunnelStatus {
    if (!t?.upnpEnabled) return OFF;
    return this.states.get(t.serverId) ?? { state: "starting", address: null, message: "Asking your router", hint: null };
  }

  /** Renews everything that is switched on, now and from time to time. */
  sync(rows: Map<string, ServerRow>) {
    if (this.timer) clearInterval(this.timer);
    const renew = async (known?: Map<string, ServerRow>) => {
      const now = known ?? new Map((await this.d.servers.rows()).map((r) => [r.id, r]));
      for (const t of await this.d.store.all()) if (t.upnpEnabled && now.has(t.serverId)) await this.map(now.get(t.serverId)!).catch(() => undefined);
    };
    void renew(rows).catch(() => undefined);
    this.timer = setInterval(() => void renew().catch(() => undefined), RENEW_MS);
    this.timer.unref();
  }

  /** Mappings stay for the players of running servers; the next dashboard renews them, or they run out. */
  reset() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.states.clear();
    this.gateway = null;
  }

  async set(row: ServerRow, enabled: boolean, actor: Actor) {
    if (enabled) {
      await requireOwnEntrance(this.d.proxies, row);
      if (/^(127\.|::1$)/.test(row.bindAddress)) throw conflict("This server only accepts connections from this computer", "Set the bind address to all interfaces first and restart the server.");
      await this.d.store.save(row.id, { upnpEnabled: true });
      this.states.delete(row.id);
      await this.map(row);
    } else {
      await this.release(row.id);
      await this.d.store.save(row.id, { upnpEnabled: false });
      this.states.delete(row.id);
    }
    await record(this.d, row, actor, enabled ? "opened" : "closed", "upnp", "router port forwarding");
  }

  /** The server's ports changed. */
  async follow(row: ServerRow) {
    if ((await this.d.store.row(row.id))?.upnpEnabled) await this.map(row);
  }

  /** The server was deleted, and its row with it. */
  async forget(serverId: string) {
    this.states.delete(serverId);
    const ports = this.mapped.get(serverId);
    this.mapped.delete(serverId);
    if (ports) await this.unmap(ports).catch(() => undefined);
  }

  private map(row: ServerRow): Promise<void> {
    return this.queues.run(row.id, async () => {
      const t = await this.d.store.row(row.id);
      if (!t?.upnpEnabled) return;
      const before = this.states.get(row.id);
      try {
        const g = await this.findGateway();
        const host = target(row).host;
        if (host !== "127.0.0.1" && host !== g.localAddress) throw new UpnpError("bind", `The server listens on ${host}, which your router doesn't reach`);
        const ip = await externalAddress(g);
        if (ip && isPrivateAddress(ip)) throw new UpnpError("nat", "Your router has no public address of its own");
        if (!ip) throw new UpnpError("offline", "Your router has no internet connection");
        const wanted: Port[] = [{ protocol: "TCP", port: row.port }, ...(t.bedrockPort ? (["TCP", "UDP"] as const).map((protocol) => ({ protocol, port: t.bedrockPort! })) : [])];
        const stale = parsePorts(t.upnpPorts).filter((p) => !wanted.some((w) => w.protocol === p.protocol && w.port === p.port));
        await this.unmap(stale);
        let permanent = false;
        const mapped: Port[] = [];
        for (const w of wanted) {
          const existing = await getMapping(g, w.protocol, w.port);
          if (existing && existing.client !== g.localAddress) throw new UpnpError("taken", `Your router already forwards port ${w.port} to another device (${existing.client})`);
          // A rule the person made stays theirs: it does the job, and switching this off must not delete it.
          if (existing && existing.port === w.port && !existing.description.startsWith(OURS)) continue;
          permanent = !(await addMapping(g, { protocol: w.protocol, externalPort: w.port, internalPort: w.port, internalClient: g.localAddress, description: `${OURS} ${w.port}` }, LEASE_S)) || permanent;
          mapped.push(w);
        }
        this.mapped.set(row.id, mapped);
        await this.d.store.save(row.id, { upnpPorts: mapped.map((p) => `${p.protocol}:${p.port}`).join(",") });
        this.states.set(row.id, { state: "online", address: await this.publicName(ip, row.port), message: permanent ? "Your router keeps this until you turn it off here." : null, hint: null });
      } catch (err) {
        this.gateway = null;
        const status = { state: "error" as const, address: null, ...explainUpnp(err, row.port) };
        this.states.set(row.id, status);
        if (before?.state === "online") await this.d.activity.event(row.id, "tunnel.failed", `Port forwarding: ${status.message}. Players may not reach the server from the internet.`, { level: "warn", actor: SYSTEM_ACTOR }).catch(() => undefined);
      }
    });
  }

  /** The dynamic DNS name when it leads here; it still works after the provider changed the IP address. */
  private async publicName(ip: string, port: number): Promise<string> {
    const s = await this.d.settings.get();
    const name = s.ddnsProvider !== "none" ? s.ddnsDomain : "";
    const found = name ? await dns.resolve4(name).catch(() => [] as string[]) : [];
    const host = found.includes(ip) ? name : ip;
    return port === 25565 ? host : hostPort(host, port);
  }

  private release(serverId: string): Promise<void> {
    return this.queues.run(serverId, async () => {
      const ports = parsePorts((await this.d.store.row(serverId))?.upnpPorts ?? "");
      if (!ports.length) return;
      try {
        await this.unmap(ports);
      } catch (err) {
        throw conflict("Your router didn't answer, so the port may still be open", `${(err as Error).message}. Try again, or remove the rule in your router's settings.`);
      }
      this.mapped.delete(serverId);
      await this.d.store.save(serverId, { upnpPorts: "" });
    });
  }

  /** Deletes only entries CraftPanel made for this computer. */
  private async unmap(ports: Port[]) {
    if (!ports.length) return;
    const g = await this.findGateway();
    for (const p of ports) {
      const m = await getMapping(g, p.protocol, p.port);
      if (m && m.client === g.localAddress && m.description.startsWith(OURS)) await deleteMapping(g, p.protocol, p.port);
    }
  }

  private async findGateway(): Promise<Gateway> {
    return (this.gateway ??= await findGateway({ ssdp: this.opts.ssdp }));
  }
}

export function explainUpnp(err: unknown, port: number): { message: string; hint: string } {
  const code = err instanceof UpnpError ? err.code : "";
  const message = (err as Error).message;
  switch (code) {
    case "no-router":
    case "unreachable":
      return { message, hint: "Switch on UPnP in your router's settings (it is often off), or add the rule there yourself with the steps below." };
    case "nat":
      return { message, hint: "It sits behind another router or your provider's shared address (CGNAT), so port forwarding can't work. Use playit.gg instead." };
    case "taken":
    case "718":
      return { message: code === "718" ? `Your router already uses port ${port} for another device` : message, hint: "Change this server's port, or remove the other rule in your router." };
    case "606":
      return { message: "Your router doesn't let devices open ports", hint: "Allow it for this computer in the router's settings (some call it \"permit independent port sharing\")." };
    case "bind":
      return { message, hint: "Set the bind address to all interfaces and restart the server." };
    default:
      return { message, hint: "Add the rule in your router's settings with the steps below instead." };
  }
}
