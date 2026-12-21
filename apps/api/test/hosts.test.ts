import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, hostMetricBuckets, hosts, openDatabase, runMigrations, servers } from "@craftpanel/database";
import { dataLayout } from "@craftpanel/server-runtime";
import { AppError, LOCAL_HOST_ID, type HostMetrics } from "@craftpanel/shared";
import { createContext } from "../src/bootstrap";
import type { AppContext } from "../src/context";
import { HostRegistry, LocalHostClient, type HostClient } from "../src/services/hosts";
import { MINUTE } from "../src/services/monitoring";

const sample = (ts: number, cpuPercent: number, memoryUsedBytes: number, memoryTotalBytes = 16_000_000_000): HostMetrics => ({
  ts,
  cpuPercent,
  memoryUsedBytes,
  memoryTotalBytes,
  diskUsedBytes: 100_000_000_000,
  diskTotalBytes: 500_000_000_000,
});

function fakeRemoteHost(id: string): HostClient {
  return {
    id,
    kind: "remote",
    connected: true,
    runtime: null as unknown as HostClient["runtime"],
    telemetry: {
      hostInfo: async () => ({ arch: "arm64", cpus: 4, cpuModel: "Cortex-A76", memoryBytes: 8_000_000_000, physicalMemoryBytes: 8_000_000_000, memoryLimited: false, board: "Raspberry Pi 5" }),
      diskSpace: async () => ({ total: 128_000_000_000, free: 64_000_000_000 }),
      sample: async () => sample(Date.now(), 12, 2_000_000_000, 8_000_000_000),
    },
    network: { isPortAvailable: async () => true, addresses: async () => [] },
    sandbox: () => { throw new Error("not implemented"); },
  };
}

describe("0008 hosts migration", () => {
  it("migrates existing servers and host_metric_buckets onto the seeded local host", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-hosts-mig-"));
    const oldMigDir = path.join(dir, "old-drizzle");
    const realMigDir = path.resolve(import.meta.dirname, "../../../packages/database/drizzle");
    const dbFile = path.join(dir, "craftpanel.db");
    let handle: ReturnType<typeof openDatabase> | null = null;
    try {
      // Build a v1.3.0 migrations folder (0000..0007 only) and run real migrations first.
      await fsp.mkdir(path.join(oldMigDir, "meta"), { recursive: true });
      const journal = JSON.parse(await fsp.readFile(path.join(realMigDir, "meta/_journal.json"), "utf8")) as {
        version: string;
        dialect: string;
        entries: { idx: number; tag: string; when: number; version: string; breakpoints: boolean }[];
      };
      const oldEntries = journal.entries.filter((e) => e.idx < 8);
      expect(oldEntries).toHaveLength(8);
      for (const e of oldEntries) {
        await fsp.copyFile(path.join(realMigDir, `${e.tag}.sql`), path.join(oldMigDir, `${e.tag}.sql`));
      }
      await fsp.writeFile(path.join(oldMigDir, "meta/_journal.json"), JSON.stringify({ ...journal, entries: oldEntries }));

      handle = openDatabase(dbFile);
      await runMigrations(handle, oldMigDir);

      handle.raw.exec(`
        INSERT INTO servers (id, name, software, mc_version, java_major, memory_mb, directory, port, created_at, updated_at)
        VALUES ('srv-1', 'Survival', 'paper', '1.21.4', 21, 2048, '/tmp/srv-1', 25565, 1, 1);
        INSERT INTO host_metric_buckets (resolution, ts, cpu_sum, cpu_n, cpu_max, memory_used_sum, memory_used_n, memory_used_max, memory_total)
        VALUES (60000, 120000, 40, 2, 25, 2000, 2, 1100, 8000);
      `);

      // Upgrade from v1.3.0 to the new schema (runs 0008 only).
      await runMigrations(handle, realMigDir);

      const [localHost] = await handle.db.select().from(hosts).where(eq(hosts.id, LOCAL_HOST_ID));
      expect(localHost).toMatchObject({ id: LOCAL_HOST_ID, kind: "local", status: "online" });

      const [srv] = await handle.db.select().from(servers).where(eq(servers.id, "srv-1"));
      expect(srv?.hostId).toBe(LOCAL_HOST_ID);

      const buckets = await handle.db.select().from(hostMetricBuckets);
      expect(buckets).toHaveLength(1);
      expect(buckets[0]).toMatchObject({ hostId: LOCAL_HOST_ID, resolution: 60000, ts: 120000, cpuSum: 40, cpuN: 2 });
    } finally {
      handle?.close();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("HostRegistry and per-host monitoring", () => {
  let root: string;
  let ctx: AppContext;

  beforeAll(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-hosts-"));
    ctx = await createContext({
      host: "127.0.0.1",
      port: 0,
      profile: "local",
      serveWeb: false,
      webDir: null,
      logFormat: "json",
      corsOrigins: [],
      logLevel: "silent",
      layout: dataLayout(root),
      isLoopbackOnly: true,
      trustProxy: false,
      secureCookies: false,
      publicUrl: null,
      tls: null,
      sessionTtlMs: 3600_000,
    });
  });

  afterAll(async () => {
    await ctx.monitoring.stop();
    await ctx.agent.disconnect();
    ctx.database.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  it("seeds local host without overwriting custom names and handles remote lookup errors", async () => {
    const db = ctx.database.db;
    const registry = new HostRegistry(db, new LocalHostClient(ctx.agent, root));
    await registry.ensureLocalHost();
    expect(await registry.hasRemoteHosts()).toBe(false);

    await db.update(hosts).set({ name: "My Home Box" }).where(eq(hosts.id, LOCAL_HOST_ID));
    await registry.ensureLocalHost();
    const list = await registry.list();
    expect(list.find((h) => h.id === LOCAL_HOST_ID)?.name).toBe("My Home Box");

    expect(() => registry.require("missing-host")).toThrow(AppError);
    try {
      registry.require("missing-host");
    } catch (err) {
      expect((err as AppError).status).toBe(503);
      expect((err as AppError).code).toBe("host_disconnected");
    }

    const remoteId = "pi-5";
    await db.insert(hosts).values({
      id: remoteId,
      name: "Raspberry Pi 5",
      kind: "remote",
      status: "offline",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    expect(await registry.hasRemoteHosts()).toBe(true);
    registry.register(fakeRemoteHost(remoteId));
    expect(registry.forServer({ hostId: remoteId }).id).toBe(remoteId);
    expect((await registry.list()).find((h) => h.id === remoteId)?.status).toBe("online");

    registry.unregister(remoteId);
    expect((await registry.list()).find((h) => h.id === remoteId)?.status).toBe("offline");
  });

  it("isolates host_metric_buckets by hostId", async () => {
    const remoteId = `remote-${crypto.randomUUID().slice(0, 8)}`;
    const ts = Math.floor(Date.now() / MINUTE) * MINUTE - 2 * MINUTE;

    ctx.monitoring.recordHost(sample(ts + 1_000, 90, 14_000_000_000, 16_000_000_000), LOCAL_HOST_ID);
    ctx.monitoring.recordHost(sample(ts + 1_000, 10, 2_000_000_000, 8_000_000_000), remoteId);
    await ctx.monitoring.flush(true);

    const localHist = await ctx.monitoring.hostHistory("24h", LOCAL_HOST_ID);
    const remoteHist = await ctx.monitoring.hostHistory("24h", remoteId);

    expect(localHist.range).toBe("24h");
    expect(remoteHist.range).toBe("24h");
    if (localHist.range !== "1h" && remoteHist.range !== "1h") {
      expect(localHist.buckets.find((b) => b.ts === ts)?.cpuAvg).toBe(90);
      expect(remoteHist.buckets.find((b) => b.ts === ts)?.cpuAvg).toBe(10);
      expect(localHist.buckets.find((b) => b.ts === ts)?.memoryTotalBytes).toBe(16_000_000_000);
      expect(remoteHist.buckets.find((b) => b.ts === ts)?.memoryTotalBytes).toBe(8_000_000_000);
    }
  });

  it("evaluates host-cpu-history rules against the server's own hostId", async () => {
    const db = ctx.database.db;
    const remoteHostId = `pi-rule-${crypto.randomUUID().slice(0, 8)}`;
    const serverId = `srv-rule-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    await db.insert(hosts).values({
      id: remoteHostId,
      name: "Pi Rule Host",
      kind: "remote",
      status: "online",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(servers).values({
      id: serverId,
      hostId: remoteHostId,
      name: "Remote Survival",
      software: "paper",
      mcVersion: "1.21.4",
      javaMajor: 21,
      memoryMb: 2048,
      directory: path.join(root, "servers", serverId),
      port: 25577,
      installState: "installed",
      createdAt: now,
      updatedAt: now,
    });

    // Local host is saturated (95% CPU), remote host is idle (5% CPU).
    for (let i = 1; i <= 5; i++) {
      const t = Math.floor(now / MINUTE) * MINUTE - i * MINUTE + 1000;
      ctx.monitoring.recordHost(sample(t, 95, 14_000_000_000), LOCAL_HOST_ID);
      ctx.monitoring.recordHost(sample(t, 5, 2_000_000_000, 8_000_000_000), remoteHostId);
    }
    await ctx.monitoring.flush(true);

    const historyMet = (ctx.rules as unknown as {
      historyMet: (sid: string, hid: string, w: unknown, n: number) => Promise<boolean>;
    }).historyMet.bind(ctx.rules);

    const cond = { kind: "host-cpu-history", abovePercent: 80, sharePercent: 50, windowHours: 1 };
    expect(await historyMet(serverId, LOCAL_HOST_ID, cond, now)).toBe(true);
    expect(await historyMet(serverId, remoteHostId, cond, now)).toBe(false);
  });
});
