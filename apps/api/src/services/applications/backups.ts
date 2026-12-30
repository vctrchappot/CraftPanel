import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { applicationBackups, applicationRevisions, applications, applicationSecrets, desc, eq, type Database } from "@craftpanel/database";
import { createZip, extractZip, LocalBackupStorage, readZipEntry, sha256File } from "@craftpanel/backup";
import { freeDiskSpace } from "@craftpanel/server-runtime";
import { applicationDefinitionSchema, conflict, notFound, volumesOf, type ApplicationBackupInfo } from "@craftpanel/shared";
import type { AppConfig } from "../../config";
import type { Actor } from "../activity";
import type { JobHandle } from "../jobs";
import { publishedPorts } from "../ports";
import type { SettingsService } from "../settings";
import { asAppError, parseDefinition, volumesInUse, type ApplicationRow, type ApplicationService } from "./service";

type BackupRow = typeof applicationBackups.$inferSelect;
type Kind = BackupRow["kind"];
const DAY = 86_400_000;

/** `manifest.json` of an application backup. Values stay encrypted with this installation's key. */
const manifestSchema = z.object({
  format: z.literal(1),
  id: z.string().regex(/^[a-f0-9]{12}$/),
  name: z.string().min(1).max(48),
  description: z.string().max(500),
  source: z.enum(["image", "compose", "blueprint"]),
  blueprint: z.string().max(64).nullable(),
  definition: applicationDefinitionSchema,
  images: z.record(z.string(), z.string().max(500)),
  volumes: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/)).max(200),
  secrets: z.record(z.string(), z.string()),
  autoStart: z.boolean(),
});
type Manifest = z.output<typeof manifestSchema>;

/** Backups of an application: its volumes, definition, image versions and values, taken while it is stopped. */
export class ApplicationBackups {
  constructor(private db: Database, private apps: ApplicationService, private settings: SettingsService, private config: AppConfig) {
    apps.hooks.copyData = (row, job, actor) => this.copyForUpdate(row, job, actor);
    apps.hooks.restoreImported = async (row, actor) => {
      if (row.volumes !== "{}" || !volumesOf(parseDefinition(row)).length) return false;
      const [imported] = await this.db.select().from(applicationBackups).where(eq(applicationBackups.applicationId, row.id)).orderBy(desc(applicationBackups.createdAt)).then((all) => all.filter((b) => b.kind === "craftpanel" && b.status === "completed"));
      if (!imported) return false;
      void this.restore(imported.id, actor).catch(() => undefined);
      return true;
    };
  }

  private async storage() { return new LocalBackupStorage((await this.settings.get()).backupDirectory || this.config.layout.backups); }

  private info(r: BackupRow, applicationName?: string): ApplicationBackupInfo {
    return { id: r.id, applicationId: r.applicationId, ...(applicationName ? { applicationName } : {}), filename: r.filename, size: r.size, kind: r.kind, status: r.status, error: r.error, createdAt: r.createdAt };
  }

  /** Of one application, or those whose application was deleted. */
  async list(applicationId: string | null): Promise<ApplicationBackupInfo[]> {
    const all = await this.db.select().from(applicationBackups).orderBy(desc(applicationBackups.createdAt));
    if (applicationId) return all.filter((r) => r.applicationId === applicationId).map((r) => this.info(r));
    const known = new Set((await this.apps.rows()).map((a) => a.id));
    return all.filter((r) => !known.has(r.applicationId) && r.status === "completed").map((r) => this.info(r, r.note ?? undefined));
  }

  async get(id: string): Promise<BackupRow> {
    const [row] = await this.db.select().from(applicationBackups).where(eq(applicationBackups.id, id));
    if (!row) throw notFound("Backup");
    return row;
  }

  async file(row: BackupRow) { return (await this.storage()).localPath(row.storageKey); }

  async remove(id: string, actor: Actor) {
    const row = await this.get(id);
    if (row.status === "running") throw conflict("This backup is still being written");
    await this.discard(row);
    await this.apps.activity.audit(actor, "application.backup_delete", row.applicationId, { filename: row.filename });
  }

  private async discard(row: BackupRow) {
    await (await this.storage()).remove(row.storageKey);
    await this.db.delete(applicationBackups).where(eq(applicationBackups.id, row.id));
  }

  async create(id: string, kind: Kind, actor: Actor): Promise<BackupRow> {
    const row = await this.apps.row(id);
    if (!row.revisionId) throw conflict("This application has never run, so there is nothing to back up");
    return this.apps.exclusive(id, "stopping", () =>
      this.apps.jobs.run({ kind: "application.backup", serverId: null, applicationId: id, title: `Back up ${row.name}`, actor }, async (job) => {
        const made = await this.archive(row, kind, job, actor, this.apps.running(id));
        if (kind === "manual" || kind === "scheduled") await this.applyRetention(id).catch(() => undefined);
        return made;
      }));
  }

  /** Writes a backup. The application is stopped while its data is copied; `resume` starts it again right after that. */
  private async archive(row: ApplicationRow, kind: Kind, job: JobHandle, actor: Actor, resume: boolean): Promise<BackupRow> {
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    const filename = `${row.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "application"}-${new Date(createdAt).toISOString().replace(/[:.]/g, "-").slice(0, 19)}.zip`;
    const storageKey = `applications/${row.id}/${id}.zip`;
    const storage = await this.storage();
    const destination = storage.stagingPath(storageKey);
    const work = path.join(path.dirname(destination), `.${id}`);
    await this.db.insert(applicationBackups).values({ id, applicationId: row.id, filename, storageKey, kind, status: "running", note: row.name, revisionId: row.revisionId, createdAt });
    let stopped = false;
    try {
      await fsp.mkdir(path.join(work, "volumes"), { recursive: true, mode: 0o700 });
      const disk = await freeDiskSpace(work);
      if (disk && disk.free < 512 * 1024 ** 2) throw new Error("Less than 512 MB free at the backup destination");
      const [revision] = await this.db.select().from(applicationRevisions).where(eq(applicationRevisions.id, row.revisionId!));
      const images = JSON.parse(revision!.images) as Record<string, string>;
      const volumes = Object.entries(volumesInUse(row));
      if (volumes.length && this.apps.running(row.id)) {
        job.progress("Stopping it for a moment");
        stopped = true;
        await this.apps.engine.stop(row.id);
      }
      for (const [name, generation] of volumes) {
        job.progress(`Copying ${name}`);
        await pipeline(await this.apps.engine.exportVolume(row.id, name, generation, Object.values(images)[0]!), fs.createWriteStream(path.join(work, "volumes", `${name}.tar`), { flags: "wx", mode: 0o600 }));
      }
      if (stopped && resume) {
        await this.apps.engine.start(row.id);
        stopped = false;
      }
      const secrets = Object.fromEntries((await this.db.select().from(applicationSecrets).where(eq(applicationSecrets.applicationId, row.id))).map((s) => [s.name, s.value]));
      const manifest: Manifest = { format: 1, id: row.id, name: row.name, description: row.description, source: row.source, blueprint: row.blueprint, definition: JSON.parse(revision!.definition), images, volumes: volumes.map(([v]) => v), secrets, autoStart: row.autoStart };
      await fsp.writeFile(path.join(work, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
      job.progress("Writing the archive");
      const { size, sha256 } = await createZip({ sourceDir: work, destination, onProgress: (p) => job.progress("Writing the archive", p.totalBytes ? (p.bytesProcessed / p.totalBytes) * 100 : null) });
      await fsp.chmod(destination, 0o600);
      await this.db.update(applicationBackups).set({ status: "completed", size, sha256, completedAt: Date.now() }).where(eq(applicationBackups.id, id));
      if (kind !== "craftpanel") await this.apps.activity.event(null, "application.backup_created", `Backup of ${row.name} created`, { actor, applicationId: row.id });
      return await this.get(id);
    } catch (raw) {
      const err = asAppError(raw);
      if (stopped && resume) await this.apps.engine.start(row.id).catch(() => undefined);
      await fsp.rm(destination, { force: true }).catch(() => undefined);
      await this.db.update(applicationBackups).set({ status: "failed", error: err.message, completedAt: Date.now() }).where(eq(applicationBackups.id, id));
      await this.apps.activity.event(null, "application.backup_failed", `Backup of ${row.name} failed: ${err.message}`, { level: "error", actor, applicationId: row.id });
      throw err;
    } finally { await fsp.rm(work, { recursive: true, force: true }).catch(() => undefined); }
  }

  /** Data of `file` in volumes next to the ones in use. */
  private async importVolumes(id: string, file: string, volumes: string[], next: (volume: string) => number, image: string, job: JobHandle): Promise<Record<string, number>> {
    const work = await fsp.mkdtemp(path.join(this.config.layout.tmp, "application-"));
    const out: Record<string, number> = {};
    try {
      for (const v of volumes) {
        job.progress(`Restoring ${v}`);
        await extractZip({ file, destination: work, filter: (name) => name === `volumes/${v}.tar`, limits: { maxTotalBytes: 1024 ** 4 } });
        const tar = path.join(work, "volumes", `${v}.tar`);
        out[v] = next(v);
        await this.apps.engine.importVolume(id, v, out[v], image, fs.createReadStream(tar));
        await fsp.rm(tar);
      }
    } finally { await fsp.rm(work, { recursive: true, force: true }); }
    return out;
  }

  private async copyForUpdate(row: ApplicationRow, job: JobHandle, actor: Actor): Promise<Record<string, number>> {
    const backup = await this.archive(row, "pre-update", job, actor, false);
    const inUse = volumesInUse(row);
    const [revision] = await this.db.select().from(applicationRevisions).where(eq(applicationRevisions.id, row.revisionId!));
    // Left over from an attempt that was interrupted.
    await this.apps.dropVolumes(row.id, inUse);
    const made = await this.importVolumes(row.id, await this.file(backup), Object.keys(inUse), (v) => inUse[v]! + 1, Object.values(JSON.parse(revision!.images) as Record<string, string>)[0]!, job);
    await this.applyRetention(row.id).catch(() => undefined);
    return made;
  }

  /** Brings back data, settings and versions of a backup, also of an application that was deleted. */
  async restore(backupId: string, actor: Actor): Promise<void> {
    const backup = await this.get(backupId);
    if (backup.status !== "completed") throw conflict("Only completed backups can be restored");
    const file = await this.file(backup);
    const raw = await readZipEntry(file, "manifest.json", 4 * 1024 * 1024).catch(() => null);
    const parsed = raw && manifestSchema.safeParse(JSON.parse(raw.toString("utf8")));
    if (!parsed || !parsed.success || parsed.data.id !== backup.applicationId) throw conflict("This backup is damaged or missing", "Choose another one.");
    const manifest = parsed.data;
    const id = manifest.id;
    if (this.apps.isBusy(id)) throw conflict("Something else is happening to this application right now", "Wait until it is finished.");
    let row = (await this.apps.rows()).find((r) => r.id === id);
    await this.apps.ports.check(publishedPorts(manifest.definition), { application: id, mine: row && this.apps.running(id) ? publishedPorts(parseDefinition(row)) : [] });
    if (!row) {
      const names = new Set((await this.apps.rows()).map((r) => r.name.toLowerCase()));
      let name = manifest.name;
      for (let n = 2; names.has(name.toLowerCase()); n++) name = `${manifest.name.slice(0, 44)} ${n}`;
      const now = Date.now();
      await this.db.insert(applications).values({ id, name, description: manifest.description, source: manifest.source, blueprint: manifest.blueprint, definition: JSON.stringify(manifest.definition), autoStart: manifest.autoStart, desiredRunning: true, createdAt: now, updatedAt: now });
      row = await this.apps.row(id);
    }
    const app = row;
    await this.apps.activity.audit(actor, "application.restore", id, { backup: backup.filename });
    await this.apps.exclusive(id, "deploying", () => this.apps.jobs.run({ kind: "application.restore", serverId: null, applicationId: id, title: `Restore ${app.name}`, actor }, async (job) => {
      job.progress("Checking the backup");
      if (backup.sha256 && (await sha256File(file)) !== backup.sha256) throw conflict("This backup is damaged", "Choose another one.");
      const before = await this.apps.secretValues(id);
      const secrets = { ...before, ...(await this.apps.openSecrets(id, manifest.secrets)) };
      await this.apps.replace(app, "restore", { definition: manifest.definition, images: { ...manifest.images }, volumes: {}, secrets, autoStart: app.autoStart, recreate: true }, before, job, actor, async (plan) => {
        const inUse = volumesInUse(app);
        if (app.revisionId && Object.keys(inUse).length) await this.archive(app, "pre-restore", job, actor, false);
        await this.apps.engine.remove(id);
        await this.apps.dropVolumes(id, inUse);
        plan.volumes = await this.importVolumes(id, file, manifest.volumes, (v) => (inUse[v] ?? 0) + 1, Object.values(plan.images)[0]!, job);
        for (const v of volumesOf(manifest.definition)) plan.volumes[v] ??= (inUse[v] ?? 0) + 1;
      });
      await this.apps.activity.event(null, "application.restored", `${app.name} restored from a backup`, { actor, applicationId: id });
    }));
  }

  async applyRetention(id: string) {
    const keep = (await this.settings.get()).backupRetention;
    const rows = await this.db.select().from(applicationBackups).where(eq(applicationBackups.applicationId, id)).orderBy(desc(applicationBackups.createdAt));
    const done = rows.filter((r) => r.status === "completed");
    // Safety copies made on the way stay for a week, and the newest one always.
    const safety = done.filter((r) => r.kind === "pre-update" || r.kind === "pre-restore").slice(1).filter((r) => Date.now() - r.createdAt > 7 * DAY);
    for (const r of [...done.filter((r) => r.kind === "manual" || r.kind === "scheduled").slice(keep), ...safety, ...rows.filter((r) => r.status === "failed" && Date.now() - r.createdAt > DAY)]) await this.discard(r);
  }

  /** For a CraftPanel backup: a fresh archive that is thrown away afterwards. */
  async temporary(id: string, actor: Actor): Promise<{ file: string; discard: () => Promise<void> }> {
    const row = await this.create(id, "craftpanel", actor);
    return { file: await this.file(row), discard: () => this.discard(row) };
  }

  /** Backups that were being written when CraftPanel stopped. */
  async recover() {
    for (const r of await this.db.select().from(applicationBackups).where(eq(applicationBackups.status, "running"))) {
      const file = await this.file(r);
      await fsp.rm(path.join(path.dirname(file), `.${r.id}`), { recursive: true, force: true });
      for (const f of [file, `${file}.partial`]) await fsp.rm(f, { force: true });
      await this.db.update(applicationBackups).set({ status: "failed", error: "Interrupted by a restart of CraftPanel", completedAt: Date.now() }).where(eq(applicationBackups.id, r.id));
    }
  }
}
