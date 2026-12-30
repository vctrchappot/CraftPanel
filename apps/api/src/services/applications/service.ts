import crypto from "node:crypto";
import type { z } from "zod";
import { and, applicationMetricBuckets, applicationRevisions, applications, applicationSecrets, desc, eq, inArray, registries, scheduleRuns, schedules, type Database } from "@craftpanel/database";
import { EngineError, isAllowedFolder, volumeName, type ContainerEngine, type DeployRequest, type EngineInfo, type RegistryAuth } from "@craftpanel/containers";
import {
  AppError, applicationCapabilities, applicationStatus, badRequest, BLUEPRINTS, conflict, connectionOf, LOCAL_HOST, notFound, parseImage, pinnedImage, secretsOf, volumesOf,
  type ApplicationCreateInput, type ApplicationDefinition, type ApplicationDetail, type ApplicationRevisionInfo, type ApplicationsState, type ApplicationStatus, type ApplicationSummary, type ApplicationUpdateInput, type ImageInfo, type registrySchema, type ServiceState,
} from "@craftpanel/shared";
import type { Hub } from "../../hub";
import { SYSTEM_ACTOR, type ActivityService, type Actor } from "../activity";
import type { JobHandle, JobService } from "../jobs";
import { publishedPorts, type PortRegistry } from "../ports";
import type { SettingsService } from "../settings";
import { Queues } from "../tunnels/shared";
import type { SecretBox } from "./secrets";

export type ApplicationRow = typeof applications.$inferSelect;
export type RevisionRow = typeof applicationRevisions.$inferSelect;
type Reason = RevisionRow["reason"];

const RECONNECT_MS = 5_000;
const UPDATE_CHECK_MS = 12 * 3600_000;
/** Without a health check: how long a service has to stay up after a deployment. */
const SETTLE_MS = 3_000;

export const parseDefinition = (r: { definition: string }) => JSON.parse(r.definition) as ApplicationDefinition;
export const volumesInUse = (r: Pick<ApplicationRow, "volumes">) => JSON.parse(r.volumes) as Record<string, number>;
const DEPLOYMENT_FAILED = "The last deployment failed";
export const secretContext = (id: string, name: string) => `application:${id}:${name}`;

/** Errors of the container engine as answers of the API. */
export function asAppError(err: unknown): Error {
  if (!(err instanceof EngineError)) return err as Error;
  const unavailable = ["no_docker", "no_service", "no_service_access", "no_access", "no_compose", "no_cli", "too_old", "connection_lost", "timeout"].includes(err.code);
  return new AppError(unavailable ? 503 : 409, err.code, err.message, err.hint);
}

/** What a deployment starts from; changes only when it succeeded. */
interface Plan {
  definition: ApplicationDefinition;
  images: Record<string, string>;
  volumes: Record<string, number>;
  secrets: Record<string, string>;
  autoStart: boolean;
  recreate: boolean;
}

/**
 * Hosted applications: what should run (database) and what does (container engine). Every change to a running
 * application is a deployment: it becomes a revision only once the containers work, otherwise the previous one comes back.
 */
export class ApplicationService {
  private engineInfo: EngineInfo | null = null;
  private problem: { message: string; hint: string | null } | null = null;
  private live = new Map<string, ServiceState[]>();
  /** What is being done to an application right now; hides the states in between. */
  private busy = new Map<string, ApplicationStatus>();
  /** Images that running deployments need, with how many need them. */
  private wanted = new Map<string, number>();
  private lastSent = new Map<string, string>();
  private queues = new Queues();
  private loop: AbortController | null = null;
  private refreshing: Promise<void> | null = null;
  private again = false;
  private updateTimer: NodeJS.Timeout | null = null;
  readonly hooks = {
    /** The ports or the state changed (tunnels follow). */
    changed: [] as ((row: ApplicationRow) => Promise<void>)[],
    deleted: [] as ((id: string) => Promise<void>)[],
    /** Runs instead of a start when an imported application still needs its data; true when it did the work. */
    restoreImported: null as ((row: ApplicationRow, actor: Actor) => Promise<boolean>) | null,
    /** Copies the data into fresh volumes before an update; returns their generations. */
    copyData: null as ((row: ApplicationRow, job: JobHandle, actor: Actor) => Promise<Record<string, number>>) | null,
  };

  constructor(
    private db: Database, readonly engine: ContainerEngine, private hub: Hub, readonly activity: ActivityService, private settings: SettingsService,
    readonly jobs: JobService, readonly ports: PortRegistry, readonly box: SecretBox, private o: { settleMs?: number; pollMs?: number } = {},
  ) {
    const again = "The application was started again with its last working version. Check it, then repeat the change.";
    for (const kind of ["application.deploy", "application.update", "application.restore", "application.backup"] as const)
      jobs.onInterrupted(kind, {
        hint: async (job) => ((await this.isLocal(job.applicationId)) ? (kind === "application.backup" ? "No backup was written. Create it again." : again) : "The platform it runs on finishes or undoes this by itself. Look at the application's state."), cleanup: async (job) => { if (job.applicationId && (await this.isLocal(job.applicationId))) this.interrupted.add(job.applicationId); },
      });
  }
  private interrupted = new Set<string>();

  // ---- connection ----------------------------------------------------------------------

  async enabled() { return (await this.settings.get()).applicationsEnabled; }

  async requireEnabled() {
    if (!(await this.enabled())) throw new AppError(409, "applications_off", "Applications are switched off", "The owner can switch them on under Settings → Applications.");
  }

  get connected() { return this.engineInfo !== null; }

  private requireEngine(): EngineInfo {
    if (!this.engineInfo) throw new AppError(503, "engine_unavailable", this.problem?.message ?? "The container service isn't connected yet", this.problem?.hint ?? undefined);
    return this.engineInfo;
  }

  async state(): Promise<Omit<ApplicationsState, "hosts">> {
    const e = this.engineInfo;
    return {
      enabled: await this.enabled(),
      engine: { connected: !!e, version: e?.version ?? null, architecture: e?.architecture ?? null, limits: e?.limits ?? false, hostFolders: e?.hostFolders ?? [], problem: e ? null : (this.problem?.message ?? null), hint: e ? null : (this.problem?.hint ?? null) },
    };
  }

  async setEnabled(enabled: boolean, actor: Actor): Promise<void> {
    await this.settings.set({ applicationsEnabled: enabled });
    await this.activity.audit(actor, enabled ? "applications.enable" : "applications.disable", null);
    if (enabled) await this.start();
    else this.stop();
  }

  /** Connects if the section is on. Resolves after the first attempt. */
  async start(): Promise<void> {
    if (this.loop || !(await this.enabled())) return;
    const loop = (this.loop = new AbortController());
    for (const r of await this.db.select().from(applicationRevisions).where(eq(applicationRevisions.state, "deploying")))
      await this.db.update(applicationRevisions).set({ state: "failed", error: "CraftPanel stopped during this deployment" }).where(eq(applicationRevisions.id, r.id));
    await new Promise<void>((first) => void this.run(loop.signal, first));
    this.updateTimer = setInterval(() => void this.checkUpdates().catch(() => undefined), UPDATE_CHECK_MS);
    this.updateTimer.unref();
  }

  /** Lets go of the engine. The containers keep running. */
  stop() {
    this.loop?.abort();
    this.loop = null;
    if (this.updateTimer) clearInterval(this.updateTimer);
    this.updateTimer = null;
    this.engineInfo = null;
    this.problem = null;
    this.live.clear();
    this.lastSent.clear();
  }

  private async run(signal: AbortSignal, first: () => void) {
    let failures = 0;
    while (!signal.aborted) {
      const attempt = new AbortController();
      const stop = () => attempt.abort();
      signal.addEventListener("abort", stop, { once: true });
      try {
        const info = await this.engine.info();
        // Watching before looking: nothing that changes in between is missed.
        const watching = this.engine.watch(() => void this.refresh().catch(() => undefined), attempt.signal);
        watching.catch(() => undefined);
        await this.load();
        if (signal.aborted) return;
        this.engineInfo = info;
        this.problem = null;
        failures = 0;
        await this.afterConnect();
        await this.publish();
        first();
        await watching;
        throw new Error("The connection to Docker ended");
      } catch (err) {
        attempt.abort();
        signal.removeEventListener("abort", stop);
        if (signal.aborted) return first();
        const e = asAppError(err) as Error & { hint?: string };
        this.engineInfo = null;
        this.problem = { message: e.message, hint: e.hint ?? null };
        this.live.clear();
        await this.publish().catch(() => undefined);
        first();
        await new Promise<void>((r) => { const t = setTimeout(r, failures++ ? RECONNECT_MS : 500); t.unref(); signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
      }
    }
  }

  /** Applications that shouldn't come back with the computer, and those whose change was interrupted. */
  private async afterConnect() {
    for (const row of await this.rows()) {
      const services = this.live.get(row.id) ?? [];
      // Docker leaves these stopped after the computer restarted; that is no failure.
      if (row.desiredRunning && !row.autoStart && services.length && services.every((s) => s.state === "exited" && [0, 137, 143, 255].includes(s.exitCode ?? -1))) await this.save(row.id, { desiredRunning: false });
      if (!this.interrupted.delete(row.id)) continue;
      if (row.desiredRunning && row.revisionId) void this.startApplication(row.id, SYSTEM_ACTOR).catch(() => undefined);
    }
  }

  private async load() { this.live = new Map((await this.engine.list()).map((a) => [a.id, a.services])); }

  /** Reads the containers' states again; calls during a run are folded into one more. */
  private refresh(): Promise<void> {
    if (this.refreshing) { this.again = true; return this.refreshing; }
    return (this.refreshing = (async () => {
      try {
        do { this.again = false; await this.load(); await this.publish(); } while (this.again);
      } finally { this.refreshing = null; }
    })());
  }

  /** Tells dashboards what changed, and people about failures. */
  private async publish(only?: string) {
    for (const row of await this.rows()) {
      if (only && row.id !== only) continue;
      const s = await this.summary(row);
      const text = JSON.stringify(s);
      if (this.lastSent.get(row.id) === text) continue;
      this.lastSent.set(row.id, text);
      this.hub.broadcast({ type: "application", application: s });
      if (this.busy.has(row.id) || s.status === "unknown" || s.status === row.lastStatus) continue;
      await this.save(row.id, { lastStatus: s.status });
      const why = `${s.statusService && row.definition.includes(s.statusService) && s.images.length > 1 ? `${s.statusService}: ` : ""}${s.statusDetail ?? ""}`;
      // A failed deployment has told so itself.
      if (s.status === "failed" && s.statusDetail === DEPLOYMENT_FAILED) continue;
      if (s.status === "failed") await this.activity.event(null, "application.failed", `${row.name} stopped unexpectedly${why ? ` (${why})` : ""}`, { level: "error", applicationId: row.id });
      else if (s.status === "unhealthy") await this.activity.event(null, "application.unhealthy", `${row.name} is running, but its health check fails`, { level: "warn", applicationId: row.id });
      else if (s.status === "running" && ["failed", "unhealthy"].includes(row.lastStatus)) await this.activity.event(null, "application.recovered", `${row.name} is running again`, { applicationId: row.id });
    }
  }

  // ---- reading -------------------------------------------------------------------------------

  /** Those on this computer. Applications on other platforms belong to `RemoteApplications`. */
  rows(): Promise<ApplicationRow[]> { return this.db.select().from(applications).where(eq(applications.hostId, LOCAL_HOST)).orderBy(applications.createdAt); }

  private async isLocal(id: string | null) { return !!id && (await this.rows()).some((r) => r.id === id); }

  async nameTaken(name: string, except?: string) {
    return (await this.db.select({ id: applications.id, name: applications.name }).from(applications)).some((r) => r.id !== except && r.name.toLowerCase() === name.toLowerCase());
  }

  async row(id: string): Promise<ApplicationRow> {
    const [row] = await this.db.select().from(applications).where(and(eq(applications.id, id), eq(applications.hostId, LOCAL_HOST)));
    if (!row) throw notFound("Application");
    return row;
  }

  save(id: string, patch: Partial<ApplicationRow>) { return this.db.update(applications).set({ ...patch, updatedAt: Date.now() }).where(eq(applications.id, id)); }

  status(row: ApplicationRow): { status: ApplicationStatus; service: string | null; detail: string | null } {
    const busy = this.busy.get(row.id);
    if (busy) return { status: busy, service: null, detail: null };
    if (!this.connected) return { status: "unknown", service: null, detail: null };
    const services = this.live.get(row.id) ?? [];
    if (!services.length && row.lastError) return { status: "failed", service: null, detail: DEPLOYMENT_FAILED };
    if (!services.length && row.desiredRunning) return { status: "failed", service: null, detail: "Its containers are gone; start it to create them again" };
    return applicationStatus(services, row.desiredRunning);
  }

  running(id: string) { return (this.live.get(id) ?? []).some((s) => s.state === "running"); }
  isBusy(id: string) { return this.busy.has(id); }

  async summary(row: ApplicationRow): Promise<ApplicationSummary> {
    const d = parseDefinition(row);
    const s = this.status(row);
    return {
      id: row.id, name: row.name, description: row.description, source: row.source, blueprint: row.blueprint, status: s.status, statusService: s.service, statusDetail: s.detail,
      images: [...new Set(d.services.map((x) => x.image))], ports: d.services.flatMap((x) => x.ports.map((p) => ({ ...p, service: x.name }))),
      updateAvailable: Object.keys(JSON.parse(row.updates) as object).length > 0, createdAt: row.createdAt, host: null, endpoints: [],
    };
  }

  async list() { return Promise.all((await this.rows()).map((r) => this.summary(r))); }

  async detail(id: string): Promise<ApplicationDetail> {
    const row = await this.row(id);
    const definition = parseDefinition(row);
    const revision = row.revisionId ? await this.revision(row.revisionId) : null;
    const connection = connectionOf(row.blueprint, definition);
    return {
      ...(await this.summary(row)), definition, capabilities: applicationCapabilities(definition, { limits: this.engineInfo?.limits ?? true, connect: connection.length > 0 }),
      services: definition.services.map((s) => this.live.get(id)?.find((l) => l.name === s.name) ?? { name: s.name, state: "missing", health: null, exitCode: null, outOfMemory: false, startedAt: null, restarts: 0 }),
      secrets: (await this.db.select({ name: applicationSecrets.name }).from(applicationSecrets).where(eq(applicationSecrets.applicationId, id))).map((s) => s.name).sort(),
      autoStart: row.autoStart, desiredRunning: row.desiredRunning, lastError: row.lastError, revision: revision && { number: revision.number, createdAt: revision.createdAt }, updatesCheckedAt: row.updatesCheckedAt, connection, pending: null, drifted: false,
    };
  }

  private async revision(id: string): Promise<RevisionRow | null> { return (await this.db.select().from(applicationRevisions).where(eq(applicationRevisions.id, id)))[0] ?? null; }

  async revisions(id: string): Promise<ApplicationRevisionInfo[]> {
    const rows = await this.db.select().from(applicationRevisions).where(eq(applicationRevisions.applicationId, id)).orderBy(desc(applicationRevisions.number)).limit(50);
    return rows.map((r) => ({ id: r.id, number: r.number, reason: r.reason, state: r.state, images: JSON.parse(r.images), error: r.error, actor: r.actor, createdAt: r.createdAt }));
  }

  // ---- values --------------------------------------------------------------------------------------

  async secretValues(id: string): Promise<Record<string, string>> {
    return this.openSecrets(id, Object.fromEntries((await this.db.select().from(applicationSecrets).where(eq(applicationSecrets.applicationId, id))).map((s) => [s.name, s.value])));
  }

  async setSecrets(id: string, values: Record<string, string>) {
    for (const [name, value] of Object.entries(values)) {
      const sealed = await this.box.seal(value, secretContext(id, name));
      await this.db.insert(applicationSecrets).values({ applicationId: id, name, value: sealed, updatedAt: Date.now() }).onConflictDoUpdate({ target: [applicationSecrets.applicationId, applicationSecrets.name], set: { value: sealed, updatedAt: Date.now() } });
    }
  }

  /** Values as a backup carries them; those of another installation can't be read and are left out. */
  async openSecrets(id: string, sealed: Record<string, string>): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [name, text] of Object.entries(sealed)) {
      const value = await this.box.open(text, secretContext(id, name));
      if (value !== null) out[name] = value;
    }
    return out;
  }

  /** Shows one value to somebody who may change it anyway, and leaves a trace. */
  async reveal(id: string, name: string, actor: Actor): Promise<string> {
    await this.row(id);
    const value = (await this.secretValues(id))[name];
    if (value === undefined) throw notFound("Value");
    await this.activity.audit(actor, "application.reveal_secret", id, { name });
    return value;
  }

  private requireSecrets(d: ApplicationDefinition, values: Record<string, string>) {
    const missing = secretsOf(d).filter((n) => !Object.hasOwn(values, n));
    if (missing.length) throw badRequest(`${missing.length === 1 ? "A value is" : "Values are"} missing: ${missing.join(", ")}`, "Enter them under Secrets.");
  }

  // ---- registries ---------------------------------------------------------------------------------------

  async registries() { return (await this.db.select().from(registries).orderBy(registries.host)).map(({ id, host, username, createdAt }) => ({ id, host, username, createdAt })); }

  async addRegistry(input: z.output<typeof registrySchema>, actor: Actor) {
    // People copy Docker Hub's names in all kinds of spellings.
    const host = ["index.docker.io", "registry-1.docker.io", "hub.docker.com", "registry.hub.docker.com"].includes(input.host) ? "docker.io" : input.host;
    const id = crypto.randomUUID();
    const token = await this.box.seal(input.token, `registry:${host}`);
    await this.db.insert(registries).values({ id, host, username: input.username, token, createdAt: Date.now() }).onConflictDoUpdate({ target: registries.host, set: { username: input.username, token } });
    await this.activity.audit(actor, "registry.save", host, { username: input.username });
  }

  async removeRegistry(id: string, actor: Actor) {
    const [row] = await this.db.delete(registries).where(eq(registries.id, id)).returning();
    if (row) await this.activity.audit(actor, "registry.delete", row.host);
  }

  /** The stored sign-in for the registry of an image. */
  async auth(image: string): Promise<RegistryAuth | null> {
    const { registry } = parseImage(image);
    const [row] = await this.db.select().from(registries).where(eq(registries.host, registry));
    const password = row ? await this.box.open(row.token, `registry:${registry}`) : null;
    return row && password !== null ? { host: registry, username: row.username, password } : null;
  }

  // ---- images ----------------------------------------------------------------------------------------------

  /** Downloads an image and reads what it says about itself, to fill in the form. */
  async inspectImage(image: string): Promise<ImageInfo> {
    this.requireEngine();
    try {
      const { digest } = await this.engine.resolve(image, await this.auth(image));
      return { ...(await this.engine.pull(pinnedImage(image, digest), await this.auth(image), () => undefined)), image };
    } catch (err) { throw asAppError(err); }
  }

  /** The pinned image per name: from `keep` if it is there, else what the tag means now. */
  private async pin(d: ApplicationDefinition, keep: Record<string, string>, job: JobHandle, wanted: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const image of new Set(d.services.map((s) => s.image))) {
      const auth = await this.auth(image);
      job.progress(`Looking up ${image}`);
      out[image] = keep[image] ?? pinnedImage(image, (await this.engine.resolve(image, auth)).digest);
      await this.want(out[image], wanted);
      await this.engine.pull(out[image], auth, (_stage, percent) => job.progress(`Downloading ${image}`, percent));
    }
    return out;
  }

  async checkUpdates(only?: string) {
    if (!this.connected) return;
    for (const row of await this.rows()) {
      if ((only && row.id !== only) || !row.revisionId) continue;
      const images = JSON.parse((await this.revision(row.revisionId))?.images ?? "{}") as Record<string, string>;
      const updates: Record<string, string> = {};
      let failure: Error | null = null;
      for (const [image, pinned] of Object.entries(images)) {
        if (parseImage(image).digest) continue;
        try {
          const { digest } = await this.engine.resolve(image, await this.auth(image));
          if (!pinned.endsWith(digest)) updates[image] = digest;
        } catch (err) { failure = err as Error; }
      }
      if (failure) { if (only) throw asAppError(failure); continue; }
      await this.save(row.id, { updates: JSON.stringify(updates), updatesCheckedAt: Date.now() });
      if (Object.keys(updates).length && row.updates === "{}") await this.activity.event(null, "application.update_available", `An update is available for ${row.name}`, { applicationId: row.id });
      await this.publish(row.id);
    }
  }

  // ---- changes ------------------------------------------------------------------------------------------------

  /** One change per application at a time. */
  exclusive<T>(id: string, status: ApplicationStatus, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw conflict("Something else is happening to this application right now", "Wait until it is finished.");
    this.busy.set(id, status);
    return this.queues.run(id, async () => {
      await this.publish(id).catch(() => undefined);
      try { return await fn(); }
      catch (err) { throw asAppError(err); }
      finally {
        this.busy.delete(id);
        await this.refresh().catch(() => undefined);
        await this.publish(id).catch(() => undefined);
        const [row] = await this.db.select().from(applications).where(eq(applications.id, id));
        if (row) for (const hook of this.hooks.changed) await hook(row).catch(() => undefined);
      }
    });
  }

  private checkFolders(d: ApplicationDefinition) {
    const allowed = this.requireEngine().hostFolders;
    for (const s of d.services) for (const f of s.hostFolders) if (!isAllowedFolder(f.source, allowed))
      throw badRequest(`The folder ${f.source} is not allowed for applications`, "The administrator of this computer allows folders in /etc/craftpanel/containers.env (CRAFTPANEL_CONTAINERS_HOST_FOLDERS). Or use a volume.");
  }

  /** Saves a new application and starts it in the background. */
  async create(input: ApplicationCreateInput, actor: Actor): Promise<ApplicationDetail> {
    this.requireEngine();
    if (input.blueprint && !BLUEPRINTS.some((b) => b.id === input.blueprint)) throw badRequest("This template doesn't exist");
    if (await this.nameTaken(input.name)) throw conflict(`There is already an application called "${input.name}"`);
    this.requireSecrets(input.definition, input.secrets);
    this.checkFolders(input.definition);
    await this.ports.check(publishedPorts(input.definition));
    const id = crypto.randomBytes(6).toString("hex");
    const now = Date.now();
    await this.db.insert(applications).values({ id, name: input.name, description: input.description, source: input.source, blueprint: input.blueprint, definition: JSON.stringify(input.definition), autoStart: input.autoStart, desiredRunning: true, createdAt: now, updatedAt: now });
    await this.setSecrets(id, Object.fromEntries(Object.entries(input.secrets).filter(([n]) => secretsOf(input.definition).includes(n))));
    await this.activity.event(null, "application.created", `Application "${input.name}" created`, { actor, applicationId: id });
    await this.activity.audit(actor, "application.create", id, { name: input.name, images: input.definition.services.map((s) => s.image) });
    void this.deploy(id, "create", actor).catch(() => undefined);
    return this.detail(id);
  }

  async update(id: string, input: ApplicationUpdateInput, actor: Actor): Promise<ApplicationDetail> {
    const row = await this.row(id);
    if (this.busy.has(id)) throw conflict("Something else is happening to this application right now", "Wait until it is finished.");
    if (input.name && (await this.nameTaken(input.name, id))) throw conflict(`There is already an application called "${input.name}"`);
    const definition = input.definition ?? parseDefinition(row);
    const changed = (input.definition && JSON.stringify(input.definition) !== row.definition) || (input.autoStart !== undefined && input.autoStart !== row.autoStart) || Object.keys(input.secrets ?? {}).length > 0;
    if (changed) {
      this.requireEngine();
      this.requireSecrets(definition, { ...(await this.secretValues(id)), ...input.secrets });
      this.checkFolders(definition);
      await this.ports.check(publishedPorts(definition), { application: id, mine: this.running(id) ? publishedPorts(parseDefinition(row)) : [] });
    }
    await this.save(id, { ...(input.name ? { name: input.name } : {}), ...(input.description === undefined ? {} : { description: input.description }) });
    await this.activity.audit(actor, "application.update", id, { fields: Object.keys(input), ...(input.secrets ? { secrets: Object.keys(input.secrets) } : {}) });
    if (changed) {
      if (row.desiredRunning) void this.deploy(id, "configure", actor, input).catch(() => undefined);
      else {
        // The next start deploys it.
        await this.save(id, { definition: JSON.stringify(definition), autoStart: input.autoStart ?? row.autoStart, lastError: null });
        if (input.secrets) await this.setSecrets(id, input.secrets);
        for (const hook of this.hooks.changed) await hook(await this.row(id)).catch(() => undefined);
      }
    }
    await this.publish(id);
    return this.detail(id);
  }

  private title(reason: Reason, name: string) { return { create: `Set up ${name}`, configure: `Apply changes to ${name}`, update: `Update ${name}`, restore: `Restore ${name}`, rollback: `Go back to the previous version of ${name}` }[reason]; }

  /** Deploys a change as a job. */
  deploy(id: string, reason: "create" | "configure" | "update", actor: Actor, change: Pick<ApplicationUpdateInput, "definition" | "secrets" | "autoStart"> = {}): Promise<void> {
    return this.exclusive(id, "deploying", async () => {
      const row = await this.row(id);
      await this.jobs.run({ kind: reason === "update" ? "application.update" : "application.deploy", serverId: null, applicationId: id, title: this.title(reason, row.name), actor }, async (job) => {
        const active = row.revisionId ? await this.revision(row.revisionId) : null;
        const definition = change.definition ?? parseDefinition(row);
        const before = await this.secretValues(id);
        const secrets = { ...before, ...change.secrets };
        const images = reason === "update" ? {} : (JSON.parse(active?.images ?? "{}") as Record<string, string>);
        const next: Plan = { definition, images, volumes: this.generations(row, definition), secrets, autoStart: change.autoStart ?? row.autoStart, recreate: Object.keys(change.secrets ?? {}).length > 0 };
        await this.replace(row, reason, next, before, job, actor, async (plan) => {
          // An update may convert the data. It works on a copy, so going back finds the old data untouched.
          if (reason === "update" && this.hooks.copyData && volumesOf(definition).length) plan.volumes = { ...plan.volumes, ...(await this.hooks.copyData(row, job, actor)) };
        });
        if (reason === "update") await this.activity.event(null, "application.updated", `${row.name} updated`, { actor, applicationId: id });
      });
    });
  }

  private generations(row: ApplicationRow, d: ApplicationDefinition): Record<string, number> {
    return { ...Object.fromEntries(volumesOf(d).map((v) => [v, 1])), ...volumesInUse(row) };
  }

  /**
   * Puts `next` in place of what runs. Only when its services work does it become the active revision; if they don't,
   * the previous one is started again and the error tells so. Call inside `exclusive`.
   */
  async replace(row: ApplicationRow, reason: Reason, next: Plan, previousSecrets: Record<string, string>, job: JobHandle, actor: Actor, prepare?: (plan: Plan) => Promise<void>): Promise<void> {
    const id = row.id;
    const active = row.revisionId ? await this.revision(row.revisionId) : null;
    this.requireSecrets(next.definition, next.secrets);
    const [last] = await this.db.select({ number: applicationRevisions.number }).from(applicationRevisions).where(eq(applicationRevisions.applicationId, id)).orderBy(desc(applicationRevisions.number)).limit(1);
    const revision = { id: crypto.randomUUID(), applicationId: id, number: (last?.number ?? 0) + 1, definition: JSON.stringify(next.definition), images: "{}", reason, state: "deploying" as const, actor: actor.username, createdAt: Date.now() };
    await this.db.insert(applicationRevisions).values(revision);
    let touched = false;
    const wanted: string[] = [];
    try {
      // Everything that can fail without interrupting the application comes first.
      const images = await this.pin(next.definition, next.images, job, wanted);
      next.images = images;
      await this.db.update(applicationRevisions).set({ images: JSON.stringify(images) }).where(eq(applicationRevisions.id, revision.id));
      touched = true;
      await prepare?.(next);
      job.progress("Starting");
      await this.engine.deploy(id, this.request(next), (stage) => job.progress(stage));
      await this.settle(id, next.definition, job);
    } catch (raw) {
      const err = asAppError(raw) as Error & { hint?: string };
      let outcome = "";
      if (touched && active) {
        job.progress("Going back to the previous version");
        const old: Plan = { definition: JSON.parse(active.definition), images: JSON.parse(active.images), volumes: volumesInUse(row), secrets: previousSecrets, autoStart: row.autoStart, recreate: next.recreate };
        outcome = await this.engine.deploy(id, this.request(old), () => undefined).then(() => this.settle(id, old.definition, job)).then(() => " The previous version runs again.", (e: Error) => ` The previous version didn't start either: ${e.message}`);
      } else if (touched) await this.engine.remove(id).catch(() => undefined);
      if (touched && (reason === "update" || reason === "restore")) await this.dropVolumes(id, volumesInUse(row));
      const message = `${err.message}.${outcome}`.replace(/([.!?])\.(?= |$)/, "$1");
      await this.db.update(applicationRevisions).set({ state: "failed", error: err.message }).where(eq(applicationRevisions.id, revision.id));
      await this.save(id, { lastError: message });
      await this.activity.event(null, "application.deploy_failed", `${this.title(reason, row.name)} failed: ${message}`, { level: "error", actor, applicationId: id });
      throw new AppError(409, "deploy_failed", message, err.hint);
    } finally {
      // From here on the revision in the database keeps them.
      this.release(wanted);
    }
    // One transaction, so a crash leaves either version whole: definition, volumes and values belong together.
    const values = await Promise.all(Object.entries(next.secrets).map(async ([name, value]) => ({ applicationId: id, name, value: await this.box.seal(value, secretContext(id, name)), updatedAt: revision.createdAt })));
    await this.db.batch([
      this.db.update(applicationRevisions).set({ state: "replaced" }).where(and(eq(applicationRevisions.applicationId, id), eq(applicationRevisions.state, "active"))),
      this.db.update(applicationRevisions).set({ state: "active" }).where(eq(applicationRevisions.id, revision.id)),
      this.db.update(applications).set({ definition: revision.definition, revisionId: revision.id, volumes: JSON.stringify(next.volumes), autoStart: next.autoStart, desiredRunning: true, lastError: null, updatedAt: Date.now(), ...(reason === "update" ? { updates: "{}", updatesCheckedAt: Date.now() } : {}) }).where(eq(applications.id, id)),
      this.db.delete(applicationSecrets).where(eq(applicationSecrets.applicationId, id)),
      ...(values.length ? [this.db.insert(applicationSecrets).values(values)] : []),
    ]);
    if (reason === "update" || reason === "restore") await this.dropVolumes(id, next.volumes);
    await this.dropImages(id).catch(() => undefined);
    if (reason === "configure") await this.activity.event(null, "application.configured", `Changes to ${row.name} applied`, { actor, applicationId: id });
  }

  private request(p: Plan): DeployRequest { return { definition: p.definition, images: p.images, volumes: p.volumes, secrets: p.secrets, autoStart: p.autoStart, recreate: p.recreate }; }

  /** Deletes the application's volumes except these. */
  dropVolumes(id: string, keep: Record<string, number>) {
    return this.engine.removeVolumes(id, Object.entries(keep).map(([v, g]) => volumeName(id, v, g))).catch(() => undefined);
  }

  /** Images nobody needs any more; the previous version's stay for going back. */
  private async dropImages(id: string) {
    const all = await this.db.select().from(applicationRevisions).orderBy(desc(applicationRevisions.number));
    const keep = new Set<string>();
    const seen = new Map<string, number>();
    for (const r of all) {
      if (r.state !== "active" && r.state !== "replaced" && r.state !== "deploying") continue;
      const n = (seen.get(r.applicationId) ?? 0) + 1;
      seen.set(r.applicationId, n);
      if (n <= 2 || r.state !== "replaced") for (const i of Object.values(JSON.parse(r.images) as Record<string, string>)) keep.add(i);
    }
    const old = new Set(all.filter((r) => r.applicationId === id).flatMap((r) => Object.values(JSON.parse(r.images) as Record<string, string>)));
    for (const image of old) if (!keep.has(image)) await this.dropImage(image);
  }

  /**
   * Images a running deployment needs are not removed on behalf of another application. Marking waits for a removal
   * that is under way, so that the download after it notices the image is gone.
   */
  private want(image: string, wanted: string[]) {
    return this.queues.run("images", async () => { wanted.push(image); this.wanted.set(image, (this.wanted.get(image) ?? 0) + 1); });
  }
  private release(wanted: string[]) {
    for (const image of wanted) { const n = (this.wanted.get(image) ?? 1) - 1; if (n) this.wanted.set(image, n); else this.wanted.delete(image); }
  }
  private dropImage(image: string): Promise<void> {
    return this.queues.run("images", async () => { if (!this.wanted.has(image)) await this.engine.removeImage(image).catch(() => undefined); });
  }

  /** Waits until the services run and their health checks pass; throws when one fails or takes too long. */
  private async settle(id: string, d: ApplicationDefinition, job: JobHandle) {
    const settle = this.o.settleMs ?? SETTLE_MS;
    const longest = Math.max(60, ...d.services.map((s) => (s.healthcheck && s.healthcheck !== "none" ? s.healthcheck.startPeriod + s.healthcheck.retries * (s.healthcheck.interval + s.healthcheck.timeout) : 60)));
    const deadline = Date.now() + Math.min(longest + 30, 900) * 1000;
    let steady = 0;
    for (;;) {
      const services = (await this.engine.list()).find((a) => a.id === id)?.services ?? [];
      const s = applicationStatus(services, true);
      const fail = (why: string) => new AppError(409, "not_running", `${d.services.length > 1 && s.service ? `The service ${s.service}` : "The application"} ${why}`, "Its logs usually tell the reason.");
      if (s.status === "failed") throw fail(`didn't start: ${s.detail}`);
      if (s.status === "unhealthy") throw fail("started, but its health check fails");
      if (s.status === "running" && !services.some((x) => x.restarts > 0 && Date.now() - (x.startedAt ?? 0) < settle)) {
        steady ||= Date.now();
        if (Date.now() - steady >= settle) return;
      } else steady = 0;
      if (Date.now() > deadline) throw fail("didn't become ready in time");
      job.progress(s.status === "running" ? "Checking that it keeps running" : `Waiting for ${s.service ?? "the application"} to become ready`);
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 1000));
    }
  }

  async startApplication(id: string, actor: Actor) {
    const row = await this.row(id);
    this.requireEngine();
    const definition = parseDefinition(row);
    if (!this.running(id)) await this.ports.check(publishedPorts(definition), { application: id });
    if (await this.hooks.restoreImported?.(row, actor)) return;
    const active = row.revisionId ? await this.revision(row.revisionId) : null;
    if (!active || active.definition !== row.definition) {
      // May download; the job shows how far it is.
      void this.deploy(id, active ? "configure" : "create", actor).catch(() => undefined);
      return;
    }
    await this.exclusive(id, "starting", async () => {
      const images = JSON.parse(active.images) as Record<string, string>;
      for (const [image, pinned] of Object.entries(images)) await this.engine.pull(pinned, await this.auth(image), () => undefined);
      const secrets = await this.secretValues(id);
      this.requireSecrets(definition, secrets);
      const [newer] = await this.db.select().from(applicationSecrets).where(eq(applicationSecrets.applicationId, id)).orderBy(desc(applicationSecrets.updatedAt)).limit(1);
      // Compose leaves containers alone that still match, and makes missing ones.
      await this.engine.deploy(id, this.request({ definition, images, volumes: this.generations(row, definition), secrets, autoStart: row.autoStart, recreate: !this.running(id) && (newer?.updatedAt ?? 0) > active.createdAt }), () => undefined);
      await this.save(id, { desiredRunning: true, lastError: null });
    });
    await this.activity.event(null, "application.started", `${row.name} started`, { actor, applicationId: id });
  }

  async stopApplication(id: string, actor: Actor) {
    const row = await this.row(id);
    this.requireEngine();
    await this.exclusive(id, "stopping", async () => {
      await this.save(id, { desiredRunning: false });
      await this.engine.stop(id);
    });
    await this.activity.event(null, "application.stopped", `${row.name} stopped`, { actor, applicationId: id });
  }

  async restartApplication(id: string, actor: Actor) {
    const row = await this.row(id);
    this.requireEngine();
    if (!row.desiredRunning || !this.live.get(id)?.length) return this.startApplication(id, actor);
    await this.exclusive(id, "starting", () => this.engine.restart(id));
    await this.activity.event(null, "application.restarted", `${row.name} restarted`, { actor, applicationId: id });
  }

  /** Everything the database has about an application. */
  async erase(id: string) {
    const mine = (await this.db.select({ id: schedules.id }).from(schedules).where(eq(schedules.applicationId, id))).map((s) => s.id);
    if (mine.length) await this.db.delete(scheduleRuns).where(inArray(scheduleRuns.scheduleId, mine));
    await this.db.delete(schedules).where(eq(schedules.applicationId, id));
    await this.db.delete(applicationMetricBuckets).where(eq(applicationMetricBuckets.applicationId, id));
    await this.db.delete(applications).where(eq(applications.id, id));
  }

  /** Tells dashboards after `erase`. */
  async gone(id: string) {
    await this.jobs.forgetApplication(id);
    this.hub.broadcast({ type: "application-removed", applicationId: id });
  }

  /** Removes the application with its data. A last backup is the caller's business. */
  async remove(id: string, actor: Actor) {
    const row = await this.row(id);
    this.requireEngine();
    await this.exclusive(id, "stopping", async () => {
      await this.engine.remove(id);
      await this.engine.removeVolumes(id, []);
      for (const hook of this.hooks.deleted) await hook(id).catch(() => undefined);
      const images = (await this.db.select().from(applicationRevisions).where(eq(applicationRevisions.applicationId, id))).flatMap((r) => Object.values(JSON.parse(r.images) as Record<string, string>));
      await this.erase(id);
      const others = new Set((await this.db.select().from(applicationRevisions)).flatMap((r) => Object.values(JSON.parse(r.images) as Record<string, string>)));
      for (const image of new Set(images)) if (!others.has(image)) await this.dropImage(image);
      this.live.delete(id);
      this.lastSent.delete(id);
    });
    await this.gone(id);
    await this.activity.event(null, "application.deleted", `Application "${row.name}" deleted`, { actor, level: "warn" });
    await this.activity.audit(actor, "application.delete", id, { name: row.name });
  }
}
