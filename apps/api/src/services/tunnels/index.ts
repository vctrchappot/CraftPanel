import { execFile, type spawn } from "node:child_process";
import path from "node:path";
import { paperProxyProtocol, velocityProxyProtocol } from "@craftpanel/config";
import type { Database } from "@craftpanel/database";
import { EXTERNAL_SERVICES, ExternalChecker, fetchPublicIp, isCgnatIPv4, isLinkLocal, isLoopback, isPrivateIPv4, parseTailscaleStatus, pingMinecraft, splitAddress, tailscaleCommands, vpsSetupScript, type ExternalAnswer, type ExternalServiceId, type TailscaleState, type VpsConfig } from "@craftpanel/network";
import { conflict, CRAFTPANEL_VERSION, SOFTWARE_INFO, type ExternalCheck, type ExternalCheckTarget, type PublicAddress, type ServerTunnels, type TunnelProviderId, type TunnelTest } from "@craftpanel/shared";
import { SYSTEM_ACTOR, type ActivityService, type Actor } from "../activity";
import type { GameService } from "../game";
import { paperHasGlobalConfig, type ProxyService } from "../proxy";
import type { ServerService } from "../servers";
import type { SettingsService } from "../settings";
import { AddonTunnels, type AddonTunnel } from "./addon";
import { BedrockService } from "./bedrock";
import { PlayitTunnels } from "./playit";
import { target, TunnelStore, type ServerRow, type TunnelDeps, type TunnelRow } from "./shared";
import { SshTunnels, type SshProvider } from "./ssh";
import { TunnelSupervisor } from "./supervisor";
import { PortMapper } from "./upnp";

/** Replaced by tests. */
export interface TunnelOverrides {
  fetch?: typeof fetch;
  /** Starts tunnel programs when the dashboard runs them itself. */
  spawn?: typeof spawn;
  /** Skips the download and runs this program from the tunnels folder as the playit agent. */
  agentPath?: string;
  claimPollMs?: number;
  /** Pause before asking playit.gg for a tunnel again while it doesn't know the agent yet. */
  createRetryMs?: number;
  /** Where routers are looked for. */
  ssdp?: { address: string; port: number };
  /** Whether a public port answers. */
  probe?: (host: string, port: number) => Promise<boolean>;
  tailscale?: () => Promise<TailscaleState | null>;
  ping?: typeof pingMinecraft;
  external?: ExternalChecker;
  publicIp?: () => Promise<string>;
}

const LABELS: Record<Exclude<TunnelProviderId, "manual">, string> & { manual: string } = {
  playit: "Internet (playit.gg)",
  pinggy: "Internet (Pinggy, temporary)",
  ngrok: "Internet (ngrok)",
  vps: "Internet (own server)",
  upnp: "Internet (your router)",
  e4mc: "Internet (e4mc, until the next restart)",
  minekube: "Internet (Minekube Connect)",
  manual: "Internet (own tunnel)",
};
const NOT_FORWARDED = "Check the rule in your router and this computer's firewall. If Check public IP & CGNAT reports carrier-grade NAT, port forwarding can't work; use playit.gg instead.";
const OUTSIDE_HINTS: Partial<Record<ExternalCheckTarget, string>> = {
  public: NOT_FORWARDED,
  upnp: NOT_FORWARDED,
  vps: "Check that the port is open in the rented server's firewall.",
  manual: "Check that your tunnel program is running and the address is right.",
};
const PAPER_GLOBAL = "config/paper-global.yml";

/** Every way players from outside reach a server: tunnels, port forwarding and Bedrock support (Network tab). */
export class TunnelService {
  readonly playit: PlayitTunnels;
  readonly ssh: SshTunnels;
  readonly upnp: PortMapper;
  readonly bedrock: BedrockService;
  readonly addons: AddonTunnels;
  readonly hooks = {
    /** Others claim their tunnels here, before those nobody wants are closed. */
    sync: [] as (() => Promise<void>)[],
    relayChanged: [] as (() => Promise<void>)[],
  };
  private external: ExternalChecker;
  private d: TunnelDeps;
  private stopped = true;
  private tailscale: { at: number; value: Promise<TailscaleState | null> } | null = null;

  constructor(deps: { db: Database; servers: ServerService; proxies: ProxyService; game: GameService; settings: SettingsService; activity: ActivityService; dataDir: string }, private opts: TunnelOverrides = {}) {
    const { servers, proxies, settings, activity, game } = deps;
    const d: TunnelDeps = { servers, proxies, settings, activity, store: new TunnelStore(deps.db), processes: new TunnelSupervisor(servers.agent, deps.dataDir, { spawn: opts.spawn }), dir: path.join(deps.dataDir, "tunnels") };
    this.d = d;
    this.playit = new PlayitTunnels(d, {
      ...opts,
      // Geyser tells Bedrock players the tunnel's address and reads it when it starts.
      addressed: (kind, id) => {
        if (kind === "bedrock" && servers.agent.isRunning(id)) servers.restartRequired.add(id);
      },
    });
    this.ssh = new SshTunnels(d, opts);
    this.upnp = new PortMapper(d, opts);
    this.bedrock = new BedrockService(d, game);
    this.addons = new AddonTunnels(d, game);
    this.external = opts.external ?? new ExternalChecker({ userAgent: `CraftPanel/${CRAFTPANEL_VERSION}` });
    servers.hooks.deleted.push(async (id) => {
      await this.ssh.forget(id);
      await this.playit.forget(id);
      await this.upnp.forget(id);
    });
    // A changed port applies at the next start, so that is when tunnels follow. While the server is off nothing
    // listens on the old port, and another server may take it, so they move at once.
    servers.hooks.addressChanged.push(async (row) => {
      if (!servers.agent.isRunning(row.id)) this.follow(row);
    });
    servers.hooks.beforeStart.push((row) => this.beforeStart(row));
    servers.agent.on("connection", (up: boolean) => {
      if (up && !this.stopped) void this.sync().catch(() => undefined);
    });
  }

  /** Tunnel programs, shared with the hosted applications. */
  get processes() { return this.d.processes; }

  async start() {
    this.stopped = false;
    // Otherwise the connection event does it.
    if (this.d.servers.agent.connected) await this.sync();
  }

  /** Opens what is switched on. Tunnels that kept running in the runtime are picked up, not reopened. */
  private async sync() {
    const rows = new Map((await this.d.servers.rows()).map((r) => [r.id, r]));
    await this.ssh.key();
    await this.playit.sync();
    await this.ssh.sync(rows);
    this.upnp.sync(rows);
    await this.addons.sync(rows);
    for (const hook of this.hooks.sync) await hook().catch(() => undefined);
    await this.d.processes.closeUnclaimed();
  }

  /**
   * For a dashboard shutdown. Tunnels in the runtime stay open for the players on them; `all` closes those too. What
   * is switched on stays switched on for the next start.
   */
  async stop(all = false) {
    this.stopped = true;
    this.playit.reset();
    this.ssh.reset();
    this.upnp.reset();
    await this.d.processes.stop(all);
  }

  private follow(row: ServerRow, proxyProtocolChanged = false) {
    this.playit.follow(row, proxyProtocolChanged);
    void this.ssh.follow(row).catch(() => undefined);
    void this.upnp.follow(row).catch(() => undefined);
  }

  private async beforeStart(row: ServerRow) {
    let t = await this.d.store.row(row.id);
    if (!t) return;
    await this.addons.beforeStart(row, t);
    if (t.bedrockPort) await this.bedrock.configure(row, t);
    // The software may have been switched to one that can't read the header; it would refuse every player.
    if (t.realIps && this.realIpsUnsupported(row)) {
      await this.setRealIps(row, false, SYSTEM_ACTOR);
      t = (await this.d.store.row(row.id))!;
    }
    const wanted = t.realIps;
    if (wanted || t.realIpsApplied) await this.writeProxyProtocol(row, wanted);
    const changed = wanted !== t.realIpsApplied;
    if (changed) {
      await this.d.store.save(row.id, { realIpsApplied: wanted });
      t = (await this.d.store.row(row.id))!;
    }
    this.follow(row, changed);
  }

  // ---- views ---------------------------------------------------------------

  async view(row: ServerRow, opts: { mayLink: boolean }): Promise<ServerTunnels> {
    const t = await this.d.store.row(row.id);
    const s = await this.d.settings.get();
    const [proxy, props, bedrock, e4mc, minekube, account, key, tailscale] = await Promise.all([
      this.d.proxies.proxyOf(row.id),
      this.d.servers.sandbox(row).readTextIfExists("server.properties").catch(() => null),
      this.bedrock.enabled(row),
      this.addons.status("e4mc", row, t),
      this.addons.status("minekube", row, t),
      this.playit.account(opts.mayLink),
      this.ssh.key(),
      this.tailscaleStatus(),
    ]);
    const { expiresAt, ...pinggy } = this.ssh.status("pinggy", row.id);
    const running = this.d.servers.agent.connected && this.d.servers.agent.isRunning(row.id);
    const plain = (p: SshProvider) => { const { expiresAt: _, ...rest } = this.ssh.status(p, row.id); return rest; };
    return {
      playit: { ...this.playit.status("java", t), exists: !!t?.playitTunnelId, account },
      pinggy: { ...pinggy, expiresAt },
      ngrok: { ...plain("ngrok"), reserved: t?.ngrokAddress ?? null },
      vps: { ...plain("vps"), port: await this.ssh.publicPort(row), config: s.tunnelVps },
      upnp: this.upnp.status(t),
      // Whoever opens the sign-in link decides whose network this computer joins.
      tailscale: tailscale && { ...tailscale, loginUrl: opts.mayLink ? tailscale.loginUrl : null },
      e4mc,
      minekube,
      bedrock: {
        unsupported: this.bedrock.unsupported(row),
        enabled: bedrock,
        restart: running && this.d.servers.restartRequired.has(row.id),
        port: bedrock ? (t?.bedrockPort ?? null) : null,
        playit: { ...this.playit.status("bedrock", t), exists: !!t?.playitBedrockId },
      },
      realIps: { unsupported: this.realIpsUnsupported(row), enabled: t?.realIps ?? false, restart: running && !!t && t.realIps !== t.realIpsApplied },
      manual: { address: t?.manualAddress ?? null },
      ssh: { publicKey: key.publicKey, vpsSetup: vpsSetupScript(key.publicKey) },
      persistent: this.d.processes.persistent,
      target: target(row),
      behindProxy: proxy ? { id: proxy.proxy.id, name: proxy.proxy.name } : null,
      offlineMode: /^\s*online-mode\s*[=:]\s*false\s*$/m.test(props ?? ""),
    };
  }

  /** Addresses for the Connect card: only ways that are open right now, plus the one the person entered. */
  async publicAddresses(id: string): Promise<PublicAddress[]> {
    const t = await this.d.store.row(id);
    const open: [TunnelProviderId, string | null][] = [
      ["playit", online(this.playit.status("java", t))],
      ["vps", online(this.ssh.status("vps", id))],
      ["ngrok", online(this.ssh.status("ngrok", id))],
      ["pinggy", online(this.ssh.status("pinggy", id))],
      ["upnp", online(this.upnp.status(t))],
      ["e4mc", this.addons.address("e4mc", id, t)],
      ["minekube", this.addons.address("minekube", id, t)],
      ["manual", t?.manualAddress ?? null],
    ];
    return open.flatMap(([provider, address]) => (address ? [{ provider, address, label: LABELS[provider] }] : []));
  }

  /** Asked at most every few seconds, however many tabs are open. */
  private tailscaleStatus(): Promise<TailscaleState | null> {
    if (!this.tailscale || Date.now() - this.tailscale.at > 10_000) this.tailscale = { at: Date.now(), value: (this.opts.tailscale ?? askTailscale)().catch(() => null) };
    return this.tailscale.value;
  }

  // ---- changes -------------------------------------------------------------

  async setSsh(provider: SshProvider, row: ServerRow, enabled: boolean, actor: Actor, o: { vpsPort?: number; ngrokAddress?: string } = {}) {
    if (enabled && provider !== "pinggy") await this.requireNoRealIps(row);
    await this.ssh.set(provider, row, enabled, actor, o);
  }

  async setAddon(id: AddonTunnel, row: ServerRow, enabled: boolean, actor: Actor) {
    if (enabled) await this.requireNoRealIps(row);
    await this.addons.set(id, row, enabled, actor);
  }

  /** Asks for the server at its public address, out through the internet and back, as a player's game does. */
  async test(row: ServerRow, provider: TunnelProviderId): Promise<TunnelTest> {
    const address = (await this.publicAddresses(row.id)).find((a) => a.provider === provider)?.address;
    if (!address) throw conflict("There is no address to test yet");
    if (this.d.servers.agent.status(row.id) !== "running") return { ok: false, latencyMs: null, message: "The server isn't running", hint: "Start it, then test again." };
    const ping = this.opts.ping ?? pingMinecraft;
    try {
      // Some services answer themselves when they can't reach the server, so its own answer is the yardstick. An own
      // address may lead through a proxy, which answers differently for good reason.
      const [r, own] = await Promise.all([ping(address), provider === "manual" ? null : ping(`127.0.0.1:${row.port}`).catch(() => null)]);
      if (own && own.version !== r.version) {
        return { ok: false, latencyMs: null, message: `Something else answers at ${address}`, hint: "The service answers, but not with this server. Wait a minute and test again. If it stays like this, restart the server." };
      }
      // Minekube keeps showing a server's last answer for a while, even when it has stopped.
      if (provider === "minekube") return { ok: true, latencyMs: null, message: `Minekube shows this server at ${address}`, hint: "Minekube answers from its own copy, so only joining proves that the connection works right now." };
      return { ok: true, latencyMs: r.latencyMs, message: `The server answers at ${address}`, hint: null };
    } catch {
      return {
        ok: false,
        latencyMs: null,
        message: `No Minecraft server answers at ${address}`,
        hint:
          provider === "upnp"
            ? "Many routers don't let you use your own public address from inside your network. Use Check from outside above to be sure."
            : provider === "manual"
              ? "Check that your tunnel program is running and the address is right."
              : "A new address can take a minute to work. Try again, and turn it off and on if that doesn't help.",
      };
    }
  }

  /** Asks services on the internet for the server, for a view that doesn't start in this network. */
  async checkFromOutside(row: ServerRow, target: ExternalCheckTarget): Promise<ExternalCheck> {
    const nothing = { version: null, motd: null, players: null, services: [] };
    if (this.d.servers.agent.status(row.id) !== "running") return { ...nothing, state: "offline", address: null, message: "The server isn't running", hint: "Start it, then check again." };
    const address = target === "public" ? await this.ownAddress(row) : (await this.publicAddresses(row.id)).find((a) => a.provider === target)?.address;
    if (address === null) return { ...nothing, state: "unknown", address: null, message: "Your public IP address could not be looked up", hint: "Check this computer's internet connection and try again." };
    if (!address) throw conflict("There is no address to check yet");
    const { host } = splitAddress(address);
    if ([isPrivateIPv4, isCgnatIPv4, isLoopback, isLinkLocal].some((local) => local(host)) || !/[.:]/.test(host)) return { ...nothing, state: "offline", address, message: `${address} only works inside your own network`, hint: "Friends elsewhere need one of the ways under Play over the internet." };

    const services: ExternalCheck["services"] = [];
    const ask = async (id: ExternalServiceId): Promise<ExternalAnswer | null> => {
      const { name, page } = EXTERNAL_SERVICES[id];
      const a = await this.external.ask(id, address).catch(() => null);
      services.push({ name, url: page(address), result: !a ? "unavailable" : a.online ? "online" : "offline", checkedAt: a?.checkedAt ?? null, nextAt: a?.expiresAt ?? null });
      // From before this start: says nothing about the server as it is now.
      return a && !a.online && a.checkedAt < (row.startedAt ?? 0) ? null : a;
    };
    const own = target === "manual" ? null : (this.opts.ping ?? pingMinecraft)(`127.0.0.1:${row.port}`).catch(() => null);
    const first = await ask("mcstatus");
    // One yes is enough. The second opinion keeps its answers for longer, so an old yes doesn't outweigh a new no.
    const second = first?.online ? null : await ask("mcsrvstat");
    const good = first?.online ? first : second?.online && (!first || second.checkedAt > first.checkedAt - 60_000) ? second : null;
    if (!good) {
      if (first || second) return { ...nothing, services, address, state: "offline", message: `Not reachable from the internet at ${address}`, hint: OUTSIDE_HINTS[target] ?? "A new address can take a minute to work. Check again then, and turn it off and on if that doesn't help." };
      const old = services.some((s) => s.result === "offline");
      return { ...nothing, services, address, state: "unknown", message: old ? "The only answer is from before the server started" : "The status services can't be reached right now", hint: old ? "Check again in a few minutes." : "This says nothing about your server. Try again later, or open one of the reports below." };
    }
    const seen = { version: good.version, motd: good.motd, players: good.players, services, address };
    const mine = (await own)?.version;
    // With query switched on, services report "1.21.4" where the server list says "Paper 1.21.4".
    if (mine && good.version && !mine.includes(good.version) && !good.version.includes(mine)) return { ...seen, state: "other", message: `Something else answers at ${address}`, hint: `It calls itself ${good.version}, but this server is ${mine}. Check that the address leads to this server.` };
    return { ...seen, state: "online", message: `Reachable from the internet at ${address}`, hint: target === "minekube" ? "Minekube can repeat an old answer after the server has stopped, so only joining proves that the connection works right now." : null };
  }

  /** What players type after a port forwarding; null when it can't be found out. */
  private async ownAddress(row: ServerRow): Promise<string | null> {
    const s = await this.d.settings.get();
    let host = s.ddnsProvider !== "none" ? s.ddnsDomain : "";
    if (!host) {
      const ip = await (this.opts.publicIp ?? fetchPublicIp)().catch(() => null);
      if (!ip) return null;
      if (ip !== s.publicIp) await this.d.settings.set({ publicIp: ip });
      host = ip;
    }
    return row.port === 25565 ? host : `${host}:${row.port}`;
  }

  async setUpnp(row: ServerRow, enabled: boolean, actor: Actor) {
    if (enabled) await this.requireNoRealIps(row);
    await this.upnp.set(row, enabled, actor);
  }

  async setBedrock(row: ServerRow, enabled: boolean, actor: Actor) {
    const t = await this.d.store.row(row.id);
    if (enabled) await this.requireNoRealIps(row);
    else if (t?.playitBedrockEnabled) await this.playit.set("bedrock", row, false, actor);
    await this.bedrock.set(row, enabled, t, actor);
    await this.upnp.follow(row).catch(() => undefined);
  }

  async setVps(vps: VpsConfig | null, actor: Actor) {
    await this.ssh.setVps(vps);
    for (const hook of this.hooks.relayChanged) await hook().catch(() => undefined);
    await this.d.activity.audit(actor, vps ? "tunnel.vps_set" : "tunnel.vps_removed", null, vps ? { host: vps.host, user: vps.user } : undefined);
  }

  async setManual(row: ServerRow, address: string, actor: Actor) {
    await this.d.store.save(row.id, { manualAddress: address || null });
    await this.d.activity.audit(actor, "tunnel.manual_address", row.id, { address });
  }

  // ---- players' real addresses ---------------------------------------------

  private realIpsUnsupported(row: ServerRow): string | null {
    if (row.software === "velocity") return null;
    if (row.software !== "paper" && row.software !== "purpur") return `${SOFTWARE_INFO[row.software].label} can't read them; Paper, Purpur and Velocity can`;
    return paperHasGlobalConfig(row.mcVersion) ? null : "Needs Minecraft 1.19 or newer";
  }

  private async requireNoRealIps(row: ServerRow) {
    if ((await this.d.store.row(row.id))?.realIps) throw conflict("This doesn't work together with real player addresses", "With them on, the server only accepts players from playit.gg and Pinggy. Switch them off first.");
  }

  /**
   * playit.gg and Pinggy can put the player's address in front of each connection (PROXY protocol). The server then
   * refuses connections without it and would believe a forged one, so it only listens on this computer meanwhile.
   */
  async setRealIps(row: ServerRow, enabled: boolean, actor: Actor) {
    const t = await this.d.store.row(row.id);
    if ((t?.realIps ?? false) === enabled) return;
    if (enabled) {
      const why = this.realIpsUnsupported(row);
      if (why) throw conflict("This server can't use real player addresses", why);
      const others = [t?.ngrokEnabled && "ngrok", t?.vpsEnabled && "your own server", t?.upnpEnabled && "port forwarding", t?.bedrockPort && "Bedrock players", (await this.addons.enabled("minekube", row)) && "Minekube Connect"].filter(Boolean);
      if (others.length) throw conflict(`Real player addresses don't work together with ${others.join(" and ")}`, "Turn that off first. They need playit.gg or Pinggy.");
      if (await this.d.proxies.proxyOf(row.id)) throw conflict("This server is behind a proxy", "Switch this on for the proxy instead; it passes the addresses on.");
      await this.d.store.save(row.id, { realIps: true, realIpsBind: row.bindAddress });
      if (row.bindAddress !== "127.0.0.1") await this.d.servers.update(row.id, { bindAddress: "127.0.0.1" }, actor);
    } else {
      await this.d.store.save(row.id, { realIps: false, realIpsBind: null });
      if (row.bindAddress === "127.0.0.1" && t?.realIpsBind !== "127.0.0.1") await this.d.servers.update(row.id, { bindAddress: t?.realIpsBind ?? "" }, actor);
    }
    if (this.d.servers.agent.isRunning(row.id)) this.d.servers.restartRequired.add(row.id);
    await this.d.activity.event(row.id, "tunnel.real_ips", `Real player addresses ${enabled ? "on" : "off"} from the next start`, { actor });
    await this.d.activity.audit(actor, "tunnel.real_ips", row.id, { enabled });
  }

  /** The Network settings must not expose a server that believes forged addresses. */
  async requireBindAllowed(id: string, bindAddress: string) {
    if (bindAddress !== "127.0.0.1" && (await this.d.store.row(id))?.realIps) throw conflict("With real player addresses on, the server only listens on this computer", "Switch them off under \"Play over the internet\" to use another bind address.");
  }

  private async writeProxyProtocol(row: ServerRow, enabled: boolean) {
    const velocity = row.software === "velocity";
    if (!velocity && row.software !== "paper" && row.software !== "purpur") return;
    const file = velocity ? "velocity.toml" : PAPER_GLOBAL;
    const sb = this.d.servers.sandbox(row);
    const before = await sb.readTextIfExists(file);
    const after = (velocity ? velocityProxyProtocol : paperProxyProtocol)(before, enabled);
    if (after === before) return;
    if (!velocity) await sb.mkdir("config");
    await sb.writeText(file, after);
  }
}

const online = (s: { state: string; address: string | null }) => (s.state === "online" ? s.address : null);

async function askTailscale(): Promise<TailscaleState | null> {
  for (const command of tailscaleCommands()) {
    const out = await new Promise<string | null>((resolve) =>
      // The Mac app's program opens the app instead of answering unless it is told to act as the command line client.
      execFile(command, ["status", "--json"], { timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: { ...process.env, TAILSCALE_BE_CLI: "1" } }, (err, stdout) => resolve((err as NodeJS.ErrnoException | null)?.code === "ENOENT" ? null : stdout)),
    );
    if (out !== null) return parseTailscaleStatus(out) ?? { state: "stopped", ip: null, name: null, devices: 0, online: 0, peers: [], loginUrl: null, expiresAt: null };
  }
  return null;
}
