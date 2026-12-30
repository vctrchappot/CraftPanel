import type { ActivityEvent } from "@craftpanel/shared";
import { and, applications, auditLog, desc, eq, events, inArray, lt, servers, sql, type Database } from "@craftpanel/database";
import type { Hub } from "../hub";

export interface Actor {
  id: string | null;
  username: string | null;
  ip?: string | null;
}

export const SYSTEM_ACTOR: Actor = { id: null, username: "system" };

/** Persistent activity feed (server events) and security audit log. */
type EventListener = (event: ActivityEvent, serverName: string | null) => void | Promise<void>;

export class ActivityService {
  private listeners = new Set<EventListener>();
  constructor(private db: Database, private hub: Hub) {}

  /** Get every new event (used for notifications). Listener errors are ignored. */
  listen(l: EventListener) {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }

  async event(serverId: string | null, kind: string, message: string, opts: { level?: ActivityEvent["level"]; actor?: Actor; applicationId?: string } = {}) {
    const createdAt = Date.now();
    const level = opts.level ?? "info";
    const actor = opts.actor?.username ?? null;
    const [row] = await this.db.insert(events).values({ serverId, applicationId: opts.applicationId ?? null, kind, level, message, actor, createdAt }).returning({ id: events.id });
    const event: ActivityEvent = { id: row.id, serverId, ...(opts.applicationId ? { applicationId: opts.applicationId } : {}), kind, level, message, actor, createdAt };
    this.hub.broadcast({ type: "event", event });
    if (this.listeners.size) {
      const [server] = serverId ? await this.db.select({ name: servers.name }).from(servers).where(eq(servers.id, serverId))
        : opts.applicationId ? await this.db.select({ name: applications.name }).from(applications).where(eq(applications.id, opts.applicationId)) : [];
      for (const l of this.listeners) void Promise.resolve(l(event, server?.name ?? null)).catch(() => undefined);
    }
  }

  async audit(actor: Actor, action: string, target: string | null, details?: Record<string, unknown>) {
    await this.db.insert(auditLog).values({
      userId: actor.id,
      username: actor.username,
      action,
      target,
      details: details ? JSON.stringify(details) : null,
      ip: actor.ip ?? null,
      createdAt: Date.now(),
    });
  }

  /** `onlyServers`: restrict to these servers (users limited to selected servers); null for no restriction. */
  async list(opts: { serverId?: string; applicationId?: string; onlyServers?: string[] | null; limit?: number; before?: number }): Promise<ActivityEvent[]> {
    const limit = Math.min(opts.limit ?? 100, 500);
    const conds = [];
    if (opts.serverId) conds.push(eq(events.serverId, opts.serverId));
    if (opts.applicationId) conds.push(eq(events.applicationId, opts.applicationId));
    if (opts.onlyServers) conds.push(opts.onlyServers.length ? inArray(events.serverId, opts.onlyServers) : sql`0`);
    if (opts.before) conds.push(lt(events.id, opts.before));
    const rows = await this.db
      .select({ e: events, serverName: servers.name, applicationName: applications.name })
      .from(events)
      .leftJoin(servers, eq(events.serverId, servers.id))
      .leftJoin(applications, eq(events.applicationId, applications.id))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(events.id))
      .limit(limit);
    return rows.map((r) => ({ ...r.e, level: r.e.level as ActivityEvent["level"], serverName: r.serverName, applicationName: r.applicationName }));
  }

  async listAudit(limit = 200) {
    return this.db.select().from(auditLog).orderBy(desc(auditLog.id)).limit(Math.min(limit, 1000));
  }

  /** Keep the database bounded. The audit log, which includes IP addresses, is kept for a year. */
  async prune(maxAgeDays = 90, auditDays = 365) {
    const before = (days: number) => Date.now() - days * 86400_000;
    await this.db.delete(events).where(lt(events.createdAt, before(maxAgeDays)));
    await this.db.delete(auditLog).where(lt(auditLog.createdAt, before(auditDays)));
  }
}
