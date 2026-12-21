import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { backups, desc, eq, servers, type Database } from "@craftpanel/database";
import { APP_LOCALE, conflict, notFound, SOFTWARE_INFO, type BackupInfo } from "@craftpanel/shared";
import { createZip, extractZip, LocalBackupStorage, verifyZip } from "@craftpanel/backup";
import { freeDiskSpace } from "@craftpanel/server-runtime";
import type { Hub } from "../hub";
import type { AppConfig } from "../config";
import type { ActivityService, Actor } from "./activity";
import type { ServerRow, ServerService } from "./servers";
import type { SettingsService } from "./settings";
import type { JobService } from "./jobs";
import type { HostRegistry } from "./hosts";
import type { RemoteHostClient } from "./host-hub";
import type { AgentTransferService } from "./agent-transfers";
import { isBackupExcluded } from "./backup-rules";
import { remoteUnsupported } from "./file-store";

/** How a backup that wasn't asked for directly is named in its job's title. */
const KIND_LABEL: Partial<Record<BackupInfo["kind"], string>> = {
  scheduled: "scheduled",
  "pre-restore": "safety copy before a restore",
  "pre-update": "before an update",
  "pre-migration": "before a migration",
  "pre-delete": "before deletion",
  application: "for an application backup",
};

type BackupRow = typeof backups.$inferSelect;

const isExcluded = isBackupExcluded;
/** A backup kept on the host that runs the server: `remote:<hostId>:<serverId>/<filename>`. */
const REMOTE_KEY = /^remote:([^:]+):([A-Za-z0-9_-]+)\/([^/]+)$/;

export class BackupService {
  private running = new Set<string>();

  constructor(
    private db: Database,
    private servers: ServerService,
    private hub: Hub,
    private activity: ActivityService,
    private settings: SettingsService,
    private config: AppConfig,
    private jobs: JobService,
    private hosts?: HostRegistry,
    private transfers?: AgentTransferService,
  ) {
    jobs.onInterrupted("server.backup", { hint: "The unfinished archive was removed. Start the backup again." });
    jobs.onInterrupted("server.restore", {
      hint: "The restore stopped partway, so the server's files may be incomplete. Restore the same backup again, or the safety copy taken just before it (\"pre-restore\" in Backups), before starting the server.",
    });
  }

  private async storage() {
    const s = await this.settings.get();
    return new LocalBackupStorage(s.backupDirectory || this.config.layout.backups);
  }

  toInfo(r: BackupRow, serverName?: string): BackupInfo {
    return {
      id: r.id,
      serverId: r.serverId,
      serverName,
      filename: r.filename,
      size: r.size,
      sha256: r.sha256,
      kind: r.kind as BackupInfo["kind"],
      status: r.status,
      error: r.error,
      note: r.note,
      createdAt: r.createdAt,
      completedAt: r.completedAt,
    };
  }

  async list(serverId?: string): Promise<BackupInfo[]> {
    const q = this.db.select({ b: backups, name: servers.name }).from(backups).leftJoin(servers, eq(backups.serverId, servers.id));
    const rows = await (serverId ? q.where(eq(backups.serverId, serverId)) : q).orderBy(desc(backups.createdAt));
    return rows.map((r) => this.toInfo(r.b, r.name ?? undefined));
  }

  async get(id: string): Promise<BackupRow> {
    const [row] = await this.db.select().from(backups).where(eq(backups.id, id));
    if (!row) throw notFound("Backup");
    return row;
  }

  /** Where a backup's file lives when it is not on the dashboard's disk: its host, server and file name. */
  remoteLocation(row: Pick<BackupRow, "storageKey">): { hostId: string; serverId: string; filename: string } | null {
    const m = REMOTE_KEY.exec(row.storageKey);
    return m ? { hostId: m[1], serverId: m[2], filename: m[3] } : null;
  }

  private remoteClient(hostId: string): RemoteHostClient {
    if (!this.hosts) throw remoteUnsupported("Backups on a remote host");
    return this.hosts.require(hostId) as RemoteHostClient;
  }

  /** The backup's archive as a file on the dashboard's disk. */
  async filePath(row: BackupRow): Promise<string> {
    if (this.remoteLocation(row)) throw remoteUnsupported("This action on a backup kept on a remote host");
    return (await this.storage()).localPath(row.storageKey);
  }

  /**
   * The archive as a local file for streaming to a browser. A backup kept on a remote host is
   * first pulled over a signed transfer into a staging file, which `cleanup` removes again.
   */
  async openForDownload(row: BackupRow): Promise<{ file: string; cleanup: () => Promise<void> }> {
    const loc = this.remoteLocation(row);
    if (!loc) return { file: await this.filePath(row), cleanup: async () => undefined };
    if (!this.transfers) throw remoteUnsupported("Downloading a backup from a remote host");
    const host = this.remoteClient(loc.hostId);
    await fsp.mkdir(this.config.layout.tmp, { recursive: true });
    const staging = path.join(this.config.layout.tmp, `backup-dl-${crypto.randomUUID()}.zip`);
    const ticket = this.transfers.create({ hostId: host.id, direction: "upload", filePath: staging, maxBytes: Math.max(row.size ?? 0, 1) + 1024 * 1024, expectedSha256: row.sha256 });
    try {
      await host.backups(loc.serverId).pushToPanel({ filename: loc.filename, urlPath: ticket.urlPath, token: ticket.token });
    } catch (err) {
      await fsp.rm(staging, { force: true }).catch(() => undefined);
      throw err;
    }
    return { file: staging, cleanup: () => fsp.rm(staging, { force: true }) };
  }

  /** Deletes a backup's archive wherever it is kept. */
  private async removeFile(row: BackupRow) {
    const loc = this.remoteLocation(row);
    if (loc) {
      await this.remoteClient(loc.hostId).backups(loc.serverId).delete(loc.filename).catch((err) => {
        // A file that is already gone is what we wanted.
        if ((err as { status?: number }).status !== 404 && !/ENOENT/.test((err as Error).message)) throw err;
      });
      return;
    }
    await (await this.storage()).remove(row.storageKey);
  }

  /**
   * Create a backup. While the server runs, autosave is paused and a full
   * flush is forced so region files are consistent while being copied.
   */
  async create(serverId: string, kind: BackupInfo["kind"], actor: Actor, note?: string): Promise<BackupInfo> {
    const server = await this.servers.row(serverId);
    // Refuse an unknown runtime before allocating a running backup record or touching files.
    const remote = this.servers.remoteOrNull(server);
    this.servers.requireHost(server);
    // On a remote host the agent pauses autosave and flushes worlds itself, next to the files.
    const live = !remote && !SOFTWARE_INFO[server.software].proxy && this.servers.agent.isRunning(serverId) && this.servers.agent.status(serverId) === "running";
    if (this.running.has(serverId)) throw conflict("A backup of this server is already running");
    const id = crypto.randomUUID();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const filename = `${server.name.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 32)}-${stamp}-${kind}.zip`;
    const storageKey = remote ? `remote:${server.hostId}:${serverId}/${filename}` : `${serverId}/${filename}`;
    const now = Date.now();
    await this.db.insert(backups).values({ id, serverId, filename, storageKey, kind, status: "running", note: note ?? null, createdAt: now });
    this.running.add(serverId);
    const title = kind === "manual" ? `Back up ${server.name}` : `Back up ${server.name} (${KIND_LABEL[kind] ?? kind})`;
    return this.jobs.run({ kind: "server.backup", serverId, title, actor }, async (job) => {
      const emit = (status: string, percent?: number | null, message?: string) => {
        this.hub.broadcast({ type: "backup", serverId, backupId: id, status, percent, message });
        if (status === "running" && message) job.progress(message, percent ?? null);
      };
      emit("running", 0, "Preparing backup");

      // A proxy has no world to flush.
      try {
        let result: { size: number; sha256: string };
        if (remote) {
          emit("running", null, "Backing up on the remote host");
          result = await remote.backups(serverId).create({ filename, jobId: job.id, title, actor: actor.username });
        } else {
        const storage = await this.storage();
        const dest = storage.stagingPath(storageKey);
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        const disk = await freeDiskSpace(path.dirname(dest));
        if (disk && disk.free < 512 * 1024 ** 2) throw new Error("Less than 512 MB free at the backup destination");

        if (live) {
          emit("running", 0, "Flushing world data to disk");
          await this.servers.agent.query(serverId, "save-off", /Automatic saving is now disabled|Saving is already turned off/i, { timeoutMs: 10000 });
          const saved = await this.servers.agent.query(serverId, "save-all flush", /^Saved the (game|world)/i, { timeoutMs: 120000, swallow: /^Saving the game|^Saving\.\.\.|^ThreadedAnvilChunkStorage/i });
          if (!saved) throw new Error("The server did not confirm the world save in time");
        }
        // Saving is off now, so nothing writes new private files while the archive runs.
        await this.servers.shareFiles(server);
        result = await createZip({
          sourceDir: server.directory,
          destination: dest,
          exclude: (rel) => isExcluded(rel),
          onProgress: (p) => emit("running", p.totalBytes ? Math.round((p.bytesProcessed / p.totalBytes) * 100) : null, p.currentFile ? `Archiving ${p.currentFile}` : "Archiving"),
        });
        if (!this.servers.agent.connected) throw new Error("Runtime connection lost during backup; world consistency cannot be confirmed");
        await storage.commit(storageKey);
        }
        await this.db.update(backups).set({ status: "completed", size: result.size, sha256: result.sha256, completedAt: Date.now() }).where(eq(backups.id, id));
        emit("completed", 100, "Backup complete");
        await this.activity.event(serverId, "backup.completed", `Backup created (${(result.size / 1024 / 1024).toFixed(1)} MB, ${kind})`, { actor });
      } catch (err) {
        const message = (err as Error).message;
        await this.db.update(backups).set({ status: "failed", error: message, completedAt: Date.now() }).where(eq(backups.id, id));
        emit("failed", null, message);
        await this.activity.event(serverId, "backup.failed", `Backup failed: ${message}`, { level: "error", actor });
        throw err;
      } finally {
        if (live) {
          try {
            if (this.servers.agent.isRunning(serverId)) await this.servers.agent.send(serverId, "save-on");
          } catch {
            /* stopped meanwhile */
          }
        }
        this.running.delete(serverId);
      }
      if (kind === "scheduled" || kind === "manual") void this.applyRetention(serverId).catch(() => undefined);
      return this.toInfo(await this.get(id));
    });
  }

  async verify(id: string) {
    const row = await this.get(id);
    if (row.status !== "completed") return { ok: false, entries: 0, error: "Backup is not complete" };
    const loc = this.remoteLocation(row);
    if (loc) return this.remoteClient(loc.hostId).backups(loc.serverId).verify(loc.filename, row.sha256);
    return verifyZip(await this.filePath(row), row.sha256);
  }

  /**
   * Restore a backup over a stopped server. A safety backup is taken first,
   * the archive is verified, extracted to a staging directory, and only then
   * swapped in.
   */
  async restore(id: string, actor: Actor): Promise<void> {
    const row = await this.get(id);
    if (row.status !== "completed") throw conflict("Only completed backups can be restored");
    const server = await this.servers.row(row.serverId);
    this.servers.requireHost(server);
    if (this.servers.agent.isRunning(server.id) || this.servers.status(server) === "orphaned") throw conflict("Stop the server before restoring a backup");
    const loc = this.remoteLocation(row);
    if (!!loc !== this.servers.isRemote(server)) throw conflict("This backup was made on a different host than the server runs on now");

    const title = `Restore ${server.name} from the backup of ${new Date(row.createdAt).toLocaleString(APP_LOCALE, { dateStyle: "medium", timeStyle: "short" })}`;
    await this.jobs.run({ kind: "server.restore", serverId: server.id, title, actor }, (job) => this.servers.withLock(server.id, "restore", async () => {
      const emit = (status: string, percent?: number | null, message?: string) => {
        this.hub.broadcast({ type: "backup", serverId: server.id, backupId: id, status, percent, message });
        if (status === "restoring" && message) job.progress(message, percent ?? null);
      };
      emit("restoring", null, "Verifying backup integrity");
      const check = loc ? await this.remoteClient(loc.hostId).backups(loc.serverId).verify(loc.filename, row.sha256) : await verifyZip(await this.filePath(row), row.sha256);
      if (!check.ok) throw conflict(`Backup failed verification: ${check.error}`);

      emit("restoring", null, "Creating safety backup of current state");
      this.running.delete(server.id);
      await this.createUnlocked(server, actor);

      if (loc) {
        emit("restoring", null, "Restoring on the remote host");
        await this.remoteClient(loc.hostId).backups(loc.serverId).restore({ filename: loc.filename, expectedSha256: row.sha256, jobId: job.id, title, actor: actor.username });
        await this.servers.syncManagedProperties(await this.servers.row(server.id));
        emit("restored", 100, "Restore complete");
        await this.activity.event(server.id, "backup.restored", `Restored backup from ${new Date(row.createdAt).toLocaleString(APP_LOCALE, { dateStyle: "medium", timeStyle: "short" })}`, { actor, level: "warn" });
        await this.activity.audit(actor, "backup.restore", id, { serverId: server.id });
        return;
      }
      const file = await this.filePath(row);

      const staging = path.join(path.dirname(server.directory), `.restore-${server.id.slice(0, 8)}-${Date.now()}`);
      try {
        await extractZip({ file, destination: staging, onProgress: (p) => emit("restoring", p.totalBytes ? Math.round((p.bytesProcessed / p.totalBytes) * 100) : null, "Extracting") });
        emit("restoring", null, "Replacing server files");
        for (const name of await fsp.readdir(server.directory)) {
          if (isExcluded(name)) continue;
          await fsp.rm(path.join(server.directory, name), { recursive: true, force: true });
        }
        for (const name of await fsp.readdir(staging)) {
          if (isExcluded(name)) continue;
          await fsp.rename(path.join(staging, name), path.join(server.directory, name));
        }
      } finally {
        await fsp.rm(staging, { recursive: true, force: true });
      }
      // Ports and bind address are owned by CraftPanel; re-apply them.
      await this.servers.syncManagedProperties(await this.servers.row(server.id));
      emit("restored", 100, "Restore complete");
      await this.activity.event(server.id, "backup.restored", `Restored backup from ${new Date(row.createdAt).toLocaleString(APP_LOCALE, { dateStyle: "medium", timeStyle: "short" })}`, { actor, level: "warn" });
      await this.activity.audit(actor, "backup.restore", id, { serverId: server.id });
    }));
  }

  /** Pre-restore backup without re-acquiring the server lock. */
  private async createUnlocked(server: ServerRow, actor: Actor) {
    await this.create(server.id, "pre-restore", actor, "Automatic backup before restore");
  }

  /** Drops a backup that only served as a part of something else (an application backup), without an audit entry. */
  async discard(id: string) {
    const row = await this.get(id);
    await this.removeFile(row);
    await this.db.delete(backups).where(eq(backups.id, id));
  }

  async remove(id: string, actor: Actor) {
    const row = await this.get(id);
    if (row.status === "running") throw conflict("Backup is still running");
    await this.removeFile(row);
    await this.db.delete(backups).where(eq(backups.id, id));
    await this.activity.audit(actor, "backup.delete", id, { serverId: row.serverId });
  }

  /** Keep only the newest N completed backups per server (safety backups are kept 7 days). */
  async applyRetention(serverId: string, keep?: number): Promise<number> {
    const limit = keep ?? (await this.settings.get()).backupRetention;
    const rows = await this.db.select().from(backups).where(eq(backups.serverId, serverId)).orderBy(desc(backups.createdAt));
    const regular = rows.filter((r) => r.status === "completed" && (r.kind === "manual" || r.kind === "scheduled"));
    const safety = rows.filter((r) => r.status === "completed" && r.kind.startsWith("pre-") && Date.now() - r.createdAt > 7 * 86400_000);
    const doomed = [...regular.slice(limit), ...safety];
    const failed = rows.filter((r) => r.status === "failed" && Date.now() - r.createdAt > 86400_000);
    for (const r of [...doomed, ...failed]) {
      await this.removeFile(r).catch(() => undefined);
      await this.db.delete(backups).where(eq(backups.id, r.id));
    }
    return doomed.length;
  }

  /** Mark backups interrupted by an application restart as failed. */
  async recover() {
    const rows = await this.db.select().from(backups).where(eq(backups.status, "running"));
    const storage = await this.storage();
    for (const r of rows) {
      if (!this.remoteLocation(r)) await fsp.rm((await storage.localPath(r.storageKey)) + ".partial", { force: true });
      await this.db.update(backups).set({ status: "failed", error: "Interrupted by an application restart" }).where(eq(backups.id, r.id));
    }
    // A restore cut short leaves its staging folder next to the server's folder.
    for (const server of (await this.servers.rows()).filter((s) => !this.servers.isRemote(s))) {
      const parent = path.dirname(server.directory);
      const prefix = `.restore-${server.id.slice(0, 8)}-`;
      for (const name of await fsp.readdir(parent).catch(() => [] as string[])) {
        if (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))) await fsp.rm(path.join(parent, name), { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}
