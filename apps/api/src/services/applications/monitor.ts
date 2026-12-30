import { and, applicationMetricBuckets, eq, gte, lt, sql, type Database } from "@craftpanel/database";
import type { ContainerEngine, EngineStats } from "@craftpanel/containers";
import { METRIC_RANGE_MS, METRIC_RESOLUTION_MS, type ApplicationMetricBucket, type ApplicationMetricHistory, type ApplicationMetrics, type MetricRange } from "@craftpanel/shared";
import type { Hub } from "../../hub";
import { HOUR, HOUR_RETENTION_MS, MINUTE, MINUTE_RETENTION_MS } from "../monitoring";
import type { ApplicationService } from "./service";

const SAMPLE_MS = 10_000;
const RAW_MS = HOUR;

type Row = typeof applicationMetricBuckets.$inferSelect;
type Totals = Omit<Row, "applicationId" | "resolution" | "ts">;
type Bucket = Totals & { ts: number };

/** The rates between two readings, or null when containers were replaced or restarted in between. */
export function rates(before: EngineStats | undefined, now: EngineStats): ApplicationMetrics {
  const seconds = before ? (now.ts - before.ts) / 1000 : 0;
  const same = !!before && seconds > 0 && before.containers === now.containers && now.cpuNanos >= before.cpuNanos && now.rxBytes >= before.rxBytes && now.txBytes >= before.txBytes;
  const per = (a: number, b: number) => (same ? (b - a) / seconds : null);
  return {
    ts: now.ts, memoryBytes: now.memoryBytes, memoryLimitBytes: now.memoryLimitBytes,
    cpuPercent: same ? Math.round((now.cpuNanos - before.cpuNanos) / 1e6 / seconds) / 10 : null, rxPerSecond: per(before?.rxBytes ?? 0, now.rxBytes), txPerSecond: per(before?.txBytes ?? 0, now.txBytes),
  };
}

/** Resource use of the running applications: the last hour in detail, then minutes and hours in the database. */
export class ApplicationMonitor {
  private last = new Map<string, EngineStats>();
  private raw = new Map<string, ApplicationMetrics[]>();
  private pending = new Map<string, Bucket>();
  private timer: NodeJS.Timeout | null = null;
  private lastPrune = 0;
  private sampling = false;

  constructor(private db: Database, private apps: ApplicationService, private engine: ContainerEngine, private hub: Hub, private now: () => number = Date.now) {
    apps.hooks.deleted.push(async (id) => { this.last.delete(id); this.raw.delete(id); this.pending.delete(id); });
  }

  start() {
    this.timer ??= setInterval(() => void this.tick().catch(() => undefined), SAMPLE_MS);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const [id, b] of [...this.pending]) await this.write(id, b);
    this.pending.clear();
  }

  async tick() {
    if (!this.apps.connected || this.sampling) return;
    this.sampling = true;
    try {
      const running = (await this.apps.rows()).filter((r) => this.apps.running(r.id));
      await Promise.all(running.map(async (r) => { const s = await this.engine.stats(r.id).catch(() => null); if (s) await this.record(r.id, s); }));
      const minute = Math.floor(this.now() / MINUTE) * MINUTE;
      for (const [id, b] of [...this.pending]) if (b.ts < minute) { this.pending.delete(id); await this.write(id, b); }
      if (this.now() - this.lastPrune > HOUR) await this.prune();
    } finally { this.sampling = false; }
  }

  async record(id: string, s: EngineStats) {
    const before = this.last.get(id);
    const m = rates(before, s);
    this.last.set(id, s);
    this.raw.set(id, [...(this.raw.get(id) ?? []).filter((x) => x.ts > s.ts - RAW_MS), m]);
    for (const c of this.hub.clients) if (c.subscriptions.has(`application:${id}`)) this.hub.send(c, { type: "application-metrics", applicationId: id, metrics: m });
    const ts = Math.floor(s.ts / MINUTE) * MINUTE;
    let b = this.pending.get(id);
    if (b && b.ts !== ts) { this.pending.delete(id); await this.write(id, b); b = undefined; }
    if (!b) this.pending.set(id, (b = { ts, cpuSum: 0, cpuN: 0, cpuMax: null, memorySum: 0, memoryN: 0, memoryMax: null, rxBytes: 0, txBytes: 0 }));
    b.memorySum += s.memoryBytes; b.memoryN++; b.memoryMax = Math.max(b.memoryMax ?? 0, s.memoryBytes);
    if (m.cpuPercent !== null && before) {
      b.cpuSum += m.cpuPercent; b.cpuN++; b.cpuMax = Math.max(b.cpuMax ?? 0, m.cpuPercent);
      b.rxBytes += s.rxBytes - before.rxBytes; b.txBytes += s.txBytes - before.txBytes;
    }
  }

  private async write(applicationId: string, { ts, ...t }: Bucket) {
    const add = (c: string) => sql.raw(`"${c}" + excluded."${c}"`);
    const max = (c: string) => sql.raw(`max(coalesce("${c}", excluded."${c}"), coalesce(excluded."${c}", "${c}"))`);
    for (const resolution of [MINUTE, HOUR])
      await this.db.insert(applicationMetricBuckets).values({ applicationId, resolution, ts: Math.floor(ts / resolution) * resolution, ...t }).onConflictDoUpdate({
        target: [applicationMetricBuckets.applicationId, applicationMetricBuckets.resolution, applicationMetricBuckets.ts],
        set: { cpuSum: add("cpu_sum"), cpuN: add("cpu_n"), cpuMax: max("cpu_max"), memorySum: add("memory_sum"), memoryN: add("memory_n"), memoryMax: max("memory_max"), rxBytes: add("rx_bytes"), txBytes: add("tx_bytes") },
      });
  }

  private async prune() {
    this.lastPrune = this.now();
    for (const [resolution, age] of [[MINUTE, MINUTE_RETENTION_MS], [HOUR, HOUR_RETENTION_MS]] as const)
      await this.db.delete(applicationMetricBuckets).where(and(eq(applicationMetricBuckets.resolution, resolution), lt(applicationMetricBuckets.ts, this.now() - age)));
  }

  latest(id: string): ApplicationMetrics | null { return this.apps.running(id) ? (this.raw.get(id)?.at(-1) ?? null) : null; }

  async history(id: string, range: MetricRange): Promise<ApplicationMetricHistory> {
    if (range === "1h") return { range, samples: (this.raw.get(id) ?? []).filter((m) => m.ts > this.now() - RAW_MS) };
    const resolutionMs = METRIC_RESOLUTION_MS[range];
    const rows = await this.db.select().from(applicationMetricBuckets).where(and(eq(applicationMetricBuckets.applicationId, id), eq(applicationMetricBuckets.resolution, resolutionMs), gte(applicationMetricBuckets.ts, this.now() - METRIC_RANGE_MS[range]))).orderBy(applicationMetricBuckets.ts);
    const avg = (sum: number, n: number) => (n ? sum / n : null);
    // The first and the running bucket cover less than their width; for the running one, count only what has passed.
    return { range, resolutionMs, buckets: rows.map((r): ApplicationMetricBucket => {
      const seconds = Math.max(1, Math.min(resolutionMs, this.now() - r.ts) / 1000);
      return { ts: r.ts, cpuAvg: avg(r.cpuSum, r.cpuN), cpuMax: r.cpuMax, memoryAvg: avg(r.memorySum, r.memoryN), memoryMax: r.memoryMax, rxAvg: r.rxBytes / seconds, txAvg: r.txBytes / seconds };
    }) };
  }
}
