import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import * as tar from "tar";
import { download, hashFile } from "@craftpanel/minecraft-providers";
import { parsePlayitMessage, PLAYIT_AGENT_VERSION, PLAYIT_SUBSCRIBE, PlayitApi, playitAsset, PlayitError, type PlayitLifecycle, type PlayitTunnelType } from "@craftpanel/network";
import { AppError, conflict, type PlayitAccount, type TunnelStatus } from "@craftpanel/shared";
import { SYSTEM_ACTOR, type Actor } from "../activity";
import { OFF, Queues, record, requireOwnEntrance, RETRY_DELAYS_MS, retryHint, target, type ServerRow, type TunnelDeps, type TunnelRow } from "./shared";
import { specKey, type TunnelHandler } from "./supervisor";

const CLAIM_LIFETIME_MS = 15 * 60_000;
const PROCESS = "playit";
/** playit.gg learns the agent's version a few seconds after it connected, and refuses new tunnels until then. */
const VERSION_WAIT_MS = 90_000;

/** A server's tunnel for Java players, and the one for Bedrock players. */
export type PlayitKind = "java" | "bedrock";
const KINDS = {
  java: { type: "minecraft-java", label: "playit.gg", id: "playitTunnelId", enabled: "playitEnabled", address: "playitAddress" },
  bedrock: { type: "nethernet-with-signaling", label: "playit.gg, Bedrock", id: "playitBedrockId", enabled: "playitBedrockEnabled", address: "playitBedrockAddress" },
} as const satisfies Record<PlayitKind, { type: PlayitTunnelType; label: string; id: keyof TunnelRow; enabled: keyof TunnelRow; address: keyof TunnelRow }>;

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
    case "ProxyProtocolNotSupportedByAgent":
    case "AgentVersionTooOld":
      return { message: "playit.gg doesn't accept the playit agent's version", hint: "Turn the tunnel off and on again in a minute. If that doesn't help, update CraftPanel." };
    default:
      return { message: err instanceof PlayitError ? err.message : `playit.gg: ${(err as Error).message}`, hint: "You can also create the tunnel at playit.gg yourself: type Minecraft Java, with this server's port as the local port. CraftPanel picks it up." };
  }
}

const refused = (err: unknown) => {
  const { message, hint } = explainPlayit(err);
  return new AppError(502, "playit_failed", message, hint);
};

export class PlayitTunnels {
  private api: (secret?: string) => PlayitApi;
  private stopped = true;

  // One agent process serves the tunnels of all servers.
  private running = false;
  private starting: Promise<void> | null = null;
  private stage: string | null = null;
  private agentError: { message: string; hint: string | null } | null = null;
  private lifecycle: PlayitLifecycle | null = null;
  private failures = 0;
  private retry: NodeJS.Timeout | null = null;
  private reported = false;
  private claim: { code: string; state: "waiting" | "approve" | "failed"; message: string | null; expiresAt: number; actor: Actor } | null = null;
  /** Problems with one tunnel, shown on the server's Network tab. */
  private problems = new Map<string, { message: string; hint: string }>();
  /** Tunnels just switched on that still have to be created or enabled at playit.gg, once the agent is connected. */
  private wanted = new Set<string>();
  private opening = new Set<string>();
  private queues = new Queues();

  constructor(private d: TunnelDeps, private opts: { fetch?: typeof fetch; agentPath?: string; claimPollMs?: number; createRetryMs?: number; /** A tunnel got its address, or another one. */ addressed?: (kind: PlayitKind, serverId: string) => void } = {}) {
    this.api = (secret) => new PlayitApi(secret ?? null, opts.fetch);
  }

  /** Runs the agent when it is needed, or picks up the one that kept running. */
  async sync() {
    this.stopped = false;
    // The runtime may have been restarted in the meantime.
    if (this.running && !this.d.processes.ids().includes(PROCESS)) this.running = false;
    await this.syncAgent();
  }

  reset() {
    this.stopped = true;
    this.claim = null;
    this.clearAgent();
  }

  async forget(id: string) {
    for (const kind of ["java", "bedrock"] as const) {
      this.problems.delete(`${kind}:${id}`);
      this.wanted.delete(`${kind}:${id}`);
    }
    await this.syncAgent();
  }

  status(kind: PlayitKind, t: TunnelRow | null): TunnelStatus {
    const c = KINDS[kind];
    if (!t?.[c.enabled]) return OFF;
    const address = t[c.address];
    const problem = this.problems.get(`${kind}:${t.serverId}`);
    if (problem) return { state: "error", address, ...problem };
    const agent = this.agentStatus();
    if (agent.state !== "online") return { state: agent.state === "error" ? "error" : "starting", address, message: agent.message, hint: agent.hint };
    const live = this.lifecycle?.tunnels.find((x) => x.id === t[c.id]);
    if (!t[c.id] || this.wanted.has(`${kind}:${t.serverId}`)) return { state: "starting", address, message: "Setting up the tunnel at playit.gg", hint: null };
    if (live?.disabled) return { state: "error", address, message: `playit.gg has switched this tunnel off: ${live.disabled}`, hint: "Open playit.gg → Tunnels to see why." };
    if (live) return { state: "online", address: live.address, message: null, hint: null };
    return { state: "starting", address, message: this.lifecycle?.pending.find((x) => x.id === t[c.id])?.message ?? "playit.gg is assigning an address", hint: null };
  }

  async account(mayLink: boolean): Promise<PlayitAccount> {
    const linked = !!(await this.d.settings.get()).playitSecret;
    const c = this.claim;
    return {
      unsupported: this.opts.agentPath || playitAsset() ? null : `playit.gg has no program for this system (${process.platform}, ${process.arch})`,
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
    if (this.stage) return { state: "starting", message: this.stage, hint: null };
    if (!this.running) return { state: "off", message: null, hint: null };
    return this.lifecycle?.state === "running" ? { state: "online", message: null, hint: null } : { state: "starting", message: "Connecting to playit.gg", hint: null };
  }

  // ---- linking a playit.gg account -----------------------------------------

  async link(actor: Actor) {
    if ((await this.d.settings.get()).playitSecret) throw conflict("playit.gg is already linked");
    if (!this.opts.agentPath && !playitAsset()) throw new AppError(400, "unsupported", "playit.gg has no program for this system", "Use one of the other ways on the Network tab.");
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
      await new Promise((r) => setTimeout(r, this.opts.claimPollMs ?? 2000).unref());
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
  async unlink(actor: Actor) {
    this.claim = null;
    await this.stopAgent();
    await this.d.settings.set({ playitSecret: "" });
    await this.d.store.saveAll({ playitTunnelId: null, playitEnabled: false, playitAddress: null, playitBedrockId: null, playitBedrockEnabled: false, playitBedrockAddress: null });
    this.problems.clear();
    this.wanted.clear();
    await this.d.activity.event(null, "tunnel.unlinked", "playit.gg unlinked, its tunnels are closed", { actor });
    await this.d.activity.audit(actor, "tunnel.playit_unlink", null);
  }

  // ---- the tunnels of one server -------------------------------------------

  async set(kind: PlayitKind, row: ServerRow, enabled: boolean, actor: Actor) {
    const c = KINDS[kind];
    await this.queues.run(row.id, async () => {
      const secret = (await this.d.settings.get()).playitSecret;
      if (enabled) {
        if (!secret) throw conflict("Link a playit.gg account first");
        await requireOwnEntrance(this.d.proxies, row);
        this.localTarget(kind, row, await this.d.store.row(row.id));
        await this.d.store.save(row.id, { [c.enabled]: true });
        this.wanted.add(`${kind}:${row.id}`);
      } else {
        this.wanted.delete(`${kind}:${row.id}`);
        const id = (await this.d.store.row(row.id))?.[c.id];
        // A tunnel deleted at playit.gg is as closed as it gets.
        if (id && secret) await unlessGone(this.api(secret).enableTunnel(id, false));
        await this.d.store.save(row.id, { [c.enabled]: false });
      }
      this.problems.delete(`${kind}:${row.id}`);
    });
    await record(this.d, row, actor, enabled ? "opened" : "closed", "playit", c.label);
    await this.syncAgent();
    void this.openWanted().catch(() => undefined);
  }

  /**
   * Creates or enables what is switched on. playit.gg refuses tunnels for an agent it has never seen online, so this
   * waits for the agent; its connection calls this again.
   */
  private async openWanted() {
    if (this.stopped || this.lifecycle?.state !== "running") return;
    for (const t of await this.d.store.all())
      for (const kind of ["java", "bedrock"] as const) {
        const key = `${kind}:${t.serverId}`;
        if (!t[KINDS[kind].enabled] || this.opening.has(key) || this.problems.has(key) || (t[KINDS[kind].id] && !this.wanted.has(key))) continue;
        this.opening.add(key);
        void this.open(kind, t.serverId, key).catch(() => undefined).finally(() => {
          this.opening.delete(key);
          // Switched off and on again in the meantime.
          if (this.wanted.has(key)) void this.openWanted().catch(() => undefined);
        });
      }
  }

  private async open(kind: PlayitKind, serverId: string, key: string) {
    const c = KINDS[kind];
    for (const end = Date.now() + VERSION_WAIT_MS; ; ) {
      // Not one long turn in the queue: switching off has to get through while this waits.
      const again = await this.queues.run(serverId, async () => {
        const secret = (await this.d.settings.get()).playitSecret;
        if (this.stopped || !secret || !(await this.d.store.row(serverId))?.[c.enabled]) return false;
        try {
          const id = await this.ensure(kind, await this.d.servers.row(serverId), secret);
          await this.d.store.save(serverId, { [c.id]: id });
          this.wanted.delete(key);
          this.problems.delete(key);
          return false;
        } catch (err) {
          if (err instanceof PlayitError && err.code === "AgentVersionTooOld" && Date.now() < end) return true;
          this.wanted.delete(key);
          this.problems.set(key, err instanceof AppError ? { message: err.message, hint: err.hint ?? "" } : explainPlayit(err));
          return false;
        }
      });
      if (!again) break;
      await new Promise((r) => setTimeout(r, this.opts.createRetryMs ?? 3000).unref());
    }
    await this.saveAddresses();
  }

  /** Deletes the tunnel at playit.gg; a new one gets another address. */
  async remove(kind: PlayitKind, row: ServerRow, actor: Actor) {
    const c = KINDS[kind];
    await this.queues.run(row.id, async () => {
      const id = (await this.d.store.row(row.id))?.[c.id];
      const secret = (await this.d.settings.get()).playitSecret;
      if (id && secret) await unlessGone(this.api(secret).deleteTunnel(id));
      await this.d.store.save(row.id, { [c.id]: null, [c.enabled]: false, [c.address]: null });
      this.problems.delete(`${kind}:${row.id}`);
      this.wanted.delete(`${kind}:${row.id}`);
    });
    await record(this.d, row, actor, "removed", "playit", c.label);
    await this.syncAgent();
  }

  private localTarget(kind: PlayitKind, row: ServerRow, t: TunnelRow | null) {
    if (kind === "java") return target(row);
    if (!t?.bedrockPort) throw conflict("Switch on Bedrock players first");
    return { host: "127.0.0.1", port: t.bedrockPort };
  }

  /** Finds, adopts or creates the tunnel for this server and points it at the server's port. */
  private async ensure(kind: PlayitKind, row: ServerRow, secret: string): Promise<string> {
    const c = KINDS[kind];
    const api = this.api(secret);
    const known = await this.d.store.row(row.id);
    const to = this.localTarget(kind, row, known);
    const all = await api.tunnels();
    // The agent's list may leave out tunnels that are switched off, so a known id is tried before a new one is made.
    const id = known?.[c.id];
    if (id) {
      try {
        await api.enableTunnel(id, true);
        const current = all.find((t) => t.id === id);
        if (!current || current.localPort !== to.port || current.localIp !== to.host) await move(api, id, to);
        if (kind === "java" && known.realIpsApplied) await api.setProxyProtocol(id, true);
        return id;
      } catch (err) {
        if (!(err instanceof PlayitError && err.code === "TunnelNotFound")) throw err;
      }
    }
    const taken = new Set((await this.d.store.all()).filter((t) => t.serverId !== row.id).flatMap((t) => [t.playitTunnelId, t.playitBedrockId]));
    // One the person made at playit.gg for this port.
    const own = all.find((t) => t.localPort === to.port && !taken.has(t.id) && (t.type === c.type || (kind === "java" && t.type === null)));
    if (own && own.localIp !== to.host) await move(api, own.id, to);
    // Names at playit.gg are ASCII and short.
    const name = `CraftPanel ${row.name.replace(/[^\x20-\x7e]/g, "").trim() || row.port}`.slice(0, 40).trim();
    const made = own?.id ?? (await api.createTunnel({ name, type: c.type, localIp: to.host, localPort: to.port }));
    if (kind === "java" && known?.realIpsApplied) await api.setProxyProtocol(made, true);
    return made;
  }

  /** Points the server's open tunnels at its current ports. Never holds up a server start. */
  follow(row: ServerRow, proxyProtocolChanged = false) {
    void this.queues.run(row.id, async () => {
      const t = await this.d.store.row(row.id);
      const secret = (await this.d.settings.get()).playitSecret;
      if (!t || !secret) return;
      for (const kind of ["java", "bedrock"] as const) {
        const id = t[KINDS[kind].id];
        if (!id || !t[KINDS[kind].enabled]) continue;
        try {
          const api = this.api(secret);
          const to = this.localTarget(kind, row, t);
          const current = (await api.tunnels()).find((x) => x.id === id);
          if (current && (current.localPort !== to.port || current.localIp !== to.host)) await move(api, id, to);
          if (kind === "java" && proxyProtocolChanged) await api.setProxyProtocol(id, t.realIpsApplied);
          this.problems.delete(`${kind}:${row.id}`);
        } catch (err) {
          this.problems.set(`${kind}:${row.id}`, explainPlayit(err));
        }
      }
    }).catch(() => undefined);
  }

  // ---- agent ---------------------------------------------------------------

  /** Runs the agent exactly while an account is linked and at least one server uses it. */
  private async syncAgent() {
    if (this.stopped) return;
    const { playitSecret } = await this.d.settings.get();
    const wanted = !!playitSecret && (await this.d.store.all()).some((t) => t.playitEnabled || t.playitBedrockEnabled);
    if (!wanted) return this.stopAgent();
    if (this.running || this.starting) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.agentError = null;
    this.starting = this.startAgent(playitSecret)
      .catch((err) => this.agentFailed(`The playit agent could not start: ${(err as Error).message}`))
      .finally(() => {
        this.stage = null;
        this.starting = null;
        // The last tunnel may have been switched off, or another account linked, during the download.
        if (!this.agentError) void this.syncAgent().catch(() => undefined);
      });
  }

  private async startAgent(secret: string) {
    const key = specKey([PLAYIT_AGENT_VERSION, secret]);
    const handler: TunnelHandler = {
      opened: () => {
        this.running = true;
        this.lifecycle = null;
      },
      line: ({ text, err }) => {
        const state = err ? null : parsePlayitMessage(text);
        if (state) void this.onLifecycle(state).catch(() => undefined);
      },
      exit: (p) => {
        this.running = false;
        this.lifecycle = null;
        this.agentFailed(p.exit?.error ? `The playit agent could not start: ${p.exit.error}` : `The playit agent stopped unexpectedly (code ${p.exit?.code})`);
      },
    };
    // Still running from before a dashboard restart. Its program file must not be touched then.
    if (this.d.processes.adopt(PROCESS, key, handler)) return;
    this.stage = "Preparing the playit agent";
    await fsp.mkdir(this.d.dir, { recursive: true, mode: 0o700 });
    await this.d.processes.close(PROCESS);
    const program = this.opts.agentPath ?? (await this.installAgent());
    // Unlinked, switched off or shut down while downloading.
    if (this.stopped || (await this.d.settings.get()).playitSecret !== secret) return;
    // The key goes through a private file: command lines are visible to every user of the machine. With --ipc stdio
    // the agent ends by itself when its owner goes away and closes the pipe.
    await this.d.processes
      .run(PROCESS, key, { program, args: ["--secret-path", "{file:playit.toml}", "--ipc", "stdio"], input: PLAYIT_SUBSCRIBE, files: { "playit.toml": `secret_key = ${JSON.stringify(secret)}\n` }, keep: ['"lifecycle"'] }, handler)
      .catch((err) => {
        this.running = false;
        throw err;
      });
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
    await this.saveAddresses();
    await this.openWanted();
  }

  private async saveAddresses() {
    const tunnels = this.lifecycle?.state === "running" ? this.lifecycle.tunnels : [];
    for (const t of await this.d.store.all())
      for (const kind of ["java", "bedrock"] as const) {
        const c = KINDS[kind];
        const live = tunnels.find((x) => x.id === t[c.id]);
        if (!live?.address || live.address === t[c.address]) continue;
        await this.d.store.save(t.serverId, { [c.address]: live.address });
        this.opts.addressed?.(kind, t.serverId);
      }
  }

  private agentFailed(message: string) {
    if (this.stopped) return;
    const delay = RETRY_DELAYS_MS[Math.min(this.failures++, RETRY_DELAYS_MS.length - 1)]!;
    this.agentError = { message, hint: retryHint(delay) };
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

  private clearAgent() {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.running = false;
    this.lifecycle = null;
    this.agentError = null;
    this.failures = 0;
    this.reported = false;
  }

  private async stopAgent() {
    this.clearAgent();
    await this.d.processes.close(PROCESS);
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
      this.stage = "Downloading the playit agent (about 10 MB)";
      await download({ url: asset.url, destination: file, checksum: { algorithm: "sha256", value: asset.sha256 }, maxBytes: 64 * 1024 * 1024 });
    }
    if (asset.inArchive) await tar.x({ file, cwd: dir, preservePaths: false }, [asset.inArchive]);
    if (process.platform !== "win32") await fsp.chmod(program, 0o700);
    for (const old of await fsp.readdir(this.d.dir)) if (/^playit-\d/.test(old) && old !== path.basename(dir)) await fsp.rm(path.join(this.d.dir, old), { recursive: true, force: true }).catch(() => undefined);
    return program;
  }
}

async function move(api: PlayitApi, id: string, to: { host: string; port: number }) {
  await api.moveTunnel(id, { localIp: to.host, localPort: to.port }).catch((err) => {
    if (!(err instanceof PlayitError && err.code === "NothingToUpdate")) throw err;
  });
}

async function unlessGone(change: Promise<void>) {
  await change.catch((err) => {
    if (!(err instanceof PlayitError && err.code === "TunnelNotFound")) throw refused(err);
  });
}
