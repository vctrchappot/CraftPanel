import { applications, eq, type Database } from "@craftpanel/database";
import { badRequest, conflict, LOCAL_HOST, notFound, type ApplicationBackupInfo, type ApplicationCreateInput, type ApplicationDetail, type ApplicationLogLine, type ApplicationMetricHistory, type ApplicationMetrics, type ApplicationRevisionInfo, type ApplicationsState, type ApplicationSummary, type ApplicationUpdateInput, type HostVersionInfo, type ImageInfo, type MetricRange } from "@craftpanel/shared";
import type { Actor } from "../activity";
import type { ApplicationBackups } from "./backups";
import type { HostService } from "./hosts";
import type { ApplicationMonitor } from "./monitor";
import type { RemoteApplications } from "./remote";
import type { ApplicationService } from "./service";

export type LogLine = Omit<ApplicationLogLine, "seq">;

/**
 * What the dashboard can do with an application, wherever it runs. The Docker of this computer and connected platforms
 * are equal implementations; routes, schedules and the live channel know only this. What one of them can't do shows in
 * `capabilities` of the application.
 */
export interface ApplicationBackend {
  list(): Promise<ApplicationSummary[]>;
  summary(id: string): Promise<ApplicationSummary>;
  detail(id: string): Promise<ApplicationDetail>;
  running(id: string): Promise<boolean>;
  isBusy(id: string): boolean;

  inspectImage(image: string): Promise<ImageInfo>;
  create(input: ApplicationCreateInput, actor: Actor): Promise<ApplicationDetail>;
  update(id: string, input: ApplicationUpdateInput, actor: Actor): Promise<ApplicationDetail>;
  control(id: string, action: "start" | "stop" | "restart", actor: Actor): Promise<void>;
  /** `backup`: keep a last copy of the data here. `forget`: only CraftPanel lets go of it. */
  remove(id: string, o: { backup: boolean; forget: boolean }, actor: Actor): Promise<void>;
  /** Takes back a change that waits for approval. */
  cancel(id: string, actor: Actor): Promise<void>;

  checkUpdates(id: string): Promise<void>;
  /** Resolves once it is under way. */
  startUpdate(id: string, actor: Actor): Promise<void>;
  revisions(id: string): Promise<ApplicationRevisionInfo[]>;
  /** Versions that can be brought back on request. */
  versions(id: string): Promise<HostVersionInfo[]>;
  rollback(id: string, versionId: string, actor: Actor): Promise<void>;

  followLogs(id: string, tail: number, on: (line: LogLine) => void, signal: AbortSignal): Promise<void>;
  latest(id: string): Promise<ApplicationMetrics | null>;
  history(id: string, range: MetricRange): Promise<ApplicationMetricHistory>;

  backups(id: string): Promise<ApplicationBackupInfo[]>;
  createBackup(id: string, kind: "manual" | "scheduled", actor: Actor): Promise<void>;
  restoreBackup(id: string, backupId: string, actor: Actor): Promise<void>;
  deleteBackup(id: string, backupId: string, actor: Actor): Promise<void>;
}

/** Docker on this computer: CraftPanel itself deploys, updates, backs up and measures. */
export class LocalApplications implements ApplicationBackend {
  constructor(private apps: ApplicationService, private archive: ApplicationBackups, private monitor: ApplicationMonitor) {}

  list() { return this.apps.list(); }
  async summary(id: string) { return this.apps.summary(await this.apps.row(id)); }
  detail(id: string) { return this.apps.detail(id); }
  async running(id: string) { return this.apps.running(id); }
  isBusy(id: string) { return this.apps.isBusy(id); }
  inspectImage(image: string) { return this.apps.inspectImage(image); }
  create(input: ApplicationCreateInput, actor: Actor) { return this.apps.create(input, actor); }
  update(id: string, input: ApplicationUpdateInput, actor: Actor) { return this.apps.update(id, input, actor); }
  async control(id: string, action: "start" | "stop" | "restart", actor: Actor) {
    await (action === "start" ? this.apps.startApplication(id, actor) : action === "stop" ? this.apps.stopApplication(id, actor) : this.apps.restartApplication(id, actor));
  }
  async remove(id: string, o: { backup: boolean }, actor: Actor) {
    const row = await this.apps.row(id);
    // Only a backup that worked allows the data to go.
    if (o.backup && row.revisionId) await this.archive.create(id, "pre-delete", actor);
    await this.apps.remove(id, actor);
  }
  async cancel() { throw conflict("There is nothing to take back"); }
  async checkUpdates(id: string) { await this.apps.row(id); await this.apps.checkUpdates(id); }
  async startUpdate(id: string, actor: Actor) {
    const row = await this.apps.row(id);
    if (!row.revisionId || !this.apps.running(id)) throw badRequest("Start the application before you update it", "Then CraftPanel can tell whether the new version works.");
    void this.apps.deploy(id, "update", actor).catch(() => undefined);
  }
  revisions(id: string) { return this.apps.revisions(id); }
  async versions() { return []; }
  async rollback() { throw conflict("Earlier versions come back through a backup here", "Restore the backup from before the update."); }
  followLogs(id: string, tail: number, on: (line: LogLine) => void, signal: AbortSignal) { return this.apps.engine.followLogs(id, tail, on, signal); }
  async latest(id: string) { return this.monitor.latest(id); }
  async history(id: string, range: MetricRange) { return this.monitor.history((await this.apps.row(id)).id, range); }
  async backups(id: string) { return this.archive.list((await this.apps.row(id)).id); }
  async createBackup(id: string, kind: "manual" | "scheduled", actor: Actor) { await this.archive.create(id, kind, actor); }
  private async mine(id: string, backupId: string) { if ((await this.archive.get(backupId)).applicationId !== id) throw notFound("Backup"); }
  async restoreBackup(id: string, backupId: string, actor: Actor) { await this.mine(id, backupId); await this.archive.restore(backupId, actor); }
  async deleteBackup(id: string, backupId: string, actor: Actor) { await this.mine(id, backupId); await this.archive.remove(backupId, actor); }
}

/** All applications, each with the backend it runs on. */
export class ApplicationDirectory {
  constructor(private db: Database, readonly docker: ApplicationService, readonly local: ApplicationBackend, readonly remote: RemoteApplications, readonly hosts: HostService) {}

  enabled() { return this.docker.enabled(); }
  requireEnabled() { return this.docker.requireEnabled(); }

  /** The backend for new applications on `host`. */
  on(host: string): ApplicationBackend { return host === LOCAL_HOST ? this.local : this.remote; }

  /** The backend of an application that exists. */
  async of(id: string): Promise<ApplicationBackend> {
    const [row] = await this.db.select({ hostId: applications.hostId }).from(applications).where(eq(applications.id, id));
    if (!row) throw notFound("Application");
    return this.on(row.hostId);
  }

  async list(): Promise<ApplicationSummary[]> { return [...(await this.local.list()), ...(await this.remote.list())].sort((a, b) => a.createdAt - b.createdAt); }

  async state(): Promise<ApplicationsState> { return { ...(await this.docker.state()), hosts: await this.hosts.refs() }; }

  /** Docker first and platforms beside it: neither waits for the other. */
  async start() {
    if (!(await this.enabled())) return;
    await Promise.all([this.docker.start(), this.remote.start()]);
  }
  stop() { this.docker.stop(); this.remote.stop(); }

  async setEnabled(enabled: boolean, actor: Actor): Promise<ApplicationsState> {
    await this.docker.setEnabled(enabled, actor);
    if (enabled) await this.remote.start();
    else this.remote.stop();
    return this.state();
  }

  /** Forgets a platform, and with `forget` its applications here. */
  async removeHost(id: string, forget: boolean, actor: Actor) { await this.remote.forget(await this.hosts.remove(id, forget, actor)); }
}
