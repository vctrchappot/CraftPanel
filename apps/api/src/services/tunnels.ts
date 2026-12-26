import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import * as tar from "tar";
import { eq, serverTunnels, type Database, type servers as serversTable } from "@craftpanel/database";
import { download, hashFile } from "@craftpanel/minecraft-providers";
import { parsePinggyAddress, parsePlayitMessage, PINGGY_LIFETIME_MS, pinggySshArgs, PLAYIT_AGENT_VERSION, PLAYIT_SUBSCRIBE, PlayitApi, playitAsset, PlayitError, type PlayitLifecycle } from "@craftpanel/network";
import { AppError, conflict, type PlayitAccount, type PublicAddress, type ServerTunnels, type TunnelStatus } from "@craftpanel/shared";
import { SYSTEM_ACTOR, type ActivityService, type Actor } from "./activity";
import type { ProxyService } from "./proxy";
import type { ServerService } from "./servers";
import type { SettingsService } from "./settings";

type ServerRow = typeof serversTable.$inferSelect;
type TunnelRow = typeof serverTunnels.$inferSelect;
type Launch = (command: string, args: string[]) => ChildProcessWithoutNullStreams;

/** Replaced by tests. */
export interface TunnelOverrides {
  fetch?: typeof fetch;
  launch?: Launch;
  /** Skips the download and runs this program as the playit agent. */
  agentPath?: string;
  claimPollMs?: number;
}

interface Deps extends TunnelOverrides {
  db: Database;
  servers: ServerService;
  proxies: ProxyService;
  settings: SettingsService;
  activity: ActivityService;
  dir: string;
}

const CLAIM_LIFETIME_MS = 15 * 60_000;
const RESTART_DELAYS_MS = [5_000, 15_000, 60_000, 300_000];
const OFF: TunnelStatus = { state: "off", address: null, message: null, hint: null };
const PROVIDER_LABELS = { playit: "Internet (playit.gg)", pinggy: "Internet (Pinggy, temporary)", manual: "Internet (own tunnel)" } as const;

/** Tunnel programs get the few variables they need, not CraftPanel's settings or tokens. */
function tunnelEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "Path", "HOME", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG"];
  return Object.fromEntries(keep.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]]))) as NodeJS.ProcessEnv;
}

const launchProcess: Launch = (command, args) => spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: tunnelEnv(), windowsHide: true });

/** What a refusal from playit.gg means and what to do. */
export function explainPlayit(err: unknown): { message: string; hint: string } {
  const code = err instanceof PlayitError ? err.code : "";
  switch (code) {
    case "network":
    case "rate-limit":
    case "bad-response":
      return { message: (err as Error).message, hint: "Check this computer's internet connection and try again in a moment." };
    case "RequiresVerifiedAccount":
    case "EmailMustBeVerified":
    case "GuestAccountNotAllowed":
      return { message: "playit.gg wants a verified account first", hint: "Sign in at playit.gg, confirm your e-mail address, then turn the tunnel on again." };
    case "RequiresPlayitPremium":
    case "AccountPortLimitReached":
    case "AgentOverLimit":
      return { message: "Your playit.gg plan has no tunnel left", hint: "Delete a tunnel you no longer need at playit.gg → Tunnels, or upgrade the plan there." };
    case "InvalidAgentKey":
    case "NoLongerValid":
    case "AccountDoesNotExist":
      return { message: "playit.gg no longer accepts this link", hint: "Unlink playit.gg here and link it again." };
    case "AgentVersionTooOld":
      return { message: "playit.gg requires a newer agent", hint: "Update CraftPanel." };
    default:
      return { message: err instanceof PlayitError ? err.message : `playit.gg: ${(err as Error).message}`, hint: "You can also create the tunnel at playit.gg yourself: type Minecraft Java, with this server's port as the local port. CraftPanel picks it up." };
  }
}

const refused = (err: unknown) => {
  const { message, hint } = explainPlayit(err);
  return new AppError(502, "playit_failed", message, hint);
};

export class TunnelService {
  private api: (secret?: string) => PlayitApi;
  private launch: Launch;
  private stopped = true;

  // playit.gg: one agent process serves the tunnels of all servers.
  private agent: ChildProcessWithoutNullStreams | null = null;
  private agentStarting: Promise<void> | null = null;
  private agentStage: string | null = null;
  private agentError: { message: string; hint: string | null } | null = null;
  private lifecycle: PlayitLifecycle | null = null;
  private failures = 0;
  private retry: NodeJS.Timeout | null = null;
  private reported = false;
  private claim: { code: string; state: "waiting" | "approve" | "failed"; message: string | null; expiresAt: number; actor: Actor } | null = null;
  /** Problems with one server's tunnel, shown on its Network tab. */
  private problems = new Map<string, { message: string; hint: string }>();
  /** One change per server at a time, so a tunnel is never created twice. */
  private queues = new Map<string, Promise<unknown>>();

  private quick = new Map<string, { child: ChildProcessWithoutNullStreams | null; status: TunnelStatus; expiresAt: number | null }>();

  constructor(private d: Deps) {
    this.api = (secret) => new PlayitApi(secret ?? null, d.fetch);
    this.launch = d.launch ?? launchProcess;
    d.servers.hooks.deleted.push(async (id) => {
      this.closeQuick(id);
      this.problems.delete(id);
      await this.syncAgent();
    });
    // A changed port applies at the next start, so that is when the tunnel follows. While the server is off nothing
    // listens on the old port, and another server may take it, so the tunnel moves at once.
    d.servers.hooks.addressChanged.push(async (row) => {
      if (!d.servers.agent.isRunning(row.id)) this.follow(row);
    });
    d.servers.hooks.beforeStart.push(async (row) => this.follow(row));
  }

  async start() {
    this.stopped = false;
    await this.syncAgent();
  }

  /** Closes every tunnel; the choice to have them on is kept for the next start. */
  stop() {
    this.stopped = true;
    this.claim = null;
    for (const id of [...this.quick.keys()]) this.closeQuick(id);
    this.stopAgent();
  }

  // ---- views ---------------------------------------------------------------

  async view(row: ServerRow, opts: { mayLink: boolean }): Promise<ServerTunnels> {
    const t = await this.row(row.id);
    const proxy = await this.d.proxies.proxyOf(row.id);
    const props = await this.d.servers.sandbox(row).readTextIfExists("server.properties").catch(() => null);
    const quick = this.quick.get(row.id);
    return {
      playit: { ...this.playitStatus(row.id, t), exists: !!t?.playitTunnelId, account: await this.account(opts.mayLink) },
      pinggy: { ...(quick?.status ?? OFF), expiresAt: quick?.expiresAt ?? null },
      manual: { address: t?.manualAddress ?? null },
      target: this.target(row),
      behindProxy: proxy ? { id: proxy.proxy.id, name: proxy.proxy.name } : null,
      offlineMode: /^\s*online-mode\s*[=:]\s*false\s*$/m.test(props ?? ""),
    };
  }

  /** Addresses for the Connect card: only tunnels that are open right now, plus the one the person entered. */
  async publicAddresses(id: string): Promise<PublicAddress[]> {
    const t = await this.row(id);
    const out: PublicAddress[] = [];
    const playit = this.playitStatus(id, t);
    if (playit.state === "online" && playit.address) out.push({ address: playit.address, provider: "playit", label: PROVIDER_LABELS.playit });
    const quick = this.quick.get(id)?.status;
    if (quick?.state === "online" && quick.address) out.push({ address: quick.address, provider: "pinggy", label: PROVIDER_LABELS.pinggy });
    if (t?.manualAddress) out.push({ address: t.manualAddress, provider: "manual", label: PROVIDER_LABELS.manual });
    return out;
  }

  private async account(mayLink: boolean): Promise<PlayitAccount> {
    const linked = !!(await this.d.settings.get()).playitSecret;
    const c = this.claim;
    return {
      unsupported: this.d.agentPath || playitAsset() ? null : `playit.gg has no program for this system (${process.platform}, ${process.arch})`,
      linked,
      // Whoever opens the link decides which account the tunnels belong to.
      claim: c ? { url: mayLink && c.state !== "failed" ? `https://playit.gg/claim/${c.code}` : null, state: c.state, message: c.message, expiresAt: c.expiresAt } : null,
      agent: this.agentStatus(),
      guest: this.lifecycle?.guest ?? false,
      notices: this.lifecycle?.notices ?? [],
    };
  }

  private agentStatus(): PlayitAccount["agent"] {
    if (this.agentError) return { state: "error", ...this.agentError };
    if (this.agentStage) return { state: "starting", message: this.agentStage, hint: null };
    if (!this.agent) return { state: "off", message: null, hint: null };
    return this.lifecycle?.state === "running" ? { state: "online", message: null, hint: null } : { state: "starting", message: "Connecting to playit.gg", hint: null };
  }

  private playitStatus(id: string, t: TunnelRow | null): TunnelStatus {
    if (!t?.playitEnabled) return OFF;
    const address = t.playitAddress;
    const problem = this.problems.get(id);
    if (problem) return { state: "error", address, ...problem };
    const agent = this.agentStatus();
    if (agent.state !== "online") return { state: agent.state === "error" ? "error" : "starting", address, message: agent.message, hint: agent.hint };
    const live = this.lifecycle?.tunnels.find((x) => x.id === t.playitTunnelId);
    if (live?.disabled) return { state: "error", address, message: `playit.gg has switched this tunnel off: ${live.disabled}`, hint: "Open playit.gg → Tunnels to see why." };
    if (live) return { state: "online", address: live.address, message: null, hint: null };
    return { state: "starting", address, message: this.lifecycle?.pending.find((x) => x.id === t.playitTunnelId)?.message ?? "playit.gg is assigning an address", hint: null };
  }

  // ---- linking a playit.gg account -----------------------------------------

  async linkPlayit(actor: Actor) {
    if ((await this.d.settings.get()).playitSecret) throw conflict("playit.gg is already linked");
    if (!this.d.agentPath && !playitAsset()) throw new AppError(400, "unsupported", "playit.gg has no program for this system", "Use one of the other ways on the Network tab.");
    if (this.claim && this.claim.state !== "failed" && this.claim.expiresAt > Date.now()) return;
    const claim = { code: crypto.randomBytes(5).toString("hex"), state: "waiting" as const, message: null, expiresAt: Date.now() + CLAIM_LIFETIME_MS, actor };
    // The code only works in the browser once playit.gg knows it.
    await this.api().claimSetup(claim.code).catch((err) => {
      throw refused(err);
    });
    this.claim = claim;
    void this.pollClaim(claim.code);
  }

  cancelLink() {
    this.claim = null;
  }

  private async pollClaim(code: string) {
    const api = this.api();
    for (;;) {
      await new Promise((r) => setTimeout(r, this.d.claimPollMs ?? 2000).unref());
      const c = this.claim;
      if (!c || c.code !== code) return;
      if (Date.now() > c.expiresAt) return this.failClaim("The link was not opened in time");
      try {
        const state = await api.claimSetup(code);
        if (this.claim !== c) return;
        if (state === "UserRejected") return this.failClaim("The request was declined at playit.gg");
        c.state = state === "WaitingForUserVisit" ? "waiting" : "approve";
        c.message = null;
        if (state !== "UserAccepted") continue;
        const secret = await api.claimExchange(code);
        if (this.claim !== c) return;
        await this.d.settings.set({ playitSecret: secret });
        this.claim = null;
        await this.d.activity.event(null, "tunnel.linked", "playit.gg linked", { actor: c.actor });
        await this.d.activity.audit(c.actor, "tunnel.playit_link", null);
        await this.syncAgent();
        return;
      } catch (err) {
        if (this.claim !== c) return;
        if (err instanceof PlayitError && ["CodeExpired", "InvalidCode", "UserRejected"].includes(err.code)) return this.failClaim("The link has expired");
        c.message = err instanceof PlayitError ? err.message : (err as Error).message;
      }
    }
  }

  private failClaim(message: string) {
    if (this.claim) Object.assign(this.claim, { state: "failed", message });
  }

  /** Forgets the account. Tunnels stay in the person's playit.gg account but lead nowhere. */
  async unlinkPlayit(actor: Actor) {
    this.claim = null;
    this.stopAgent();
    await this.d.settings.set({ playitSecret: "" });
    await fsp.rm(this.secretFile, { force: true });
    await this.d.db.update(serverTunnels).set({ playitTunnelId: null, playitEnabled: false, playitAddress: null });
    this.problems.clear();
    await this.d.activity.event(null, "tunnel.unlinked", "playit.gg unlinked, its tunnels are closed", { actor });
    await this.d.activity.audit(actor, "tunnel.playit_unlink", null);
  }

  // ---- playit.gg tunnel of one server --------------------------------------

  async setPlayit(row: ServerRow, enabled: boolean, actor: Actor) {
    await this.exclusive(row.id, async () => {
      const secret = (await this.d.settings.get()).playitSecret;
      if (enabled) {
        if (!secret) throw conflict("Link a playit.gg account first");
        await this.requireOwnEntrance(row);
        const id = await this.ensureTunnel(row, secret).catch((err) => {
          throw refused(err);
        });
        await this.save(row.id, { playitTunnelId: id, playitEnabled: true });
      } else {
        const t = await this.row(row.id);
        if (t?.playitTunnelId && secret) {
          await this.api(secret).enableTunnel(t.playitTunnelId, false).catch((err) => {
            // A tunnel deleted at playit.gg is as closed as it gets.
            if (!(err instanceof PlayitError && err.code === "TunnelNotFound")) throw refused(err);
          });
        }
        await this.save(row.id, { playitEnabled: false });
      }
      this.problems.delete(row.id);
    });
    await this.record(row, actor, enabled ? "opened" : "closed", "playit");
    await this.syncAgent();
  }

  /** Deletes the tunnel at playit.gg; a new one gets another address. */
  async removePlayit(row: ServerRow, actor: Actor) {
    await this.exclusive(row.id, async () => {
      const t = await this.row(row.id);
      const secret = (await this.d.settings.get()).playitSecret;
      if (t?.playitTunnelId && secret)
        await this.api(secret).deleteTunnel(t.playitTunnelId).catch((err) => {
          if (!(err instanceof PlayitError && err.code === "TunnelNotFound")) throw refused(err);
        });
      await this.save(row.id, { playitTunnelId: null, playitEnabled: false, playitAddress: null });
      this.problems.delete(row.id);
    });
    await this.record(row, actor, "removed", "playit");
    await this.syncAgent();
  }

  /** Finds, adopts or creates the tunnel for this server and points it at the server's port. */
  private async ensureTunnel(row: ServerRow, secret: string): Promise<string> {
    const api = this.api(secret);
    const { host, port } = this.target(row);
    const known = await this.row(row.id);
    const all = await api.tunnels();
    const taken = new Set((await this.d.db.select().from(serverTunnels)).filter((t) => t.serverId !== row.id).map((t) => t.playitTunnelId));
    // The agent's list may leave out tunnels that are switched off, so a known id is tried before a new one is made.
    if (known?.playitTunnelId) {
      try {
        await api.enableTunnel(known.playitTunnelId, true);
        const current = all.find((t) => t.id === known.playitTunnelId);
        if (!current || current.localPort !== port || current.localIp !== host) await this.move(api, known.playitTunnelId, host, port);
        return known.playitTunnelId;
      } catch (err) {
        if (!(err instanceof PlayitError && err.code === "TunnelNotFound")) throw err;
      }
    }
    // One the person made at playit.gg for this port.
    const own = all.find((t) => t.localPort === port && !taken.has(t.id) && (t.type === null || t.type === "minecraft-java"));
    if (own) {
      if (own.localIp !== host) await this.move(api, own.id, host, port);
      return own.id;
    }
    // Names at playit.gg are ASCII and short.
    const name = `CraftPanel ${row.name.replace(/[^\x20-\x7e]/g, "").trim() || row.port}`.slice(0, 40).trim();
    return api.createTunnel({ name, localIp: host, localPort: port });
  }

  private async move(api: PlayitApi, id: string, localIp: string, localPort: number) {
    await api.moveTunnel(id, { localIp, localPort }).catch((err) => {
      if (!(err instanceof PlayitError && err.code === "NothingToUpdate")) throw err;
    });
  }

  /** Points the server's open tunnels at its current port. Never holds up a server start. */
  private follow(row: ServerRow) {
    void this.exclusive(row.id, async () => {
      const t = await this.row(row.id);
      const secret = (await this.d.settings.get()).playitSecret;
      if (!t?.playitEnabled || !t.playitTunnelId || !secret) return;
      const { host, port } = this.target(row);
      try {
        const api = this.api(secret);
        const current = (await api.tunnels()).find((x) => x.id === t.playitTunnelId);
        if (current && (current.localPort !== port || current.localIp !== host)) await this.move(api, current.id, host, port);
        this.problems.delete(row.id);
      } catch (err) {
        this.problems.set(row.id, explainPlayit(err));
      }
    }).catch(() => undefined);
    // SSH fixes the target when it connects.
    const quick = this.quick.get(row.id);
    if (quick?.child && !quick.child.spawnargs.includes(pinggySshArgs({ ...this.target(row), knownHostsFile: this.knownHosts }).at(-2)!)) {
      this.closeQuick(row.id);
      this.quick.set(row.id, { child: null, expiresAt: null, status: { state: "error", address: null, message: "Closed because the server's port changed", hint: "Open it again for a new address." } });
    }
  }

  // ---- playit.gg agent -----------------------------------------------------

  private get secretFile() {
    return path.join(this.d.dir, "playit.toml");
  }
  private get knownHosts() {
    return path.join(this.d.dir, "known_hosts");
  }

  /** Runs the agent exactly while an account is linked and at least one server uses it. */
  private async syncAgent() {
    if (this.stopped) return;
    const { playitSecret } = await this.d.settings.get();
    const wanted = !!playitSecret && (await this.d.db.select().from(serverTunnels)).some((t) => t.playitEnabled);
    if (!wanted) return this.stopAgent();
    if (this.agent || this.agentStarting) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.agentError = null;
    this.agentStarting = this.startAgent(playitSecret)
      .catch((err) => this.agentFailed(`The playit agent could not start: ${(err as Error).message}`))
      .finally(() => {
        this.agentStage = null;
        this.agentStarting = null;
        // The last tunnel may have been switched off, or another account linked, during the download.
        if (!this.agentError) void this.syncAgent().catch(() => undefined);
      });
  }

  private async startAgent(secret: string) {
    this.agentStage = "Preparing the playit agent";
    await fsp.mkdir(this.d.dir, { recursive: true, mode: 0o700 });
    const program = this.d.agentPath ?? (await this.installAgent());
    // The key goes through a private file: command lines are visible to every user of the machine.
    await fsp.rm(this.secretFile, { force: true });
    await fsp.writeFile(this.secretFile, `secret_key = ${JSON.stringify(secret)}\n`, { mode: 0o600 });
    // Unlinked, switched off or shut down while downloading.
    if (this.stopped || (await this.d.settings.get()).playitSecret !== secret) return;
    // With --ipc stdio the agent ends by itself when CraftPanel goes away and closes the pipe.
    const child = this.launch(program, ["--secret-path", this.secretFile, "--ipc", "stdio"]);
    this.agent = child;
    this.lifecycle = null;
    child.stdin.on("error", () => undefined);
    child.stderr.resume();
    readLines(child, (line) => {
      const state = parsePlayitMessage(line);
      if (state && this.agent === child) void this.onLifecycle(state).catch(() => undefined);
    });
    let spawnError: Error | null = null;
    child.once("error", (err) => (spawnError = err));
    child.once("close", (code) => {
      if (this.agent !== child) return;
      this.agent = null;
      this.lifecycle = null;
      this.agentFailed(spawnError ? `The playit agent could not start: ${spawnError.message}` : `The playit agent stopped unexpectedly (code ${code})`);
    });
    child.stdin.write(PLAYIT_SUBSCRIBE);
  }

  private async onLifecycle(state: PlayitLifecycle) {
    this.lifecycle = state;
    // The agent forgets a key playit.gg rejects and then waits for a new one.
    if (state.state === "waiting_for_secret" || state.state === "has_invalid_secret") {
      this.agentError = { message: "playit.gg no longer accepts this link", hint: "Unlink playit.gg here and link it again." };
      return this.report(this.agentError.message);
    }
    if (state.state === "disabled_over_limit") {
      this.agentError = { message: "Your playit.gg account runs too many agents", hint: "Remove agents you no longer use at playit.gg → Agents." };
      return this.report(this.agentError.message);
    }
    if (state.state === "error") {
      this.agentError = { message: state.message ?? "The playit agent reported an error", hint: "It keeps trying by itself." };
      return;
    }
    this.agentError = null;
    if (state.state !== "running") return;
    this.failures = 0;
    this.reported = false;
    for (const t of await this.d.db.select().from(serverTunnels)) {
      const live = state.tunnels.find((x) => x.id === t.playitTunnelId);
      if (live && live.address && live.address !== t.playitAddress) await this.save(t.serverId, { playitAddress: live.address });
    }
  }

  private agentFailed(message: string) {
    if (this.stopped) return;
    const delay = RESTART_DELAYS_MS[Math.min(this.failures++, RESTART_DELAYS_MS.length - 1)]!;
    this.agentError = { message, hint: `CraftPanel tries again in ${delay < 60_000 ? `${delay / 1000} seconds` : `${delay / 60_000} min`}.` };
    if (this.failures >= 3) void this.report(message);
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.syncAgent().catch(() => undefined);
    }, delay);
    this.retry.unref();
  }

  /** One notification per outage. */
  private async report(message: string) {
    if (this.reported) return;
    this.reported = true;
    await this.d.activity.event(null, "tunnel.failed", `${message}. Players can't use the playit.gg address.`, { level: "warn", actor: SYSTEM_ACTOR }).catch(() => undefined);
  }

  private stopAgent() {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const child = this.agent;
    this.agent = null;
    this.lifecycle = null;
    this.agentError = null;
    this.failures = 0;
    this.reported = false;
    if (child) end(child);
  }

  /** Downloads the pinned agent once and checks it against the checksum in CraftPanel. */
  private async installAgent(): Promise<string> {
    const asset = playitAsset();
    if (!asset) throw new Error(`no playit.gg program for ${process.platform} ${process.arch}`);
    const dir = path.join(this.d.dir, `playit-${PLAYIT_AGENT_VERSION}`);
    const file = path.join(dir, asset.file);
    const program = asset.inArchive ? path.join(dir, asset.inArchive) : file;
    // Checked before every start, and unpacked again, so a changed file is never run.
    if ((await hashFile(file, "sha256").catch(() => null)) !== asset.sha256) {
      this.agentStage = "Downloading the playit agent (about 10 MB)";
      await download({ url: asset.url, destination: file, checksum: { algorithm: "sha256", value: asset.sha256 }, maxBytes: 64 * 1024 * 1024 });
    }
    if (asset.inArchive) await tar.x({ file, cwd: dir, preservePaths: false }, [asset.inArchive]);
    if (process.platform !== "win32") await fsp.chmod(program, 0o700);
    for (const old of await fsp.readdir(this.d.dir)) if (/^playit-\d/.test(old) && old !== path.basename(dir)) await fsp.rm(path.join(this.d.dir, old), { recursive: true, force: true }).catch(() => undefined);
    return program;
  }

  // ---- Pinggy --------------------------------------------------------------

  async setQuick(row: ServerRow, enabled: boolean, actor: Actor) {
    if (enabled) {
      await this.requireOwnEntrance(row);
      if (this.quick.get(row.id)?.child) return;
      await fsp.mkdir(this.d.dir, { recursive: true, mode: 0o700 });
      this.openQuick(row);
    } else this.closeQuick(row.id);
    await this.record(row, actor, enabled ? "opened" : "closed", "pinggy");
  }

  private openQuick(row: ServerRow) {
    const child = this.launch("ssh", pinggySshArgs({ ...this.target(row), knownHostsFile: this.knownHosts }));
    const entry: { child: ChildProcessWithoutNullStreams | null; status: TunnelStatus; expiresAt: number | null } = { child, expiresAt: null, status: { state: "starting", address: null, message: "Connecting to Pinggy", hint: null } };
    this.quick.set(row.id, entry);
    let output = "";
    let errors = "";
    let missing = false;
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => {
      if (entry.status.state === "online") return;
      output = (output + chunk.toString("utf8")).slice(-8192);
      const address = parsePinggyAddress(output);
      if (!address) return;
      entry.status = { state: "online", address, message: null, hint: null };
      entry.expiresAt = Date.now() + PINGGY_LIFETIME_MS;
    });
    child.stderr.on("data", (chunk: Buffer) => (errors = (errors + chunk.toString("utf8")).slice(-4096)));
    child.once("error", (err) => (missing = (err as NodeJS.ErrnoException).code === "ENOENT"));
    child.once("close", () => {
      if (this.quick.get(row.id) !== entry) return;
      entry.child = null;
      const wasOnline = entry.status.state === "online";
      const reason = errors.trim().split(/\r?\n/).filter((l) => !/^(Warning: Permanently added|Allocated port)/.test(l)).at(-1);
      entry.expiresAt = null;
      if (missing) entry.status = { state: "error", address: null, message: "This computer has no SSH client", hint: process.platform === "win32" ? "Windows: Settings → System → Optional features → add \"OpenSSH Client\"." : "Install it, for example with: sudo apt install openssh-client" };
      else if (wasOnline) entry.status = { ...OFF, message: "The temporary tunnel has ended. Opening it again gives you a new address." };
      else entry.status = { state: "error", address: null, message: `Pinggy could not be reached${reason ? `: ${reason.slice(0, 200)}` : ""}`, hint: "Try again in a moment. Some networks block outgoing SSH." };
    });
  }

  private closeQuick(id: string) {
    const entry = this.quick.get(id);
    this.quick.delete(id);
    if (entry?.child) end(entry.child);
  }

  // ---- own tunnel ----------------------------------------------------------

  async setManual(row: ServerRow, address: string, actor: Actor) {
    await this.save(row.id, { manualAddress: address || null });
    await this.d.activity.audit(actor, "tunnel.manual_address", row.id, { address });
  }

  // ---- helpers -------------------------------------------------------------

  private target(row: ServerRow): { host: string; port: number } {
    const any = !row.bindAddress || row.bindAddress === "0.0.0.0" || row.bindAddress === "::";
    return { host: any ? "127.0.0.1" : row.bindAddress, port: row.port };
  }

  /** Players of a Velocity network enter through the proxy; a backend refuses them. */
  private async requireOwnEntrance(row: ServerRow) {
    const owner = await this.d.proxies.proxyOf(row.id);
    if (owner) throw conflict(`This server is behind the proxy "${owner.proxy.name}"`, `Open the tunnel on "${owner.proxy.name}" instead; players reach this server through it.`);
  }

  private async record(row: ServerRow, actor: Actor, what: "opened" | "closed" | "removed", provider: "playit" | "pinggy") {
    const label = provider === "playit" ? "playit.gg" : "Pinggy";
    await this.d.activity.event(row.id, `tunnel.${what}`, `Internet tunnel (${label}) ${what === "opened" ? "turned on" : what === "closed" ? "turned off" : "removed"}`, { actor });
    await this.d.activity.audit(actor, `tunnel.${what}`, row.id, { provider });
  }

  private async row(id: string): Promise<TunnelRow | null> {
    return (await this.d.db.select().from(serverTunnels).where(eq(serverTunnels.serverId, id)))[0] ?? null;
  }

  private async save(serverId: string, patch: Partial<Omit<TunnelRow, "serverId">>) {
    await this.d.db.insert(serverTunnels).values({ serverId, ...patch }).onConflictDoUpdate({ target: serverTunnels.serverId, set: patch });
  }

  private exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(fn, fn);
    const settled = run.catch(() => undefined).then(() => {
      if (this.queues.get(id) === settled) this.queues.delete(id);
    });
    this.queues.set(id, settled);
    return run;
  }
}

/** Closing stdin lets the agent sign off; anything still there after a moment is ended. */
function end(child: ChildProcessWithoutNullStreams) {
  child.stdin.end();
  child.kill();
  const hard = setTimeout(() => child.exitCode === null && child.signalCode === null && child.kill("SIGKILL"), 5000);
  hard.unref();
  child.once("close", () => clearTimeout(hard));
}

function readLines(child: ChildProcessWithoutNullStreams, onLine: (line: string) => void) {
  let rest = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    if (rest.length > 1024 * 1024) rest = "";
    for (const line of lines) onLine(line);
  });
}
