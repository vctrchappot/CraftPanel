import crypto from "node:crypto";
import { and, desc, eq, scheduleRuns, schedules, type Database } from "@craftpanel/database";
import { badRequest, notFound, scheduleSchema, type ScheduleInfo } from "@craftpanel/shared";
import { Scheduler, validateCron } from "@craftpanel/scheduler";
import { DDNS_PROVIDERS, fetchPublicIp } from "@craftpanel/network";
import type { z } from "zod";
import type { ActivityService, Actor } from "./activity";
import type { BackupService } from "./backups";
import type { ServerService } from "./servers";
import type { SettingsService } from "./settings";
import type { AppBackupService } from "./app-backup";
import type { ApplicationBackups } from "./applications/backups";
import type { ApplicationService } from "./applications/service";

type Row = typeof schedules.$inferSelect;
const SCHEDULER_ACTOR: Actor = { id: null, username: "scheduler" };
const DDNS_JOB = "__ddns__";

export class ScheduleService {
  private scheduler: Scheduler;
  private running = new Set<string>();

  constructor(
    private db: Database,
    private servers: ServerService,
    private backups: BackupService,
    private activity: ActivityService,
    private settings: SettingsService,
    private appBackups: AppBackupService,
    private applications: { service: ApplicationService; backups: ApplicationBackups },
  ) {
    this.scheduler = new Scheduler(
      (id) => this.fire(id),
      (id, err) => void this.activity.event(null, "schedule.error", `Schedule ${id} failed: ${(err as Error).message}`, { level: "error" }),
    );
  }

  private toInfo(r: Row): ScheduleInfo {
    return {
      id: r.id,
      serverId: r.serverId,
      applicationId: r.applicationId,
      name: r.name,
      cron: r.cron,
      action: r.action as ScheduleInfo["action"],
      payload: JSON.parse(r.payload),
      enabled: r.enabled,
      lastRunAt: r.lastRunAt,
      lastStatus: r.lastStatus,
      nextRunAt: this.scheduler.nextRun(r.id)?.getTime() ?? null,
      createdAt: r.createdAt,
    };
  }

  async list(serverId?: string): Promise<ScheduleInfo[]> {
    const q = this.db.select().from(schedules);
    const rows = await (serverId ? q.where(eq(schedules.serverId, serverId)) : q).orderBy(schedules.createdAt);
    return rows.map((r) => this.toInfo(r));
  }

  /** The server a schedule acts on (null for global ones such as DDNS updates). */
  async serverIdOf(id: string): Promise<string | null> {
    const [row] = await this.db.select({ serverId: schedules.serverId }).from(schedules).where(eq(schedules.id, id));
    if (!row) throw notFound("Schedule");
    return row.serverId;
  }

  async get(id: string): Promise<ScheduleInfo> {
    const [row] = await this.db.select().from(schedules).where(eq(schedules.id, id));
    if (!row) throw notFound("Schedule");
    return this.toInfo(row);
  }

  async runs(scheduleId: string, limit = 50) {
    return this.db.select().from(scheduleRuns).where(eq(scheduleRuns.scheduleId, scheduleId)).orderBy(desc(scheduleRuns.startedAt)).limit(limit);
  }

  private validate(input: z.output<typeof scheduleSchema>) {
    const err = validateCron(input.cron);
    if (err) throw badRequest(`Invalid schedule: ${err}`);
    const serverActions = ["start", "restart", "stop", "backup", "announce", "command", "prune-backups", "cleanup-logs"];
    if (input.applicationId) {
      if (input.serverId || !["start", "stop", "restart", "backup"].includes(input.action)) throw badRequest("Applications can be started, stopped, restarted and backed up on a schedule");
      return;
    }
    if (serverActions.includes(input.action) && !input.serverId) throw badRequest("This action needs a server");
    if (input.action === "application-backup" && input.serverId) throw badRequest("A CraftPanel backup must be a global schedule");
    if (input.backupPassphrase && (input.action !== "application-backup" || !input.payload.encrypted)) throw badRequest("A backup passphrase needs an encrypted application-backup schedule");
    if (input.action === "announce" && !input.payload.message?.trim()) throw badRequest("Announcement text is required");
    if (input.action === "command" && !input.payload.command?.trim()) throw badRequest("Command is required");
    if (input.payload.command && /[\r\n]/.test(input.payload.command)) throw badRequest("Command must be a single line");
    if (input.payload.message && /[\r\n]/.test(input.payload.message)) throw badRequest("Message must be a single line");
  }

  async create(input: z.output<typeof scheduleSchema>, actor: Actor) {
    this.validate(input);
    if (input.serverId) await this.servers.row(input.serverId);
    if (input.applicationId) await this.applications.service.row(input.applicationId);
    const id = crypto.randomUUID();
    if (input.action === "application-backup" && input.payload.encrypted) {
      if (input.enabled && !input.backupPassphrase) throw badRequest("Enter a passphrase to encrypt this backup schedule");
      if (input.backupPassphrase) await this.appBackups.passphrases.set(id, input.backupPassphrase);
    }
    const [row] = await this.db
      .insert(schedules)
      .values({ id, serverId: input.serverId ?? null, applicationId: input.applicationId ?? null, name: input.name, cron: input.cron, action: input.action, payload: JSON.stringify(input.payload), enabled: input.enabled, createdAt: Date.now() })
      .returning();
    if (row.enabled) this.scheduler.register(id, row.cron);
    await this.activity.audit(actor, "schedule.create", id, { name: input.name, action: input.action, cron: input.cron });
    return this.toInfo(row);
  }

  async update(id: string, input: z.output<typeof scheduleSchema>, actor: Actor) {
    this.validate(input);
    await this.get(id);
    if (input.action === "application-backup" && input.payload.encrypted) {
      if (input.enabled && !input.backupPassphrase && !await this.appBackups.passphrases.get(id)) throw badRequest("Enter this backup schedule's passphrase again on this computer");
      if (input.backupPassphrase) await this.appBackups.passphrases.set(id, input.backupPassphrase);
    }
    if (input.serverId) await this.servers.row(input.serverId);
    if (input.applicationId) await this.applications.service.row(input.applicationId);
    const [row] = await this.db
      .update(schedules)
      .set({ name: input.name, cron: input.cron, action: input.action, payload: JSON.stringify(input.payload), enabled: input.enabled, serverId: input.serverId ?? null, applicationId: input.applicationId ?? null })
      .where(eq(schedules.id, id))
      .returning();
    if (!row) throw notFound("Schedule");
    if (row.action !== "application-backup" || !input.payload.encrypted) await this.appBackups.passphrases.set(id, null);
    if (row.enabled) this.scheduler.register(id, row.cron);
    else this.scheduler.unregister(id);
    await this.activity.audit(actor, "schedule.update", id);
    return this.toInfo(row);
  }

  async remove(id: string, actor: Actor) {
    this.scheduler.unregister(id);
    await this.db.delete(scheduleRuns).where(eq(scheduleRuns.scheduleId, id));
    await this.db.delete(schedules).where(eq(schedules.id, id));
    await this.appBackups.passphrases.set(id, null);
    await this.activity.audit(actor, "schedule.delete", id);
  }

  async runNow(id: string, actor: Actor) {
    await this.activity.audit(actor, "schedule.run_now", id);
    await this.fire(id, true);
  }

  /** Register all enabled schedules (idempotent; one timer per id). */
  async boot() {
    for (const r of await this.db.select().from(schedules)) if (r.enabled) this.scheduler.register(r.id, r.cron);
    await this.configureDdns();
  }

  async configureDdns() {
    const s = await this.settings.get();
    if (s.ddnsProvider !== "none" && s.ddnsDomain && s.ddnsToken) this.scheduler.register(DDNS_JOB, "*/10 * * * *");
    else this.scheduler.unregister(DDNS_JOB);
  }

  async updateDdns(): Promise<{ ok: boolean; message: string }> {
    const s = await this.settings.get();
    const provider = DDNS_PROVIDERS[s.ddnsProvider];
    if (!provider) return { ok: false, message: "No DDNS provider configured" };
    const ip = await fetchPublicIp().catch(() => undefined);
    const res = await provider.update({ domain: s.ddnsDomain, token: s.ddnsToken, ip });
    if (ip) await this.settings.set({ publicIp: ip });
    return res;
  }

  private async fire(id: string, manual = false) {
    if (this.running.has(id)) return;
    this.running.add(id);
    try { await this.fireOnce(id, manual); }
    finally { this.running.delete(id); }
  }

  private async fireOnce(id: string, manual: boolean) {
    if (id === DDNS_JOB) {
      const r = await this.updateDdns().catch((e) => ({ ok: false, message: (e as Error).message }));
      if (!r.ok) await this.activity.event(null, "ddns.failed", r.message, { level: "warn" });
      return;
    }
    const [row] = await this.db.select().from(schedules).where(eq(schedules.id, id));
    if (!row) return this.scheduler.unregister(id);
    // The unique (schedule, minute) slot prevents duplicate executions.
    const slot = manual ? Date.now() : Math.floor(Date.now() / 60000) * 60000;
    try {
      await this.db.insert(scheduleRuns).values({ scheduleId: id, slot, startedAt: Date.now(), status: "running" });
    } catch {
      return; // already ran for this slot
    }
    let status: "success" | "failed" | "skipped" = "success";
    let output = "";
    try {
      output = (await this.execute(row)) ?? "OK";
      if (output.startsWith("SKIP:")) {
        status = "skipped";
        output = output.slice(5);
      }
    } catch (err) {
      status = "failed";
      output = (err as Error).message;
    }
    await this.db.update(scheduleRuns).set({ finishedAt: Date.now(), status, output: output.slice(0, 2000) }).where(and(eq(scheduleRuns.scheduleId, id), eq(scheduleRuns.slot, slot)));
    await this.db.update(schedules).set({ lastRunAt: Date.now(), lastStatus: status }).where(eq(schedules.id, id));
    await this.activity.event(row.serverId, `schedule.${status}`, `Scheduled task "${row.name}": ${status}${status !== "success" ? ` — ${output}` : ""}`, {
      level: status === "failed" ? "error" : "info",
      actor: SCHEDULER_ACTOR,
      ...(row.applicationId ? { applicationId: row.applicationId } : {}),
    });
  }

  private async execute(row: Row): Promise<string | void> {
    const payload = JSON.parse(row.payload) as { message?: string; command?: string; keep?: number; includeServers?: boolean; encrypted?: boolean; includeBackupHistory?: boolean; olderThanDays?: number; warnSeconds?: number };
    if (row.applicationId) return this.executeApplication(row.applicationId, row.action);
    const sid = row.serverId!;
    const running = () => this.servers.agent.isRunning(sid);
    switch (row.action) {
      case "application-backup":
        if (this.appBackups.progress().running) return "SKIP:another CraftPanel backup is already running";
        return `Created ${await this.appBackups.run(payload.includeServers ?? true, SCHEDULER_ACTOR, { id: row.id, keep: payload.keep ?? 7 }, { encrypted: payload.encrypted, includeBackupHistory: payload.includeBackupHistory })}`;
      case "start":
        if (running()) return "SKIP:already running";
        await this.servers.start(sid, SCHEDULER_ACTOR);
        return;
      case "stop":
        if (!running()) return "SKIP:not running";
        await this.servers.stop(sid, SCHEDULER_ACTOR);
        return;
      case "restart": {
        if (!running()) return "SKIP:not running";
        const warn = payload.warnSeconds ?? 60;
        if (warn > 0) {
          await this.servers.sendCommand(sid, `say Server restarting in ${warn} seconds`);
          await new Promise((r) => setTimeout(r, warn * 1000));
        }
        await this.servers.restart(sid, SCHEDULER_ACTOR);
        return;
      }
      case "backup":
        await this.backups.create(sid, "scheduled", SCHEDULER_ACTOR);
        return;
      case "announce":
        if (!running()) return "SKIP:not running";
        await this.servers.sendCommand(sid, `say ${payload.message}`);
        return;
      case "command":
        if (!running()) return "SKIP:not running";
        await this.servers.sendCommand(sid, payload.command!);
        return;
      case "prune-backups": {
        const n = await this.backups.applyRetention(sid, payload.keep);
        return `Removed ${n} old backup(s)`;
      }
      case "cleanup-logs": {
        const server = await this.servers.row(sid);
        const sb = this.servers.sandbox(server);
        const cutoff = Date.now() - (payload.olderThanDays ?? 14) * 86400_000;
        let removed = 0;
        for (const f of await sb.entries("logs").catch(() => [])) {
          if (f.dir || !f.name.endsWith(".log.gz") || f.mtime.getTime() >= cutoff) continue;
          await sb.rm(`logs/${f.name}`, { force: true });
          removed++;
        }
        return `Removed ${removed} log file(s)`;
      }
      default:
        throw new Error(`Unknown action ${row.action}`);
    }
  }

  private async executeApplication(id: string, action: string): Promise<string | void> {
    const { service, backups } = this.applications;
    if (!(await service.enabled())) return "SKIP:applications are switched off";
    if (service.isBusy(id)) return "SKIP:something else is happening to it";
    const running = service.running(id);
    if (action === "backup") return void (await backups.create(id, "scheduled", SCHEDULER_ACTOR));
    if (action === "start") return running ? "SKIP:already running" : service.startApplication(id, SCHEDULER_ACTOR);
    if (!running) return "SKIP:not running";
    return action === "stop" ? service.stopApplication(id, SCHEDULER_ACTOR) : service.restartApplication(id, SCHEDULER_ACTOR);
  }

  stop() {
    this.scheduler.stopAll();
  }
}
