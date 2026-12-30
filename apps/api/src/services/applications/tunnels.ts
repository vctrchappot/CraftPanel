import fsp from "node:fs/promises";
import path from "node:path";
import { and, applicationTunnels, eq, serverTunnels, servers, type Database } from "@craftpanel/database";
import { addMapping, deleteMapping, externalAddress, findGateway, getMapping, hostPort, isPrivateAddress, UpnpError, VPS_READY, vpsSshArgs, type Gateway, type PortProtocol } from "@craftpanel/network";
import type { TunnelSpec } from "@craftpanel/server-runtime";
import { badRequest, conflict, notFound, type ApplicationPort, type ApplicationTunnelInfo } from "@craftpanel/shared";
import { SYSTEM_ACTOR, type Actor } from "../activity";
import type { SettingsService } from "../settings";
import type { TunnelService } from "../tunnels/index";
import { Queues, RETRY_DELAYS_MS, retryHint } from "../tunnels/shared";
import { canConnect, explainSsh } from "../tunnels/ssh";
import { specKey } from "../tunnels/supervisor";
import { explainUpnp } from "../tunnels/upnp";
import { parseDefinition, type ApplicationRow, type ApplicationService } from "./service";

type Row = typeof applicationTunnels.$inferSelect;
type Status = Pick<ApplicationTunnelInfo, "state" | "address" | "message" | "hint">;
interface Live { status: Status; key: string | null; failures: number; retry: NodeJS.Timeout | null; output: string[] }

const LEASE_S = 3600;
const RENEW_MS = 20 * 60_000;
const OURS = "CraftPanel";
const keyOf = (t: Pick<Row, "applicationId" | "port" | "provider">) => `${t.provider}:${t.applicationId}:${t.port}`;

/**
 * Internet access of single application ports: the own relay server (TCP), the home router (UPnP), or an address
 * somebody entered. Uses the same relay, key and tunnel processes as the game servers.
 */
export class ApplicationTunnels {
  private live = new Map<string, Live>();
  private queues = new Queues();
  private gateway: Gateway | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(private db: Database, private apps: ApplicationService, private tunnels: TunnelService, private settings: SettingsService, private dir: string, private o: { ssdp?: { address: string; port: number }; probe?: (host: string, port: number) => Promise<boolean> } = {}) {
    tunnels.hooks.sync.push(() => this.sync());
    tunnels.hooks.relayChanged.push(() => this.relayChanged());
    apps.hooks.changed.push((row) => this.follow(row));
    apps.hooks.deleted.push(async (id) => { for (const t of await this.of(id)) await this.off(t).catch(() => undefined); });
  }

  private of(id: string): Promise<Row[]> { return this.db.select().from(applicationTunnels).where(eq(applicationTunnels.applicationId, id)); }
  private port(row: ApplicationRow, key: string): ApplicationPort | null {
    return parseDefinition(row).services.flatMap((s) => s.ports).find((p) => p.host !== null && `${p.protocol}:${p.host}` === key) ?? null;
  }

  /** Opens what is switched on; tunnels that kept running in the runtime are picked up. */
  async sync() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => void this.renew().catch(() => undefined), RENEW_MS);
    this.timer.unref();
    if (!(await this.apps.enabled())) return;
    for (const t of await this.db.select().from(applicationTunnels)) {
      if (t.provider === "vps") await this.openVps(t);
      // The router may take long to answer.
      else if (t.provider === "upnp") void this.map(t);
    }
  }

  private async renew() {
    if (await this.apps.enabled()) for (const t of await this.db.select().from(applicationTunnels)) if (t.provider === "upnp") await this.map(t);
  }

  /** The section was switched off: nothing stays reachable that no longer shows. What was on comes back with it. */
  async suspend() {
    for (const t of await this.db.select().from(applicationTunnels)) await this.off(t).catch(() => undefined);
    this.reset();
  }

  reset() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const l of this.live.values()) if (l.retry) clearTimeout(l.retry);
    this.live.clear();
    this.gateway = null;
  }

  async list(id: string): Promise<ApplicationTunnelInfo[]> {
    return (await this.of(id)).map((t) => ({ port: t.port, provider: t.provider, publicPort: t.publicPort, ...(t.provider === "manual" ? { state: "online" as const, address: t.address, message: null, hint: null } : (this.live.get(keyOf(t))?.status ?? { state: "starting" as const, address: null, message: null, hint: null })) }));
  }

  async set(id: string, o: { port: string; provider: Row["provider"]; enabled: boolean; publicPort?: number; address?: string }, actor: Actor) {
    const row = await this.apps.row(id);
    const existing = (await this.of(id)).find((t) => t.port === o.port && t.provider === o.provider);
    if (!o.enabled) {
      if (!existing) return;
      await this.off(existing);
      await this.db.delete(applicationTunnels).where(and(eq(applicationTunnels.applicationId, id), eq(applicationTunnels.port, o.port), eq(applicationTunnels.provider, o.provider)));
    } else {
      const p = this.port(row, o.port);
      if (!p) throw notFound("Port");
      const publicPort = o.provider === "vps" ? (o.publicPort ?? p.host!) : null;
      if (o.provider === "vps") {
        if (p.protocol === "udp") throw conflict("The own relay server carries only TCP", "Use your router (UPnP) for this port.");
        if (!(await this.settings.get()).tunnelVps) throw conflict("Set up your own server first", "On the Network tab of any game server.");
        await this.checkPublicPort(publicPort!, id, o.port);
      } else if (o.provider === "upnp" && p.exposure !== "network") throw conflict("This port is only open to this computer", "Open it to your network first (Settings → Ports).");
      else if (o.provider === "manual" && !/^[\w.[\]:/-]{3,253}$/.test(o.address ?? "")) throw badRequest("Enter the address people use, for example app.example.com");
      const t: Row = { applicationId: id, port: o.port, provider: o.provider, publicPort, address: o.provider === "manual" ? o.address! : null, mapped: existing?.mapped ?? null };
      await this.db.insert(applicationTunnels).values(t).onConflictDoUpdate({ target: [applicationTunnels.applicationId, applicationTunnels.port, applicationTunnels.provider], set: { publicPort: t.publicPort, address: t.address } });
      if (o.provider === "vps") await this.openVps(t);
      else if (o.provider === "upnp") await this.map(t);
    }
    const label = { vps: "own server", upnp: "router port forwarding", manual: "own address" }[o.provider];
    await this.apps.activity.event(null, o.enabled ? "tunnel.opened" : "tunnel.closed", `${row.name}: internet access for port ${o.port.split(":")[1]} (${label}) turned ${o.enabled ? "on" : "off"}`, { actor, applicationId: id });
    await this.apps.activity.audit(actor, o.enabled ? "application.tunnel_open" : "application.tunnel_close", id, { port: o.port, provider: o.provider });
  }

  /** Who uses a port of the relay already. */
  private async checkPublicPort(port: number, id: string, key: string) {
    const server = (await this.db.select({ name: servers.name, port: servers.port, vpsPort: serverTunnels.vpsPort }).from(serverTunnels).innerJoin(servers, eq(serverTunnels.serverId, servers.id)).where(eq(serverTunnels.vpsEnabled, true))).find((s) => (s.vpsPort ?? s.port) === port);
    const app = (await this.db.select().from(applicationTunnels).where(and(eq(applicationTunnels.provider, "vps"), eq(applicationTunnels.publicPort, port)))).find((t) => t.applicationId !== id || t.port !== key);
    if (server || app) throw conflict(`Port ${port} on your server is already used by "${server?.name ?? (await this.apps.row(app!.applicationId)).name}"`, "Choose another public port.");
  }

  /** The application's ports changed: tunnels of ports that are gone close. */
  private async follow(row: ApplicationRow) {
    for (const t of await this.of(row.id)) {
      const p = this.port(row, t.port);
      if (p && (t.provider !== "upnp" || p.exposure === "network")) continue;
      await this.off(t).catch(() => undefined);
      await this.db.delete(applicationTunnels).where(and(eq(applicationTunnels.applicationId, t.applicationId), eq(applicationTunnels.port, t.port), eq(applicationTunnels.provider, t.provider)));
      await this.apps.activity.event(null, "tunnel.closed", `${row.name}: internet access for port ${t.port.split(":")[1]} turned off, because the port is no longer published`, { level: "warn", applicationId: row.id });
    }
  }

  private async relayChanged() {
    const relay = (await this.settings.get()).tunnelVps;
    for (const t of await this.db.select().from(applicationTunnels).where(eq(applicationTunnels.provider, "vps"))) {
      await this.off(t);
      if (relay) await this.openVps(t);
      else await this.db.delete(applicationTunnels).where(and(eq(applicationTunnels.applicationId, t.applicationId), eq(applicationTunnels.port, t.port), eq(applicationTunnels.provider, "vps")));
    }
  }

  private async off(t: Row) {
    const key = keyOf(t);
    const l = this.live.get(key);
    if (l?.retry) clearTimeout(l.retry);
    this.live.delete(key);
    if (t.provider === "vps") await this.tunnels.processes.close(this.processId(t));
    if (t.provider === "upnp") await this.unmap(t);
  }

  // ---- own relay server ---------------------------------------------------------------

  /** Ids of tunnel processes allow no further colon. */
  private processId(t: Row) { return `appvps:${t.applicationId}-${t.port.replace(":", "-")}`; }

  private async openVps(t: Row) {
    const relay = (await this.settings.get()).tunnelVps;
    if (!relay) return;
    const port = Number(t.port.split(":")[1]);
    const spec: TunnelSpec = { program: "ssh", args: vpsSshArgs({ host: "127.0.0.1", port }, relay, t.publicPort ?? port, { knownHostsFile: path.join(this.dir, "known_hosts_vps"), keyFile: "{file:key}" }), files: { key: (await this.tunnels.ssh.key()).privateKey }, keep: [VPS_READY] };
    const key = specKey(spec);
    const id = keyOf(t);
    const before = this.live.get(id);
    if (before?.retry) clearTimeout(before.retry);
    const l: Live = { status: { state: "starting", address: null, message: "Connecting to your server", hint: null }, key, failures: before?.failures ?? 0, retry: null, output: [] };
    this.live.set(id, l);
    const current = () => this.live.get(id) === l;
    const ready = async () => {
      const reachable = await (this.o.probe ?? canConnect)(relay.host, t.publicPort ?? port);
      if (!current() || l.status.state === "error" && l.status.address === null) return;
      const address = hostPort(relay.address || relay.host, t.publicPort ?? port);
      if (reachable) { l.failures = 0; l.status = { state: "online", address, message: null, hint: null }; return; }
      l.status = { state: "error", address, message: `The tunnel is open, but port ${t.publicPort ?? port} on your server can't be reached`, hint: `Allow TCP port ${t.publicPort ?? port} in the server's firewall, and in the provider's if it has one.` };
      l.retry = setTimeout(() => void ready().catch(() => undefined), 15_000);
      l.retry.unref();
    };
    const ended = (error: string | null) => {
      if (!current()) return;
      if (l.retry) clearTimeout(l.retry);
      const why = error === "ENOENT" ? { message: "This computer has no SSH client", hint: "Install it, for example with: sudo apt install openssh-client." } : explainSsh("vps", l.output, error);
      const delay = RETRY_DELAYS_MS[Math.min(l.failures++, RETRY_DELAYS_MS.length - 1)]!;
      l.status = { state: "error", address: null, message: why.message, hint: `${why.hint} ${retryHint(delay)}` };
      if (l.failures === 3) void this.apps.activity.event(null, "tunnel.failed", `${why.message}. The application's internet address doesn't work right now.`, { level: "warn", actor: SYSTEM_ACTOR, applicationId: t.applicationId }).catch(() => undefined);
      l.retry = setTimeout(() => { if (current()) void this.openVps(t).catch(() => undefined); }, delay);
      l.retry.unref();
    };
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.tunnels.processes.run(this.processId(t), key, spec, {
      line: ({ text }) => { if (!current()) return; l.output = [...l.output, text].slice(-60); if (l.status.state === "starting" && text.includes(VPS_READY)) void ready().catch(() => undefined); },
      exit: (p) => ended(p.exit?.error ?? null),
    }).catch((err: Error) => ended(err.message));
  }

  // ---- router ---------------------------------------------------------------------------------

  private map(t: Row): Promise<void> {
    const key = keyOf(t);
    const l: Live = this.live.get(key) ?? { status: { state: "starting", address: null, message: "Asking your router", hint: null }, key: null, failures: 0, retry: null, output: [] };
    this.live.set(key, l);
    return this.queues.run("router", async () => {
      if (this.live.get(key) !== l) return;
      const [name, number] = t.port.split(":") as [string, string];
      const protocol = name.toUpperCase() as PortProtocol;
      const port = Number(number);
      const before = l.status.state;
      try {
        const g = (this.gateway ??= await findGateway({ ssdp: this.o.ssdp }));
        const ip = await externalAddress(g);
        if (!ip) throw new UpnpError("offline", "Your router has no internet connection");
        if (isPrivateAddress(ip)) throw new UpnpError("nat", "Your router has no public address of its own");
        const existing = await getMapping(g, protocol, port);
        if (existing && existing.client !== g.localAddress) throw new UpnpError("taken", `Your router already forwards port ${port} to another device (${existing.client})`);
        // A rule somebody made by hand does the job and stays theirs.
        if (!existing || existing.port !== port || existing.description.startsWith(OURS)) {
          await addMapping(g, { protocol, externalPort: port, internalPort: port, internalClient: g.localAddress, description: `${OURS} ${port}` }, LEASE_S);
          await this.db.update(applicationTunnels).set({ mapped: t.port }).where(and(eq(applicationTunnels.applicationId, t.applicationId), eq(applicationTunnels.port, t.port), eq(applicationTunnels.provider, "upnp")));
        }
        l.status = { state: "online", address: hostPort(ip, port), message: null, hint: null };
      } catch (err) {
        this.gateway = null;
        l.status = { state: "error", address: null, ...explainUpnp(err, port) };
        if (before === "online") await this.apps.activity.event(null, "tunnel.failed", `Port forwarding: ${l.status.message}`, { level: "warn", actor: SYSTEM_ACTOR, applicationId: t.applicationId }).catch(() => undefined);
      }
    });
  }

  private unmap(t: Row): Promise<void> {
    return this.queues.run("router", async () => {
      const [saved] = await this.db.select().from(applicationTunnels).where(and(eq(applicationTunnels.applicationId, t.applicationId), eq(applicationTunnels.port, t.port), eq(applicationTunnels.provider, "upnp")));
      if (!(saved ?? t).mapped) return;
      const [name, port] = t.port.split(":") as [string, string];
      try {
        const g = (this.gateway ??= await findGateway({ ssdp: this.o.ssdp }));
        const m = await getMapping(g, name.toUpperCase() as PortProtocol, Number(port));
        if (m && m.client === g.localAddress && m.description.startsWith(OURS)) await deleteMapping(g, name.toUpperCase() as PortProtocol, Number(port));
      } catch (err) {
        this.gateway = null;
        throw conflict("Your router didn't answer, so the port may still be open", `${(err as Error).message}. Try again, or remove the rule in your router's settings; it runs out after an hour.`);
      }
    });
  }
}
