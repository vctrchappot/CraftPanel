import fsp from "node:fs/promises";
import path from "node:path";
import { createSshKey, hostPort, ngrokSshArgs, parseTcpAddress, PINGGY_LIFETIME_MS, pinggySshArgs, sshReason, VPS_READY, vpsSshArgs, type SshKey, type VpsConfig } from "@craftpanel/network";
import type { TunnelProcess, TunnelSpec } from "@craftpanel/server-runtime";
import { conflict, type TunnelStatus } from "@craftpanel/shared";
import net from "node:net";
import { SYSTEM_ACTOR, type Actor } from "../activity";
import { OFF, record, requireOwnEntrance, RETRY_DELAYS_MS, retryHint, target, type ServerRow, type TunnelDeps } from "./shared";
import { specKey } from "./supervisor";

export type SshProvider = "pinggy" | "ngrok" | "vps";
export const SSH_LABELS: Record<SshProvider, string> = { pinggy: "Pinggy", ngrok: "ngrok", vps: "own server" };

interface Entry {
  status: TunnelStatus;
  key: string | null;
  running: boolean;
  /** Pinggy's free tunnels end by themselves. */
  expiresAt: number | null;
  output: string[];
  failures: number;
  reported: boolean;
  retry: NodeJS.Timeout | null;
  /** Tells players before a temporary link ends. */
  farewell: NodeJS.Timeout | null;
}

const FAREWELL_MS = 5 * 60_000;
const NO_SSH_HINT = process.platform === "win32" ? "Windows: Settings → System → Optional features → add \"OpenSSH Client\"." : "Install it, for example with: sudo apt install openssh-client";

/** Tunnels through the system's OpenSSH client: Pinggy, ngrok and the person's own server. */
export class SshTunnels {
  private entries = new Map<string, Entry>();

  constructor(private d: TunnelDeps, private opts: { probe?: (host: string, port: number) => Promise<boolean> } = {}) {}

  private id = (provider: SshProvider, serverId: string) => `${provider}:${serverId}`;

  status(provider: SshProvider, serverId: string): TunnelStatus & { expiresAt: number | null } {
    const e = this.entries.get(this.id(provider, serverId));
    return { ...(e?.status ?? OFF), expiresAt: e?.expiresAt ?? null };
  }

  /** The key CraftPanel signs in with, made on first use. */
  async key(): Promise<SshKey> {
    const saved = (await this.d.settings.get()).tunnelKey;
    if (saved) return saved;
    const key = createSshKey();
    await this.d.settings.set({ tunnelKey: key });
    return key;
  }

  /** Opens what is switched on, and picks up temporary links from before a restart. */
  async sync(rows: Map<string, ServerRow>) {
    for (const t of await this.d.store.all()) {
      const row = rows.get(t.serverId);
      if (!row) continue;
      if (t.ngrokEnabled) await this.open("ngrok", row);
      if (t.vpsEnabled) await this.open("vps", row);
    }
    for (const id of this.d.processes.ids()) {
      const row = id.startsWith("pinggy:") ? rows.get(id.slice("pinggy:".length)) : null;
      // Only the same tunnel: a new one would have another address nobody asked for.
      if (row) await this.open("pinggy", row, true);
    }
    for (const [id, e] of this.entries) if (id.startsWith("pinggy:") && e.running && !this.d.processes.ids().includes(id)) this.entries.set(id, this.entry({ ...OFF, message: "The temporary link has ended. Opening it again gives you a new address." }));
  }

  async set(provider: SshProvider, row: ServerRow, enabled: boolean, actor: Actor, o: { vpsPort?: number; ngrokAddress?: string } = {}) {
    if (enabled) {
      await requireOwnEntrance(this.d.proxies, row);
      if (provider === "vps") {
        if (!(await this.d.settings.get()).tunnelVps) throw conflict("Set up your own server first");
        const port = o.vpsPort ?? (await this.publicPort(row));
        for (const t of await this.d.store.all())
          if (t.serverId !== row.id && t.vpsEnabled && (await this.publicPort(await this.d.servers.row(t.serverId))) === port) throw conflict(`Port ${port} on your server is already used by "${(await this.d.servers.row(t.serverId)).name}"`, "Choose another public port.");
        await this.d.store.save(row.id, { vpsEnabled: true, vpsPort: port });
      } else if (provider === "ngrok") await this.d.store.save(row.id, { ngrokEnabled: true, ...(o.ngrokAddress === undefined ? {} : { ngrokAddress: o.ngrokAddress || null }) });
      await this.open(provider, row);
    } else {
      if (provider !== "pinggy") await this.d.store.save(row.id, provider === "vps" ? { vpsEnabled: false } : { ngrokEnabled: false });
      await this.close(provider, row.id);
    }
    await record(this.d, row, actor, enabled ? "opened" : "closed", provider, SSH_LABELS[provider]);
  }

  async publicPort(row: ServerRow): Promise<number> {
    return (await this.d.store.row(row.id))?.vpsPort ?? row.port;
  }

  /** The server's address or its PROXY protocol setting changed. ssh fixes both when it connects. */
  async follow(row: ServerRow) {
    for (const provider of ["ngrok", "vps", "pinggy"] as const) {
      const e = this.entries.get(this.id(provider, row.id));
      if (!e || (provider === "pinggy" && !e.running) || e.key === specKey(await this.spec(provider, row))) continue;
      if (provider !== "pinggy") {
        await this.open(provider, row);
        continue;
      }
      await this.close(provider, row.id);
      this.entries.set(this.id(provider, row.id), this.entry({ state: "error", address: null, message: "Closed because the server's connection settings changed", hint: "Open it again for a new address." }));
    }
  }

  async forget(serverId: string) {
    for (const provider of ["pinggy", "ngrok", "vps"] as const) await this.close(provider, serverId);
  }

  /** Another relay server: known host keys belong to the old one. */
  async setVps(vps: VpsConfig | null) {
    const rows = new Map((await this.d.servers.rows()).map((r) => [r.id, r]));
    const using = (await this.d.store.all()).filter((t) => t.vpsEnabled && rows.has(t.serverId));
    for (const t of using) await this.close("vps", t.serverId);
    await fsp.rm(this.knownHosts("vps"), { force: true });
    await this.d.settings.set({ tunnelVps: vps });
    for (const t of using) {
      if (vps) await this.open("vps", rows.get(t.serverId)!);
      else await this.d.store.save(t.serverId, { vpsEnabled: false });
    }
  }

  /** Forgets states and timers; the processes are the supervisor's. */
  reset() {
    for (const e of this.entries.values()) for (const timer of [e.retry, e.farewell]) if (timer) clearTimeout(timer);
    this.entries.clear();
  }

  private knownHosts(provider: SshProvider) {
    return path.join(this.d.dir, provider === "vps" ? "known_hosts_vps" : "known_hosts");
  }

  private entry(status: TunnelStatus): Entry {
    return { status, key: null, running: false, expiresAt: null, output: [], failures: 0, reported: false, retry: null, farewell: null };
  }

  private async spec(provider: SshProvider, row: ServerRow): Promise<TunnelSpec> {
    const to = target(row);
    const knownHostsFile = this.knownHosts(provider);
    if (provider === "pinggy") return { program: "ssh", args: pinggySshArgs(to, { knownHostsFile, proxyProtocol: (await this.d.store.row(row.id))?.realIpsApplied }), keep: ["tcp://"] };
    const files = { key: (await this.key()).privateKey };
    const o = { knownHostsFile, keyFile: "{file:key}" };
    if (provider === "ngrok") return { program: "ssh", args: ngrokSshArgs(to, { ...o, reserved: (await this.d.store.row(row.id))?.ngrokAddress }), files, keep: ["tcp://"] };
    return { program: "ssh", args: vpsSshArgs(to, (await this.d.settings.get()).tunnelVps!, await this.publicPort(row), o), files, keep: [VPS_READY] };
  }

  private async open(provider: SshProvider, row: ServerRow, adoptOnly = false) {
    const id = this.id(provider, row.id);
    const spec = await this.spec(provider, row);
    const key = specKey(spec);
    const previous = this.entries.get(id);
    if (previous?.running && previous.key === key && this.d.processes.ids().includes(id)) return;
    if (previous?.retry) clearTimeout(previous.retry);
    const label = SSH_LABELS[provider];
    const e: Entry = { ...this.entry({ state: "starting", address: null, message: provider === "vps" ? "Connecting to your server" : `Connecting to ${label}`, hint: null }), key, running: true, failures: previous?.key === key ? previous.failures : 0, reported: previous?.reported ?? false };
    const current = () => this.entries.get(id) === e;
    const handler = {
      opened: (p: { openedAt: number }) => {
        if (provider !== "pinggy") return;
        e.expiresAt = p.openedAt + PINGGY_LIFETIME_MS;
        if (row.software === "velocity") return;
        e.farewell = setTimeout(() => {
          if (current() && e.status.state === "online" && this.d.servers.agent.status(row.id) === "running")
            void this.d.servers.agent.send(row.id, "say This temporary address closes in 5 minutes. Players using it will be disconnected.").catch(() => undefined);
        }, Math.max(0, e.expiresAt - FAREWELL_MS - Date.now()));
        e.farewell.unref();
      },
      line: ({ text }: { text: string }) => {
        if (!current()) return;
        e.output = [...e.output, text].slice(-60);
        if (e.status.state === "online") return;
        const address = provider === "vps" ? null : parseTcpAddress(text);
        if (address) this.online(e, address);
        else if (provider === "vps" && text.includes(VPS_READY)) void this.vpsReady(e, row, current);
      },
      exit: (p: TunnelProcess) => {
        if (current()) this.ended(provider, row, e, p);
      },
    };
    if (adoptOnly) {
      this.entries.set(id, e);
      if (!this.d.processes.adopt(id, key, handler)) this.entries.delete(id);
      return;
    }
    this.entries.set(id, e);
    await fsp.mkdir(this.d.dir, { recursive: true, mode: 0o700 });
    await this.d.processes.run(id, key, spec, handler).catch((err: Error) => {
      if (current()) this.ended(provider, row, e, { exit: { code: null, error: err.message } });
    });
  }

  private online(e: Entry, address: string) {
    e.status = { state: "online", address, message: null, hint: null };
    e.failures = 0;
    e.reported = false;
  }

  /** sshd accepted the port; whether players get through also depends on its settings and the firewall. */
  private async vpsReady(e: Entry, row: ServerRow, current: () => boolean) {
    const vps = (await this.d.settings.get()).tunnelVps;
    if (!vps) return;
    const port = await this.publicPort(row);
    const reachable = await (this.opts.probe ?? canConnect)(vps.host, port);
    if (!current() || !e.running) return;
    const name = vps.address || vps.host;
    const address = port === 25565 ? name : hostPort(name, port);
    if (reachable) return this.online(e, address);
    e.status = { state: "error", address, message: `The tunnel is open, but port ${port} on your server can't be reached`, hint: `Allow TCP port ${port} in the server's firewall, and in the provider's if it has one. If that is done, run the setup commands on the server again.` };
    // The firewall is often opened right after reading this.
    e.retry = setTimeout(() => {
      e.retry = null;
      if (current() && e.running) void this.vpsReady(e, row, current).catch(() => undefined);
    }, 15_000);
    e.retry.unref();
  }

  private ended(provider: SshProvider, row: ServerRow, e: Entry, p: Pick<TunnelProcess, "exit">) {
    e.running = false;
    e.expiresAt = null;
    if (e.farewell) clearTimeout(e.farewell);
    if (e.retry) clearTimeout(e.retry);
    e.retry = null;
    const wasOnline = e.status.state === "online";
    if (provider === "pinggy" && wasOnline) {
      e.status = { ...OFF, message: "The temporary link has ended. Opening it again gives you a new address." };
      return;
    }
    const why = p.exit?.error === "ENOENT" ? { message: "This computer has no SSH client", hint: NO_SSH_HINT } : explainSsh(provider, e.output, p.exit?.error ?? null);
    if (provider === "pinggy") {
      e.status = { state: "error", address: null, ...why };
      return;
    }
    // Permanent tunnels come back by themselves.
    const delay = RETRY_DELAYS_MS[Math.min(e.failures++, RETRY_DELAYS_MS.length - 1)]!;
    e.status = { state: "error", address: null, message: why.message, hint: `${why.hint} ${retryHint(delay)}` };
    if (e.failures >= 3 && !e.reported) {
      e.reported = true;
      void this.d.activity.event(row.id, "tunnel.failed", `${why.message}. Players can't use the ${provider === "vps" ? "address of your own server" : "ngrok address"}.`, { level: "warn", actor: SYSTEM_ACTOR }).catch(() => undefined);
    }
    e.retry = setTimeout(() => {
      e.retry = null;
      if (this.entries.get(this.id(provider, row.id)) !== e) return;
      void this.d.servers.row(row.id).then((now) => this.open(provider, now)).catch(() => undefined);
    }, delay);
    e.retry.unref();
  }

  private async close(provider: SshProvider, serverId: string) {
    const id = this.id(provider, serverId);
    const e = this.entries.get(id);
    this.entries.delete(id);
    for (const timer of [e?.retry, e?.farewell]) if (timer) clearTimeout(timer);
    await this.d.processes.close(id);
  }
}

/** From ngrok.com/docs/errors. */
const NGROK_HINTS: Record<string, string> = {
  ERR_NGROK_8013: "ngrok wants a payment card before it opens TCP tunnels, also on the free plan. Add one in the ngrok dashboard under Billing; it isn't charged.",
  ERR_NGROK_307: "Reserve the address in the ngrok dashboard first, or leave the field empty for a random one.",
  ERR_NGROK_310: "Your ngrok plan has no reserved addresses. Leave the field empty for a random one.",
};

/** What ssh's last words mean and what to do. */
export function explainSsh(provider: SshProvider, output: string[], error: string | null): { message: string; hint: string } {
  const all = output.join("\n");
  const ngrok = /ERR_NGROK_\d+/.exec(all)?.[0];
  if (provider === "ngrok" && ngrok) {
    const text = output.filter((l) => l.trim()).at(output.filter((l) => l.trim()).findIndex((l) => l.includes(ngrok)) - 1)?.replace(/^ERROR:\s*/, "").trim();
    return { message: `ngrok refused the tunnel (${ngrok})${text && !text.includes(ngrok) ? `: ${text.slice(0, 200)}` : ""}`, hint: NGROK_HINTS[ngrok] ?? `What it means: ngrok.com/docs/errors/${ngrok.toLowerCase()}` };
  }
  if (/Permission denied/.test(all))
    return provider === "ngrok"
      ? { message: "ngrok doesn't know CraftPanel's key", hint: "Add the key from step 1 to your ngrok account." }
      : { message: "Your server doesn't accept CraftPanel's key", hint: "Run the setup commands on the server and check the user name." };
  if (/HOST IDENTIFICATION HAS CHANGED|Host key verification failed/.test(all))
    return { message: "The server identifies itself differently than before", hint: provider === "vps" ? "If you reinstalled it, save its connection settings again to accept the new identity." : "Someone may be interfering with the connection. Try another network." };
  if (/remote port forwarding failed|forwarding request failed/i.test(all))
    return { message: "Your server refused to open the port", hint: "Another program on the server uses it, or the setup commands haven't been run. Choose another public port if it is taken." };
  const reason = sshReason(output) ?? error;
  return { message: `${provider === "vps" ? "Your server" : SSH_LABELS[provider]} could not be reached${reason ? `: ${reason}` : ""}`, hint: provider === "vps" ? "Check its address and SSH port." : "Some networks block outgoing SSH." };
}

export function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(8000, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}
