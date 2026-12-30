import crypto from "node:crypto";
import { and, applicationPlacements, applicationRevisions, applications, applicationSecrets, desc, eq, ne, type Database } from "@craftpanel/database";
import {
  AppError, applicationCapabilities, badRequest, BLUEPRINTS, conflict, connectionOf, LOCAL_HOST, notFound, parseImage, secretsOf, volumesOf,
  type ApplicationCreateInput, type ApplicationDefinition, type ApplicationDetail, type ApplicationHostNode, type ApplicationMetricHistory, type ApplicationMetrics, type ApplicationRevisionInfo, type ApplicationStatus, type ApplicationSummary, type ApplicationUpdateInput,
  type ApplicationBackupInfo, type HostIssue, type HostVersionInfo, type ImageInfo, type MetricRange,
} from "@craftpanel/shared";
import { endpointName, RegistryClient, WorkloadError, type RemoteWorkload, type ResolvedImage, type WorkloadFeature, type WorkloadLogLine, type WorkloadPhase } from "@craftpanel/workloads";
import type { Hub } from "../../hub";
import type { ActivityService, Actor } from "../activity";
import type { JobHandle, JobService } from "../jobs";
import type { ApplicationBackend } from "./backend";
import { asHostError, type HostConnection, type HostService } from "./hosts";
import type { SecretBox } from "./secrets";
import { parseDefinition, secretContext, type ApplicationRow, type ApplicationService } from "./service";

type Placement = typeof applicationPlacements.$inferSelect;
type Entry = { row: ApplicationRow; place: Placement };
/** `approval`: proposed, somebody has to agree. `applying`: the platform has taken it on. */
interface Pending { kind: "create" | "configure" | "update"; stage: "approval" | "applying"; proposalId: string; definition: ApplicationDefinition; images: Record<string, string>; since: number; actor: string | null; revision?: number }

const UPDATE_CHECK_MS = 12 * 3600_000;
/** Waits before something that couldn't be sent is sent again. */
const RETRY_MS = [30_000, 60_000, 120_000, 300_000, 600_000];
const LONGEST_MS = 30 * 60_000;
const STATUS: Record<WorkloadPhase, ApplicationStatus> = { working: "deploying", starting: "starting", running: "running", unhealthy: "unhealthy", stopping: "stopping", stopped: "stopped", failed: "failed", unknown: "unknown" };
const MOVING: WorkloadPhase[] = ["working", "starting", "stopping"];
const reference = (id: string) => `craftpanel/${id}`;
const actorNamed = (username: string | null): Actor => ({ id: null, username });
/** What went wrong and why, in one text: it is read long after it happened. */
const told = (err: Error & { hint?: string }) => (err.hint ? `${err.message.replace(/\.$/, "")}. ${err.hint}` : err.message);
const pendingOf = (p: Placement) => (p.pending ? (JSON.parse(p.pending) as Pending) : null);

/**
 * Applications on connected platforms. CraftPanel keeps what should run and which workload that is; everything else
 * (secrets, data, backups, ways in, going back after a failed update) is the platform's. Nothing in here knows one
 * platform from another.
 */
export class RemoteApplications implements ApplicationBackend {
  private busy = new Map<string, ApplicationStatus>();
  private lastSent = new Map<string, string>();
  private retries = new Map<string, { count: number; at: number }>();
  private updateTimer: NodeJS.Timeout | null = null;

  constructor(
    private db: Database, readonly hosts: HostService, private local: ApplicationService, private hub: Hub, private activity: ActivityService, private jobs: JobService, private box: SecretBox,
    private registry: RegistryClient = new RegistryClient(), private o: { pollMs?: number; retryMs?: number } = {},
  ) { hosts.onChange = (c) => this.changed(c); }

  async start() {
    await this.hosts.start();
    this.updateTimer ??= setInterval(() => void this.checkAll().catch(() => undefined), UPDATE_CHECK_MS);
    this.updateTimer.unref();
  }
  stop() {
    this.hosts.stop();
    if (this.updateTimer) clearInterval(this.updateTimer);
    this.updateTimer = null;
    this.lastSent.clear();
  }

  // ---- reading ------------------------------------------------------------------------------------

  private async entries(hostId?: string): Promise<Entry[]> {
    const rows = await this.db.select({ row: applications, place: applicationPlacements }).from(applications).innerJoin(applicationPlacements, eq(applicationPlacements.applicationId, applications.id)).orderBy(applications.createdAt);
    return hostId ? rows.filter((r) => r.row.hostId === hostId) : rows;
  }

  private async find(id: string): Promise<Entry | null> { return (await this.entries()).find((e) => e.row.id === id) ?? null; }
  private async entry(id: string): Promise<Entry> { const e = await this.find(id); if (!e) throw notFound("Application"); return e; }

  private connection(e: Entry): HostConnection | undefined { return this.hosts.connections.get(e.row.hostId); }
  private live(e: Entry): RemoteWorkload | undefined { return e.place.workloadId ? this.connection(e)?.workloads.get(e.place.workloadId) : undefined; }
  /** What is known, however old. */
  private known(e: Entry): RemoteWorkload | null { return this.live(e) ?? (e.place.observed ? (JSON.parse(e.place.observed) as RemoteWorkload) : null); }

  private status(e: Entry, host: string): { status: ApplicationStatus; detail: string | null } {
    const busy = this.busy.get(e.row.id);
    if (busy) return { status: busy, detail: null };
    if (!e.place.workloadId) {
      if (pendingOf(e.place)) return { status: "waiting", detail: this.retries.has(e.row.id) ? `Waiting for ${host}` : `Waiting for approval on ${host}` };
      return e.row.lastError ? { status: "failed", detail: "It isn't set up yet" } : { status: "stopped", detail: null };
    }
    const c = this.connection(e);
    if (!c?.connected) return { status: "unknown", detail: `No connection to ${host}` };
    const w = this.live(e);
    // Deleted there, or on a node that the credential may no longer see: not known, so not claimed.
    if (!w) return { status: "unknown", detail: `${host} doesn't show it any more. It was deleted there, or CraftPanel may no longer see its node` };
    return { status: STATUS[w.phase], detail: w.phase === "running" ? null : w.message };
  }

  async running(id: string) { const p = this.live(await this.entry(id))?.phase; return p === "running" || p === "unhealthy" || p === "starting"; }
  isBusy(id: string) { return this.busy.has(id); }

  private async summaryOf(e: Entry): Promise<ApplicationSummary> {
    const { row, place } = e;
    const host = await this.hosts.row(row.hostId);
    const d = parseDefinition(row);
    const s = this.status(e, host.name);
    const nodeId = this.known(e)?.nodeId ?? place.nodeId;
    return {
      id: row.id, name: row.name, description: row.description, source: row.source, blueprint: row.blueprint, status: s.status, statusService: null, statusDetail: s.detail,
      images: [...new Set(d.services.map((x) => x.image))], ports: d.services.flatMap((x) => x.ports.map((p) => ({ ...p, service: x.name }))),
      updateAvailable: row.updates !== "{}", createdAt: row.createdAt, host: { id: host.id, name: host.name, node: nodeId ? (this.nodeNames.get(nodeId) ?? null) : null }, endpoints: this.known(e)?.endpoints ?? [],
    };
  }
  private nodeNames = new Map<string, string>();

  async list() { return Promise.all((await this.entries()).map((e) => this.summaryOf(e))); }
  async summary(id: string) { return this.summaryOf(await this.entry(id)); }

  async detail(id: string): Promise<ApplicationDetail> {
    const e = await this.entry(id);
    const { row, place } = e;
    const definition = parseDefinition(row);
    const summary = await this.summaryOf(e);
    const has = (f: WorkloadFeature) => !!this.connection(e)?.has(f);
    const w = this.known(e);
    const main = definition.services[0]!;
    const port = main.ports.find((p) => p.host !== null);
    const at = port && summary.endpoints.find((x) => x.name === endpointName(main.name, port));
    const connection = at?.host ? connectionOf(row.blueprint, definition, { host: at.host, port: at.port }) : [];
    const [revision] = row.revisionId ? await this.db.select().from(applicationRevisions).where(eq(applicationRevisions.id, row.revisionId)) : [];
    const pending = pendingOf(place);
    const storage = volumesOf(definition).length > 0;
    const base = applicationCapabilities(definition, { limits: true, connect: connection.length > 0 });
    return {
      ...summary, definition,
      capabilities: {
        ...base, network: false, tunnel: false, web: summary.endpoints.some((x) => x.url !== null), control: has("control"), logs: has("logs"), metrics: has("metrics"), configure: has("deploy"), updates: base.updates && has("update"), reveal: false, autoStart: false,
        backups: storage && has("backups"), backupCreate: has("backup-create"), backupRestore: has("backup-restore"), backupDelete: has("backup-delete"), rollback: has("rollback"),
      },
      services: definition.services.map((s) => w?.services.find((x) => x.name === s.name) ?? { name: s.name, state: "missing", health: null, exitCode: null, outOfMemory: false, startedAt: null, restarts: 0 }),
      secrets: JSON.parse(place.secrets) as string[], autoStart: true, desiredRunning: row.desiredRunning, lastError: row.lastError, revision: revision ? { number: revision.number, createdAt: revision.createdAt } : null, updatesCheckedAt: row.updatesCheckedAt, connection,
      pending: pending && { kind: pending.kind, approval: pending.stage === "approval", since: pending.since },
      drifted: !!w && w.proposalId === null && !w.update.running,
    };
  }

  async nodes(hostId: string): Promise<ApplicationHostNode[]> {
    const c = await this.hosts.use(hostId);
    try {
      const nodes = await c.provider.nodes();
      for (const n of nodes) this.nodeNames.set(n.id, n.name);
      return nodes;
    } catch (err) { throw asHostError(err, c.row.name); }
  }

  async check(hostId: string, definition: ApplicationDefinition): Promise<HostIssue[]> { return (await this.hosts.use(hostId)).provider.check(definition); }

  /** What an image says about itself, without any Docker: only its registry is asked. */
  async inspectImage(image: string): Promise<ImageInfo> {
    const { pinned: _, ...info } = await this.resolve(image);
    return info;
  }
  private async resolve(image: string) {
    try { return await this.registry.inspect(image, await this.local.auth(image)); }
    catch (err) { throw asHostError(err, parseImage(image).registry); }
  }

  // ---- following the platform -----------------------------------------------------------------------------

  /** After each reading of a platform. */
  private async changed(c: HostConnection) {
    const entries = await this.entries(c.row.id);
    if (c.connected && c.has("nodes") && entries.some((e) => { const n = this.live(e)?.nodeId; return n && !this.nodeNames.has(n); })) await this.nodes(c.row.id).catch(() => undefined);
    for (const e of entries) {
      if (c.connected) {
        // The answer to the request that created it was lost: its reference tells which one it is.
        const w = e.place.workloadId ? this.live(e) : [...c.workloads.values()].find((x) => x.reference === reference(e.row.id));
        if (w) await this.observe(e, w);
        if (!this.busy.has(e.row.id) && pendingOf(e.place)) await this.advance(e, c).catch(() => undefined);
      }
      await this.publish(e.row.id);
      this.sendMetrics(e);
    }
  }

  private async observe(e: Entry, w: RemoteWorkload) {
    const observed = JSON.stringify({ ...w, usage: null });
    if (e.place.workloadId !== w.id || e.place.observed !== observed) {
      await this.place(e, { workloadId: w.id, nodeId: w.nodeId, observed, observedAt: Date.now() });
    }
    const desiredRunning = w.wanted === "running";
    if (e.row.desiredRunning !== desiredRunning) { e.row.desiredRunning = desiredRunning; await this.local.save(e.row.id, { desiredRunning }); }
  }

  private async place(e: Entry, patch: Partial<Placement>) {
    Object.assign(e.place, patch);
    await this.db.update(applicationPlacements).set(patch).where(eq(applicationPlacements.applicationId, e.row.id));
  }

  private async publish(id: string) {
    const e = await this.find(id);
    if (!e) return;
    const s = await this.summaryOf(e);
    const text = JSON.stringify([s, e.place.pending, e.row.lastError]);
    if (this.lastSent.get(id) === text) return;
    this.lastSent.set(id, text);
    this.hub.broadcast({ type: "application", application: s });
    if (this.busy.has(id) || s.status === "unknown" || s.status === e.row.lastStatus) return;
    await this.local.save(id, { lastStatus: s.status });
    const why = s.statusDetail ? ` (${s.statusDetail})` : "";
    // A failed deployment has told so itself.
    if (s.status === "failed" && !e.row.lastError) await this.activity.event(null, "application.failed", `${s.name} stopped unexpectedly${why}`, { level: "error", applicationId: id });
    else if (s.status === "unhealthy") await this.activity.event(null, "application.unhealthy", `${s.name} is running, but its health check fails`, { level: "warn", applicationId: id });
    else if (s.status === "running" && ["failed", "unhealthy"].includes(e.row.lastStatus)) await this.activity.event(null, "application.recovered", `${s.name} is running again`, { applicationId: id });
  }

  private sendMetrics(e: Entry) {
    const metrics = this.metricsOf(e);
    if (metrics) for (const c of this.hub.clients) if (c.subscriptions.has(`application:${e.row.id}`)) this.hub.send(c, { type: "application-metrics", applicationId: e.row.id, metrics });
  }

  // ---- changes: proposed, approved, applied -----------------------------------------------------------------

  private async exclusive<T>(id: string, status: ApplicationStatus, host: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw conflict("Something else is happening to this application right now", "Wait until it is finished.");
    this.busy.set(id, status);
    try { await this.publish(id).catch(() => undefined); return await fn(); }
    catch (err) { throw asHostError(err, host); }
    finally { this.busy.delete(id); await this.publish(id).catch(() => undefined); }
  }

  /** Reads until `done` says so. While the platform can't be reached, nothing is concluded. */
  private async settle(c: HostConnection, workloadId: string, job: JobHandle, done: (w: RemoteWorkload | undefined) => boolean) {
    const until = Date.now() + LONGEST_MS;
    for (;;) {
      if (this.hosts.connections.get(c.row.id) !== c) throw new WorkloadError("unavailable", `The connection to ${c.row.name} was changed or switched off`, { hint: "The platform goes on by itself." });
      await c.refresh();
      const w = c.workloads.get(workloadId);
      if (c.connected && done(w)) return;
      job.progress(!c.connected ? `Waiting for ${c.row.name}` : (w?.message ?? (w?.confirmed === false ? "Waiting for the node" : "Working")));
      if (Date.now() > until) throw new WorkloadError("unavailable", `${c.row.name} hasn't finished this yet`, { hint: "It goes on there; the application's state follows." });
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 2000));
    }
  }

  private failure(w: RemoteWorkload, what = "The application didn't start") { return new WorkloadError("failed", w.message ? `${what}: ${w.message}` : what, { hint: "Its logs usually tell the reason." }); }

  /** True once it runs; throws when it won't. */
  private readonly up = (after: number) => (w: RemoteWorkload | undefined): boolean => {
    if (!w) throw new WorkloadError("not_found", "The platform doesn't show this application any more");
    if (w.revision < after || !w.confirmed || MOVING.includes(w.phase)) return false;
    if (w.phase === "failed" || w.phase === "unhealthy") throw this.failure(w);
    return w.phase === "running";
  };

  private async resolveAll(d: ApplicationDefinition, keep: Record<string, string>): Promise<Record<string, ResolvedImage>> {
    const out: Record<string, ResolvedImage> = {};
    for (const image of new Set(d.services.map((s) => s.image))) {
      const pinned = keep[image];
      // The digest that runs stays; only the registry's description of it is needed.
      const r = await this.resolve(pinned ?? image);
      out[image] = { pinned: pinned ?? r.pinned, user: r.user };
    }
    return out;
  }

  private async issues(c: HostConnection, d: ApplicationDefinition) {
    const [first, ...more] = c.provider.check(d);
    if (first) throw badRequest(`${first.message}${more.length ? ` (and ${more.length} more)` : ""}`, first.hint ?? `${c.row.name} can't run it like this.`);
  }

  private async propose(e: Entry, c: HostConnection, kind: Pending["kind"], definition: ApplicationDefinition, images: Record<string, ResolvedImage>, actor: Actor) {
    const before = pendingOf(e.place);
    let proposal;
    try { proposal = await c.provider.propose({ name: e.row.name, definition, images }); }
    catch (err) { throw asHostError(err, c.row.name); }
    if (before && before.proposalId !== proposal.id) await c.provider.withdraw(before.proposalId).catch(() => undefined);
    const pending: Pending = { kind, stage: "approval", proposalId: proposal.id, definition, images: Object.fromEntries(Object.entries(images).map(([k, v]) => [k, v.pinned])), since: Date.now(), actor: actor.username };
    this.retries.delete(e.row.id);
    await this.place(e, { pending: JSON.stringify(pending) });
    await this.local.save(e.row.id, { lastError: null });
    if (proposal.state === "waiting") await this.activity.event(null, "application.approval", `${e.row.name}: ${kind === "create" ? "its setup" : kind === "update" ? "the update" : "the change"} waits for approval on ${c.row.name}`, { actor, applicationId: e.row.id });
    await this.advance((await this.entry(e.row.id)), c);
    await this.publish(e.row.id);
  }

  /** Looks whether a proposal was decided, and goes on. Also picks up what a restart of CraftPanel interrupted. */
  private async advance(e: Entry, c: HostConnection) {
    const p = pendingOf(e.place)!;
    if ((this.retries.get(e.row.id)?.at ?? 0) > Date.now()) return;
    if (p.stage === "approval") {
      const proposal = await c.provider.proposal(p.proposalId);
      if (proposal?.state === "waiting") return;
      if (proposal?.state !== "approved") {
        const message = `${c.row.name} ${proposal ? "declined this" : "no longer has this proposal"}${proposal?.note ? `: ${proposal.note}` : ""}`;
        await this.place(e, { pending: null });
        if (e.place.workloadId) await this.dropSecrets(e.row.id);
        await this.local.save(e.row.id, { lastError: message });
        await this.activity.event(null, "application.deploy_failed", `${e.row.name}: ${message}`, { level: "error", applicationId: e.row.id });
        return;
      }
    }
    if (!this.busy.has(e.row.id)) void this.apply(e, c, p).catch(() => undefined);
  }

  /** The values that wait here for the platform. */
  private async waitingSecrets(id: string) { return this.local.secretValues(id); }
  private async dropSecrets(id: string) { await this.db.delete(applicationSecrets).where(eq(applicationSecrets.applicationId, id)); }

  private async signIn(c: HostConnection, p: Pending, nodeId: string | null): Promise<string | null> {
    const logins = new Map((await Promise.all(Object.keys(p.images).map((i) => this.local.auth(i)))).flatMap((l) => (l ? [[l.host, l]] : [])));
    if (!logins.size || !c.has("registries")) return nodeId;
    const save = async (node: string) => { for (const l of logins.values()) await c.provider.saveRegistry(node, l); return node; };
    if (nodeId) return save(nodeId);
    // A node can't see a private image before it has the sign-in, so it may only seem not to fit. One after the other,
    // so that the sign-in reaches no more nodes than necessary.
    let refused: unknown;
    try { return await save(await c.provider.bestNode(p.proposalId)); }
    catch (err) { if (!(err instanceof WorkloadError) || err.kind !== "quota") throw err; refused = err; }
    const nodes = (await c.provider.nodes()).filter((n) => n.online && !n.problem).sort((a, b) => (b.memoryFreeBytes ?? 0) - (a.memoryFreeBytes ?? 0));
    for (const n of nodes) {
      await save(n.id);
      try { return await c.provider.bestNode(p.proposalId); }
      catch (err) { if (!(err instanceof WorkloadError) || err.kind !== "quota") throw err; refused = err; }
    }
    throw refused;
  }

  private async apply(e: Entry, c: HostConnection, p: Pending): Promise<void> {
    const { row } = e;
    const actor = actorNamed(p.actor);
    const title = { create: `Set up ${row.name}`, configure: `Apply changes to ${row.name}`, update: `Update ${row.name}` }[p.kind];
    await this.exclusive(row.id, "deploying", c.row.name, () => this.jobs.run({ kind: p.kind === "update" ? "application.update" : "application.deploy", serverId: null, applicationId: row.id, title, actor }, async (job) => {
      try {
        if (p.stage === "approval") {
          job.progress(`Sending it to ${c.row.name}`);
          const secrets = await this.waitingSecrets(row.id);
          const now = e.place.workloadId ? await c.provider.get(e.place.workloadId) : null;
          if (e.place.workloadId && !now) throw new WorkloadError("not_found", `${c.row.name} doesn't show it any more`);
          const node = await this.signIn(c, p, now?.nodeId ?? e.place.nodeId);
          const w = !now ? await c.provider.create({ reference: reference(row.id), name: row.name, proposalId: p.proposalId, nodeId: node, secrets })
            : now.proposalId === p.proposalId ? (Object.keys(secrets).length ? await c.provider.setSecrets(now, secrets) : now)
            : p.kind === "update" ? await c.provider.update(now, p.proposalId) : await c.provider.configure(now, { proposalId: p.proposalId, secrets });
          p = { ...p, stage: "applying", revision: w.revision };
          await this.observe(e, w);
          await this.place(e, { pending: JSON.stringify(p), secrets: JSON.stringify(secretsOf(p.definition)) });
          // The platform has them now.
          await this.dropSecrets(row.id);
        }
        const settled = this.up(p.revision ?? 0);
        await this.settle(c, e.place.workloadId!, job, (w) => {
          if (p.kind === "update" && w && !w.update.running && w.confirmed && w.proposalId !== p.proposalId && w.update.last && !w.update.last.succeeded) throw new WorkloadError("failed", `${(w.update.last.message ?? "The new version didn't work").replace(/\.$/, "")}. The previous version runs again`);
          return !w?.update.running && settled(w);
        });
        this.retries.delete(row.id);
        await this.commit(e, p, null);
        if (p.kind !== "create") await this.activity.event(null, p.kind === "update" ? "application.updated" : "application.configured", p.kind === "update" ? `${row.name} updated` : `Changes to ${row.name} applied`, { actor, applicationId: row.id });
      } catch (raw) {
        const err = asHostError(raw, c.row.name) as Error & { hint?: string };
        // Unreachable is no result. What was sent is looked at again later, what wasn't is sent again.
        if (raw instanceof WorkloadError && raw.retryable) {
          const count = (this.retries.get(row.id)?.count ?? 0) + 1;
          this.retries.set(row.id, { count, at: Date.now() + Math.max(raw.retryAfterMs ?? 0, this.o.retryMs ?? RETRY_MS[Math.min(count, RETRY_MS.length) - 1]!) });
          await this.local.save(row.id, { lastError: `${err.message.replace(/\.$/, "")}. CraftPanel tries again by itself` });
          throw err;
        }
        this.retries.delete(row.id);
        await this.commit(e, p, told(err));
        await this.activity.event(null, "application.deploy_failed", `${title} failed: ${err.message}`, { level: "error", actor, applicationId: row.id });
        throw err;
      }
    }));
  }

  /** Notes how a change ended. A definition that the platform runs is the current one, even if it doesn't work. */
  private async commit(e: Entry, p: Pending, error: string | null) {
    const id = e.row.id;
    const [last] = await this.db.select({ number: applicationRevisions.number }).from(applicationRevisions).where(eq(applicationRevisions.applicationId, id)).orderBy(desc(applicationRevisions.number)).limit(1);
    const revision = { id: crypto.randomUUID(), applicationId: id, number: (last?.number ?? 0) + 1, definition: JSON.stringify(p.definition), images: JSON.stringify(p.images), reason: p.kind, state: error ? "failed" as const : "active" as const, error, actor: p.actor, createdAt: Date.now() };
    await this.db.insert(applicationRevisions).values(revision);
    const inPlace = p.stage === "applying" && p.kind !== "update";
    if (!error) await this.db.update(applicationRevisions).set({ state: "replaced" }).where(and(eq(applicationRevisions.applicationId, id), eq(applicationRevisions.state, "active"), ne(applicationRevisions.id, revision.id)));
    await this.local.save(id, { lastError: error, ...(!error || inPlace ? { definition: revision.definition } : {}), ...(error ? {} : { revisionId: revision.id, updates: "{}", ...(p.kind === "update" ? { updatesCheckedAt: Date.now() } : {}) }) });
    await this.place(e, { pending: null });
  }

  async create(input: ApplicationCreateInput, actor: Actor): Promise<ApplicationDetail> {
    const c = await this.hosts.use(input.host);
    if (!c.has("deploy")) throw conflict(`The credential for ${c.row.name} may not set up applications`);
    if (input.blueprint && !BLUEPRINTS.some((b) => b.id === input.blueprint)) throw badRequest("This template doesn't exist");
    if (await this.local.nameTaken(input.name)) throw conflict(`There is already an application called "${input.name}"`);
    const names = secretsOf(input.definition);
    const missing = names.filter((n) => !Object.hasOwn(input.secrets, n));
    if (missing.length) throw badRequest(`${missing.length === 1 ? "A value is" : "Values are"} missing: ${missing.join(", ")}`);
    await this.issues(c, input.definition);
    if (input.node && !(await this.nodes(input.host)).some((n) => n.id === input.node)) throw badRequest("This node doesn't exist");
    const images = await this.resolveAll(input.definition, {});
    const id = crypto.randomBytes(6).toString("hex");
    const now = Date.now();
    await this.db.batch([
      this.db.insert(applications).values({ id, hostId: input.host, name: input.name, description: input.description, source: input.source, blueprint: input.blueprint, definition: JSON.stringify(input.definition), autoStart: true, desiredRunning: true, createdAt: now, updatedAt: now }),
      this.db.insert(applicationPlacements).values({ applicationId: id, hostId: input.host, nodeId: input.node, secrets: JSON.stringify(names) }),
    ]);
    await this.local.setSecrets(id, Object.fromEntries(Object.entries(input.secrets).filter(([n]) => names.includes(n))));
    try { await this.propose(await this.entry(id), c, "create", input.definition, images, actor); }
    catch (err) { await this.local.erase(id); throw err; }
    await this.activity.event(null, "application.created", `Application "${input.name}" created on ${c.row.name}`, { actor, applicationId: id });
    await this.activity.audit(actor, "application.create", id, { name: input.name, host: c.row.name, images: Object.values(images).map((i) => i.pinned) });
    return this.detail(id);
  }

  async update(id: string, input: ApplicationUpdateInput, actor: Actor): Promise<ApplicationDetail> {
    const e = await this.entry(id);
    if (input.name && (await this.local.nameTaken(input.name, id))) throw conflict(`There is already an application called "${input.name}"`);
    const definition = input.definition ?? parseDefinition(e.row);
    const differs = JSON.stringify(definition) !== e.row.definition;
    const secrets = Object.fromEntries(Object.entries(input.secrets ?? {}).filter(([n]) => secretsOf(definition).includes(n)));
    if (differs || Object.keys(secrets).length) {
      const c = await this.hosts.use(e.row.hostId);
      this.requireIdle(e);
      if (!c.has(differs ? "deploy" : "secrets")) throw conflict(`The credential for ${c.row.name} may not change this`);
      const known = new Set([...(e.place.workloadId ? (JSON.parse(e.place.secrets) as string[]) : Object.keys(await this.waitingSecrets(id))), ...Object.keys(secrets)]);
      const missing = secretsOf(definition).filter((n) => !known.has(n));
      if (missing.length) throw badRequest(`${missing.length === 1 ? "A value is" : "Values are"} missing: ${missing.join(", ")}`, "Enter them under Secrets.");
      await this.issues(c, definition);
      const images = differs || !e.place.workloadId ? await this.resolveAll(definition, await this.currentImages(e)) : null;
      await this.local.setSecrets(id, secrets);
      if (images) await this.propose(e, c, e.place.workloadId ? "configure" : "create", definition, images, actor);
      else void this.replaceSecrets(e, c, secrets, actor).catch(() => undefined);
    }
    await this.local.save(id, { ...(input.name ? { name: input.name } : {}), ...(input.description === undefined ? {} : { description: input.description }) });
    await this.activity.audit(actor, "application.update", id, { fields: Object.keys(input), ...(input.secrets ? { secrets: Object.keys(input.secrets) } : {}) });
    await this.publish(id);
    return this.detail(id);
  }

  private requireIdle(e: Entry) {
    if (this.busy.has(e.row.id) || pendingOf(e.place)?.stage === "applying") throw conflict("Something else is happening to this application right now", "Wait until it is finished.");
  }

  /** Values alone need no approval. */
  private replaceSecrets(e: Entry, c: HostConnection, secrets: Record<string, string>, actor: Actor) {
    return this.work(e, c, "application.deploy", `Apply changes to ${e.row.name}`, "deploying", actor, async (w, job) => {
      try {
        const next = await c.provider.setSecrets(w, secrets);
        await this.settle(c, w.id, job, this.up(next.revision));
      } finally { await this.dropSecrets(e.row.id); }
      await this.activity.event(null, "application.configured", `Changes to ${e.row.name} applied`, { actor, applicationId: e.row.id });
    });
  }

  /** Runs something on the workload as it is now, as a job; a failure stays visible. */
  private work(e: Entry, c: HostConnection, kind: "application.deploy" | "application.update" | "application.backup" | "application.restore", title: string, status: ApplicationStatus, actor: Actor, fn: (w: RemoteWorkload, job: JobHandle) => Promise<void>): Promise<void> {
    return this.exclusive(e.row.id, status, c.row.name, () => this.jobs.run({ kind, serverId: null, applicationId: e.row.id, title, actor }, async (job) => {
      try {
        await fn(await this.workload(e, c), job);
        await this.local.save(e.row.id, { lastError: null });
      } catch (raw) {
        const err = asHostError(raw, c.row.name) as Error & { hint?: string };
        await this.local.save(e.row.id, { lastError: told(err) });
        await this.activity.event(null, `${kind}_failed`, `${title} failed: ${err.message}`, { level: "error", actor, applicationId: e.row.id });
        throw err;
      }
    }));
  }

  private async workload(e: Entry, c: HostConnection): Promise<RemoteWorkload> {
    const w = e.place.workloadId ? await c.provider.get(e.place.workloadId) : null;
    if (!w) throw new WorkloadError("not_found", e.place.workloadId ? `${c.row.name} doesn't show it any more` : `It isn't set up on ${c.row.name} yet`);
    return w;
  }

  /** Takes back a change that nobody has agreed to yet. */
  async cancel(id: string, actor: Actor) {
    const e = await this.entry(id);
    const p = pendingOf(e.place);
    if (!p || p.stage !== "approval" || this.busy.has(id)) throw conflict("There is nothing left to take back");
    const c = await this.hosts.use(e.row.hostId);
    await c.provider.withdraw(p.proposalId).catch((err) => { if (!(err instanceof WorkloadError) || err.kind !== "conflict") throw asHostError(err, c.row.name); });
    await this.place(e, { pending: null });
    if (e.place.workloadId) await this.dropSecrets(id);
    await this.activity.audit(actor, "application.cancel", id, { kind: p.kind });
    await this.publish(id);
  }

  async control(id: string, action: "start" | "stop" | "restart", actor: Actor): Promise<void> {
    const e = await this.entry(id);
    const c = await this.hosts.use(e.row.hostId);
    this.requireIdle(e);
    if (!e.place.workloadId) {
      if (action !== "start") throw conflict("It isn't set up yet");
      if (pendingOf(e.place)) throw conflict(`It waits for approval on ${c.row.name}`);
      const d = parseDefinition(e.row);
      await this.issues(c, d);
      return this.propose(e, c, "create", d, await this.resolveAll(d, {}), actor);
    }
    await this.exclusive(id, action === "stop" ? "stopping" : "starting", c.row.name, async () => {
      const w = await c.provider.control(await this.workload(e, c), action);
      await this.local.save(id, { desiredRunning: action !== "stop", lastError: null });
      await this.observe(e, w);
      await c.refresh();
    });
    await this.activity.event(null, `application.${action === "stop" ? "stopped" : `${action}ed`}`, `${e.row.name} ${action === "stop" ? "stopped" : `${action}ed`}`, { actor, applicationId: id });
  }

  /** Removes it from the platform with its data, or only from CraftPanel (`forget`). */
  async remove(id: string, { forget }: { forget: boolean }, actor: Actor) {
    const e = await this.entry(id);
    if (!forget) {
      const c = await this.hosts.use(e.row.hostId);
      if (!c.has("remove") && e.place.workloadId) throw conflict(`The credential for ${c.row.name} may not delete applications`, "Delete it on the platform, or remove it only from CraftPanel.");
      await this.exclusive(id, "stopping", c.row.name, async () => {
        const w = e.place.workloadId ? await c.provider.get(e.place.workloadId) : null;
        if (!w && e.place.workloadId) throw new WorkloadError("not_found", `${c.row.name} doesn't show it any more, so CraftPanel can't delete its data there`, { hint: "Remove it only from CraftPanel." });
        if (w) {
          await c.provider.remove(w);
          const job: JobHandle = { id: "", attempt: 1, progress: () => undefined };
          await this.settle(c, w.id, job, (x) => !x);
        }
        // Best effort: a proposal nobody uses is only clutter there.
        for (const proposal of new Set([w?.proposalId, pendingOf(e.place)?.proposalId])) if (proposal) await c.provider.withdraw(proposal).catch(() => undefined);
      });
    } else if (this.busy.has(id)) throw conflict("Something else is happening to this application right now", "Wait until it is finished.");
    await this.forget([id]);
    await this.activity.event(null, "application.deleted", `Application "${e.row.name}" ${forget ? "removed from CraftPanel" : "deleted"}`, { actor, level: "warn" });
    await this.activity.audit(actor, forget ? "application.forget" : "application.delete", id, { name: e.row.name });
  }

  async forget(ids: string[]) {
    for (const id of ids) { this.lastSent.delete(id); await this.local.erase(id); await this.local.gone(id); }
  }

  // ---- updates ------------------------------------------------------------------------------------------------------

  private async currentImages(e: Entry): Promise<Record<string, string>> {
    const [r] = e.row.revisionId ? await this.db.select().from(applicationRevisions).where(eq(applicationRevisions.id, e.row.revisionId)) : [];
    return r ? (JSON.parse(r.images) as Record<string, string>) : {};
  }

  async checkUpdates(id: string) {
    const e = await this.entry(id);
    const updates: Record<string, string> = {};
    for (const [image, pinned] of Object.entries(await this.currentImages(e))) {
      if (parseImage(image).digest) continue;
      const { digest } = await this.resolve(image);
      if (digest && !pinned.endsWith(digest)) updates[image] = digest;
    }
    await this.local.save(id, { updates: JSON.stringify(updates), updatesCheckedAt: Date.now() });
    if (Object.keys(updates).length && e.row.updates === "{}") await this.activity.event(null, "application.update_available", `An update is available for ${e.row.name}`, { applicationId: id });
    await this.publish(id);
  }
  private async checkAll() { for (const e of await this.entries()) if (e.row.revisionId) await this.checkUpdates(e.row.id).catch(() => undefined); }

  /** Proposes the newest images of the same tags. */
  async startUpdate(id: string, actor: Actor) {
    const e = await this.entry(id);
    const c = await this.hosts.use(e.row.hostId);
    this.requireIdle(e);
    if (pendingOf(e.place)) throw conflict(`Another change waits for approval on ${c.row.name}`, "Take it back first.");
    if (!e.row.revisionId || this.live(e)?.phase !== "running") throw badRequest("Start the application before you update it", "Then the platform can tell whether the new version works.");
    const d = parseDefinition(e.row);
    const images = await this.resolveAll(d, {});
    const now = await this.currentImages(e);
    if (Object.entries(images).every(([k, v]) => now[k] === v.pinned)) throw conflict("Everything is up to date");
    await this.propose(e, c, "update", d, images, actor);
  }

  async versions(id: string): Promise<HostVersionInfo[]> { return this.known(await this.entry(id))?.versions ?? []; }

  async rollback(id: string, versionId: string, actor: Actor) {
    const e = await this.entry(id);
    const c = await this.hosts.use(e.row.hostId);
    this.requireIdle(e);
    if (!c.has("rollback") || !(this.live(e)?.versions.some((v) => v.id === versionId))) throw notFound("Version");
    await this.work(e, c, "application.update", `Go back to an earlier version of ${e.row.name}`, "deploying", actor, async (w, job) => {
      const before = w.update.last?.at ?? 0;
      const next = await c.provider.rollback(w, versionId);
      let now: RemoteWorkload | undefined;
      await this.settle(c, w.id, job, (x) => {
        if (x && !x.update.running && x.confirmed && x.update.last && !x.update.last.succeeded && x.update.last.at > before) throw new WorkloadError("failed", `${(x.update.last.message ?? "The earlier version didn't work").replace(/\.$/, "")}. The present one runs again`);
        now = x;
        return !x?.update.running && this.up(next.revision)(x);
      });
      const d = parseDefinition(e.row);
      const images = Object.fromEntries(d.services.map((s) => [s.image, now!.images[s.name] ?? s.image]));
      await this.commit(e, { kind: "update", stage: "applying", proposalId: now!.proposalId ?? "", definition: d, images, since: Date.now(), actor: actor.username }, null);
      await this.activity.event(null, "application.updated", `${e.row.name} went back to an earlier version`, { actor, applicationId: id });
    });
  }

  async revisions(id: string): Promise<ApplicationRevisionInfo[]> { await this.entry(id); return this.local.revisions(id); }

  // ---- watching ------------------------------------------------------------------------------------------------------

  async followLogs(id: string, _tail: number, on: (l: WorkloadLogLine) => void, signal: AbortSignal) {
    const e = await this.entry(id);
    const c = await this.hosts.use(e.row.hostId);
    if (!c.has("logs") || !e.place.workloadId) return;
    await c.provider.followLogs(e.place.workloadId, parseDefinition(e.row).services.map((s) => s.name), on, signal);
  }

  async latest(id: string) { return this.metricsOf(await this.entry(id)); }

  private metricsOf(e: Entry): ApplicationMetrics | null {
    const u = this.live(e)?.usage;
    // One number for both directions; the dashboard only shows their sum.
    return u ? { ts: Date.now(), cpuPercent: u.cpuPercent, memoryBytes: u.memoryBytes, memoryLimitBytes: u.memoryLimitBytes, rxPerSecond: u.networkPerSecond, txPerSecond: u.networkPerSecond === null ? null : 0 } : null;
  }

  async history(id: string, range: MetricRange): Promise<ApplicationMetricHistory> {
    const e = await this.entry(id);
    if (range === "30d") throw badRequest("The platform keeps no history this long");
    if (!e.place.workloadId) return range === "1h" ? { range, samples: [] } : { range, resolutionMs: 60_000, buckets: [] };
    const c = await this.hosts.use(e.row.hostId);
    try {
      const h = await c.provider.history(e.place.workloadId, range);
      if (range === "1h") return { range, samples: h.points.map((p) => ({ ts: p.ts, cpuPercent: p.cpuAvg, memoryBytes: p.memoryAvg, memoryLimitBytes: null, rxPerSecond: p.networkPerSecond, txPerSecond: 0 })) };
      return { range, resolutionMs: h.resolutionMs, buckets: h.points.map((p) => ({ ts: p.ts, cpuAvg: p.cpuAvg, cpuMax: p.cpuMax, memoryAvg: p.memoryAvg, memoryMax: p.memoryMax, rxAvg: p.networkPerSecond, txAvg: 0 })) };
    } catch (err) { throw asHostError(err, c.row.name); }
  }

  // ---- backups: made and kept by the platform -----------------------------------------------------------------------------

  private async withWorkload(id: string, feature: WorkloadFeature): Promise<{ e: Entry; c: HostConnection; workloadId: string }> {
    const e = await this.entry(id);
    const c = await this.hosts.use(e.row.hostId);
    if (!c.has(feature)) throw conflict(`The credential for ${c.row.name} may not do this`);
    if (!e.place.workloadId) throw conflict("This application has never run, so there is nothing to back up");
    return { e, c, workloadId: e.place.workloadId };
  }

  async backups(id: string): Promise<ApplicationBackupInfo[]> {
    if (!(await this.entry(id)).place.workloadId) return [];
    const { c, workloadId } = await this.withWorkload(id, "backups");
    try { return (await c.provider.backups(workloadId)).map((b) => ({ id: b.id, applicationId: id, filename: "", size: b.sizeBytes, kind: "platform" as const, reason: b.reason, status: "completed" as const, error: null, createdAt: b.createdAt })); }
    catch (err) { throw asHostError(err, c.row.name); }
  }

  /** Until the platform is done with a backup or restore; it reports a problem in the workload. */
  private async finished(c: HostConnection, before: RemoteWorkload, job: JobHandle) {
    let seen = false;
    const from = Date.now();
    await this.settle(c, before.id, job, (w) => {
      if (!w) throw new WorkloadError("not_found", "The platform doesn't show this application any more");
      if (w.phase === "working" || !w.confirmed) { seen = true; return false; }
      if (w.backup.problem && (seen || w.backup.problem !== before.backup.problem)) throw new WorkloadError("failed", w.backup.problem);
      // It may have been too quick to be seen working.
      return !MOVING.includes(w.phase) && (seen || w.backup.lastAt !== before.backup.lastAt || Date.now() - from > 20_000);
    });
  }

  async createBackup(id: string, _kind: "manual" | "scheduled", actor: Actor) {
    const { e, c } = await this.withWorkload(id, "backup-create");
    this.requireIdle(e);
    await this.work(e, c, "application.backup", `Back up ${e.row.name}`, "stopping", actor, async (w, job) => {
      await c.provider.createBackup(w.id);
      await this.finished(c, w, job);
      await this.activity.event(null, "application.backup_created", `Backup of ${e.row.name} created on ${c.row.name}`, { actor, applicationId: id });
    });
  }

  async restoreBackup(id: string, backupId: string, actor: Actor) {
    const { e, c } = await this.withWorkload(id, "backup-restore");
    this.requireIdle(e);
    await this.activity.audit(actor, "application.restore", id, { backup: backupId });
    await this.work(e, c, "application.restore", `Restore ${e.row.name}`, "deploying", actor, async (w, job) => {
      await c.provider.restoreBackup(w.id, backupId);
      await this.finished(c, w, job);
      await this.activity.event(null, "application.restored", `${e.row.name} restored from a backup`, { actor, applicationId: id });
    });
  }

  async deleteBackup(id: string, backupId: string, actor: Actor) {
    const { c, workloadId } = await this.withWorkload(id, "backup-delete");
    try { await c.provider.deleteBackup(workloadId, backupId); } catch (err) { throw asHostError(err, c.row.name); }
    await this.activity.audit(actor, "application.backup_delete", id, { backup: backupId });
  }
}

