import { eq, serverTunnels, type Database } from "@craftpanel/database";
import { conflict, type TunnelStatus } from "@craftpanel/shared";
import type { ActivityService, Actor } from "../activity";
import type { ProxyService } from "../proxy";
import type { ServerRow, ServerService } from "../servers";
import type { SettingsService } from "../settings";
import type { TunnelSupervisor } from "./supervisor";

export type { ServerRow };
export type TunnelRow = typeof serverTunnels.$inferSelect;

export interface TunnelDeps {
  servers: ServerService;
  proxies: ProxyService;
  settings: SettingsService;
  activity: ActivityService;
  store: TunnelStore;
  processes: TunnelSupervisor;
  /** Private folder for tunnel programs and their state. */
  dir: string;
}

export const OFF: TunnelStatus = { state: "off", address: null, message: null, hint: null };
/** Waits between attempts to bring a permanent tunnel back. */
export const RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 300_000];
export const retryHint = (delay: number) => `CraftPanel tries again in ${delay < 60_000 ? `${delay / 1000} seconds` : `${delay / 60_000} min`}.`;

/** What each server has switched on. */
export class TunnelStore {
  constructor(private db: Database) {}

  async row(id: string): Promise<TunnelRow | null> {
    return (await this.db.select().from(serverTunnels).where(eq(serverTunnels.serverId, id)))[0] ?? null;
  }
  all(): Promise<TunnelRow[]> {
    return this.db.select().from(serverTunnels);
  }
  async save(serverId: string, patch: Partial<Omit<TunnelRow, "serverId">>) {
    await this.db.insert(serverTunnels).values({ serverId, ...patch }).onConflictDoUpdate({ target: serverTunnels.serverId, set: patch });
  }
  async saveAll(patch: Partial<Omit<TunnelRow, "serverId">>) {
    await this.db.update(serverTunnels).set(patch);
  }
}

/** One change per server at a time, so nothing is created twice. */
export class Queues {
  private queues = new Map<string, Promise<unknown>>();
  run<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(fn, fn);
    const settled = run.catch(() => undefined).then(() => {
      if (this.queues.get(id) === settled) this.queues.delete(id);
    });
    this.queues.set(id, settled);
    return run;
  }
}

/** Where a tunnel on this machine reaches the server. */
export function target(row: Pick<ServerRow, "bindAddress" | "port">): { host: string; port: number } {
  const any = !row.bindAddress || row.bindAddress === "0.0.0.0" || row.bindAddress === "::";
  return { host: any ? "127.0.0.1" : row.bindAddress, port: row.port };
}

/** Players of a Velocity network enter through the proxy; a backend refuses them. */
export async function requireOwnEntrance(proxies: ProxyService, row: ServerRow) {
  const owner = await proxies.proxyOf(row.id);
  if (owner) throw conflict(`This server is behind the proxy "${owner.proxy.name}"`, `Set this up on "${owner.proxy.name}" instead; players reach this server through it.`);
}

export async function record(d: TunnelDeps, row: ServerRow, actor: Actor, what: "opened" | "closed" | "removed", provider: string, label: string) {
  await d.activity.event(row.id, `tunnel.${what}`, `Internet access (${label}) ${what === "opened" ? "turned on" : what === "closed" ? "turned off" : "removed"}`, { actor });
  await d.activity.audit(actor, `tunnel.${what}`, row.id, { provider });
}
