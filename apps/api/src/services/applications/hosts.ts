import crypto from "node:crypto";
import { applicationHosts, applicationPlacements, applications, eq, type Database } from "@craftpanel/database";
import { AppError, badRequest, conflict, notFound, type ApplicationHostInfo, type ApplicationHostInput, type ApplicationHostRef, type ApplicationHostUpdate } from "@craftpanel/shared";
import { platformUrl, WorkloadError, type PlatformInfo, type ProviderType, type RemoteWorkload, type WorkloadFeature, type WorkloadProvider } from "@craftpanel/workloads";
import type { ActivityService, Actor } from "../activity";
import type { SecretBox } from "./secrets";

export type HostRow = typeof applicationHosts.$inferSelect;
const credentialContext = (id: string) => `application-host:${id}`;

const STATUS: Record<WorkloadError["kind"], number> = { unavailable: 503, unauthenticated: 502, denied: 409, not_found: 404, conflict: 409, busy: 409, invalid: 400, quota: 409, rate_limited: 429, unsupported: 409, failed: 409 };

/** Errors of a platform as answers of the API. 401 and 403 would say something about the dashboard's own session. */
export function asHostError(err: unknown, host: string): Error {
  if (!(err instanceof WorkloadError)) return err as Error;
  const message = err.kind === "unauthenticated" ? `${host} doesn't accept the credential any more` : err.message;
  const hint = err.kind === "unauthenticated" ? "It may have expired or been revoked. An owner enters a new one under Settings → Applications."
    : err.hint ?? (err.kind === "denied" ? `The credential may not do this on ${host}. Whoever looks after the platform can change that.` : undefined);
  return new AppError(STATUS[err.kind], `host_${err.kind}`, message, [hint, err.requestId && `Request ${err.requestId}`].filter(Boolean).join(" ") || undefined);
}

export interface HostOptions { pollMs?: number; retryMs?: number[] }

/** One connected platform while CraftPanel runs. */
export class HostConnection {
  info: PlatformInfo | null = null;
  problem: { message: string; hint: string | null } | null = null;
  workloads = new Map<string, RemoteWorkload>();
  private timer: NodeJS.Timeout | null = null;
  private reading: Promise<void> | null = null;
  private again = false;
  private failures = 0;
  private discoveredAt = 0;
  private closed = new AbortController();

  constructor(public row: HostRow, readonly provider: WorkloadProvider, private changed: (c: HostConnection) => Promise<void>, private o: HostOptions) {}

  get connected() { return this.info !== null && this.problem === null; }
  has(feature: WorkloadFeature) { return !!this.info?.features.has(feature); }

  close() {
    this.closed.abort();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Reads what is there. A call while another one is reading leads to one more reading, so the caller always sees a
   * state from after its call. Never rejects.
   */
  refresh(): Promise<void> {
    if (this.reading) { this.again = true; return this.reading; }
    return (this.reading = (async () => {
      try { do { this.again = false; await this.read(); } while (this.again && !this.closed.signal.aborted); }
      finally { this.reading = null; this.plan(); }
    })());
  }

  private async read() {
    let wait: number | undefined;
    try {
      // What it can do changes with its updates.
      if (!this.info || this.problem || Date.now() - this.discoveredAt > 10 * 60_000) {
        this.info = await this.provider.discover(this.closed.signal);
        this.discoveredAt = Date.now();
      }
      const list = await this.provider.list(this.closed.signal);
      this.workloads = new Map(list.map((w) => [w.id, w]));
      this.problem = null;
      this.failures = 0;
    } catch (raw) {
      if (this.closed.signal.aborted) return;
      const err = asHostError(raw, this.row.name) as Error & { hint?: string };
      this.problem = { message: err.message, hint: err.hint ?? null };
      this.failures++;
      if (raw instanceof WorkloadError) wait = raw.retryAfterMs ?? (raw.retryable ? undefined : 60_000);
    }
    this.wait = wait;
    if (!this.closed.signal.aborted) await this.changed(this).catch(() => undefined);
  }
  private wait: number | undefined;

  private plan() {
    if (this.closed.signal.aborted) return;
    if (this.timer) clearTimeout(this.timer);
    const retry = this.o.retryMs ?? [5_000, 10_000, 30_000, 60_000];
    const ms = this.failures ? Math.max(this.wait ?? 0, retry[Math.min(this.failures, retry.length) - 1]!) : (this.o.pollMs ?? 5_000);
    this.timer = setTimeout(() => void this.refresh(), ms);
    this.timer.unref();
  }
}

/** The connected platforms: their addresses and credentials, and a connection to each while applications are on. */
export class HostService {
  readonly connections = new Map<string, HostConnection>();
  private running = false;
  /** Called after each reading of a platform. */
  onChange: (c: HostConnection) => Promise<void> = async () => undefined;

  constructor(private db: Database, private box: SecretBox, private activity: ActivityService, readonly types: ProviderType[], private o: HostOptions = {}) {}

  rows(): Promise<HostRow[]> { return this.db.select().from(applicationHosts).orderBy(applicationHosts.createdAt); }

  async row(id: string): Promise<HostRow> {
    const [row] = await this.db.select().from(applicationHosts).where(eq(applicationHosts.id, id));
    if (!row) throw notFound("Platform");
    return row;
  }

  private type(kind: string): ProviderType {
    const type = this.types.find((t) => t.kind === kind);
    if (!type) throw badRequest("This kind of platform is unknown");
    return type;
  }

  /** The connection to work with, or why there is none. */
  async use(id: string): Promise<HostConnection> {
    const c = this.connections.get(id);
    if (c?.connected) return c;
    const row = await this.row(id);
    if (row.paused) throw new AppError(409, "host_paused", `The connection to ${row.name} is paused`, "An owner can resume it under Settings → Applications.");
    throw new AppError(503, "host_unavailable", c?.problem?.message ?? `${row.name} isn't connected yet`, c?.problem?.hint ?? undefined);
  }

  // ---- connecting ------------------------------------------------------------------------------

  /** Resolves at once; the first readings go on in the background. */
  async start() {
    this.running = true;
    for (const row of await this.rows()) await this.open(row);
  }

  stop() {
    this.running = false;
    for (const c of this.connections.values()) c.close();
    this.connections.clear();
  }

  private async open(row: HostRow): Promise<void> {
    this.connections.get(row.id)?.close();
    this.connections.delete(row.id);
    if (!this.running || row.paused) return;
    const type = this.types.find((t) => t.kind === row.kind);
    const credential = await this.box.open(row.credential, credentialContext(row.id));
    if (!type || credential === null) return;
    const c = new HostConnection(row, type.connect({ url: row.url, credential, ca: row.ca }), async (x) => {
      if (this.connections.get(row.id) !== x) return;
      if (x.connected) await this.db.update(applicationHosts).set({ lastSeenAt: Date.now(), info: JSON.stringify({ version: x.info!.version, apiVersion: x.info!.apiVersion }) }).where(eq(applicationHosts.id, row.id));
      await this.onChange(x);
    }, this.o);
    this.connections.set(row.id, c);
    void c.refresh();
  }

  // ---- telling -----------------------------------------------------------------------------------

  private async state(row: HostRow) {
    const c = this.connections.get(row.id);
    const unreadable = !row.paused && !c && this.running;
    return {
      connected: !!c?.connected,
      problem: unreadable ? "Its stored credential can't be read" : (c?.problem?.message ?? null),
      hint: unreadable ? "It was stored by another installation. Enter it again." : (c?.problem?.hint ?? null),
      features: [...(c?.info?.features ?? [])] as string[],
    };
  }

  async refs(): Promise<ApplicationHostRef[]> {
    return Promise.all((await this.rows()).map(async (r) => ({ id: r.id, provider: this.types.find((t) => t.kind === r.kind)?.name ?? r.kind, name: r.name, paused: r.paused, ...(await this.state(r)) })));
  }

  async list(): Promise<ApplicationHostInfo[]> {
    const count = await this.db.select({ hostId: applications.hostId }).from(applications);
    return Promise.all((await this.rows()).map(async (r) => {
      const info = this.connections.get(r.id)?.info ?? null;
      const known = JSON.parse(r.info ?? "{}") as { version?: string; apiVersion?: string };
      return {
        id: r.id, kind: r.kind, provider: this.types.find((t) => t.kind === r.kind)?.name ?? r.kind, name: r.name, url: r.url, paused: r.paused, ...(await this.state(r)), lastSeenAt: r.lastSeenAt,
        version: info?.version ?? known.version ?? null, apiVersion: info?.apiVersion ?? known.apiVersion ?? null, quota: info?.quota ?? null, credentialExpiresAt: info?.credentialExpiresAt ?? null,
        customCa: r.ca !== null, applications: count.filter((a) => a.hostId === r.id).length,
      };
    }));
  }

  // ---- changing -----------------------------------------------------------------------------------------

  /** Asks the platform who it is; nothing is stored that doesn't work. */
  private async probe(kind: string, name: string, settings: { url: string; credential: string; ca: string | null }): Promise<PlatformInfo> {
    try { return await this.type(kind).connect(settings).discover(); }
    catch (err) {
      if (err instanceof WorkloadError && err.kind === "unauthenticated") throw badRequest("The platform doesn't accept this credential", "Check that it was copied completely and hasn't expired.");
      throw asHostError(err, name);
    }
  }

  private address(url: string): string {
    try { return platformUrl(url).href.replace(/\/$/, ""); }
    catch (err) { throw asHostError(err, "The platform"); }
  }

  private async checkName(name: string, except?: string) {
    if ((await this.rows()).some((r) => r.id !== except && r.name.toLowerCase() === name.toLowerCase())) throw conflict(`There is already a platform called "${name}"`);
  }

  async add(input: ApplicationHostInput, actor: Actor): Promise<void> {
    await this.checkName(input.name);
    const url = this.address(input.url);
    const info = await this.probe(input.kind, input.name, { url, credential: input.credential, ca: input.ca });
    const id = crypto.randomUUID();
    const [row] = await this.db.insert(applicationHosts).values({
      id, kind: input.kind, name: input.name, url, ca: input.ca, credential: await this.box.seal(input.credential, credentialContext(id)),
      info: JSON.stringify({ version: info.version, apiVersion: info.apiVersion }), lastSeenAt: Date.now(), createdAt: Date.now(),
    }).returning();
    await this.activity.audit(actor, "application.host_add", id, { name: input.name, kind: input.kind, url });
    await this.open(row!);
    await this.connections.get(id)?.refresh();
  }

  async update(id: string, input: ApplicationHostUpdate, actor: Actor): Promise<void> {
    const row = await this.row(id);
    if (input.name) await this.checkName(input.name, id);
    const url = input.url === undefined ? row.url : this.address(input.url);
    // Otherwise whoever can change the address could have the stored credential sent anywhere.
    if (url !== row.url && !input.credential) throw badRequest("Enter the credential again to change the address", "The stored one is only ever sent to the address it was entered for.");
    const next = { name: input.name ?? row.name, url, ca: input.ca === undefined ? row.ca : input.ca, paused: input.paused ?? row.paused, credential: row.credential };
    if (input.credential || next.ca !== row.ca) {
      const credential = input.credential ?? (await this.box.open(row.credential, credentialContext(id)));
      if (credential === null) throw badRequest("Enter the credential again", "The stored one can't be read.");
      await this.probe(row.kind, next.name, { url, credential, ca: next.ca });
      next.credential = await this.box.seal(credential, credentialContext(id));
    }
    const [saved] = await this.db.update(applicationHosts).set(next).where(eq(applicationHosts.id, id)).returning();
    await this.activity.audit(actor, "application.host_update", id, { fields: Object.keys(input), ...(url !== row.url ? { url } : {}) });
    await this.open(saved!);
    await this.connections.get(id)?.refresh();
  }

  /** Forgets a platform. With `forget`, also its applications here; they go on running there. */
  async remove(id: string, forget: boolean, actor: Actor): Promise<string[]> {
    const row = await this.row(id);
    const apps = await this.db.select({ id: applications.id, name: applications.name }).from(applications).where(eq(applications.hostId, id));
    if (apps.length && !forget) throw conflict(`${apps.length === 1 ? "An application still runs" : `${apps.length} applications still run`} on ${row.name}`, "Delete them first, or remove the platform together with them; they then go on running there without CraftPanel.");
    this.connections.get(id)?.close();
    this.connections.delete(id);
    await this.db.delete(applicationPlacements).where(eq(applicationPlacements.hostId, id));
    await this.db.delete(applicationHosts).where(eq(applicationHosts.id, id));
    await this.activity.audit(actor, "application.host_remove", id, { name: row.name, forgotten: apps.map((a) => a.name) });
    return apps.map((a) => a.id);
  }
}
