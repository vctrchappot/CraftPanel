import type { ApplicationDefinition } from "@craftpanel/shared";
import { WorkloadError } from "../errors";
import type { ConnectionSettings, PlatformInfo, PlatformNode, Proposal, ProviderType, RemoteWorkload, UsageHistory, WorkloadBackup, WorkloadFeature, WorkloadLogLine, WorkloadProvider, WorkloadSpec } from "../provider";
import { OrbitClient, OrbitError } from "./client";
import type { Blueprint, Workload } from "./contract.gen";
import { blueprintOf, check, plainName, workloadOf } from "./translate";

export { CONTRACT_SHA256, CONTRACT_VERSION } from "./contract.gen";
export { OrbitError } from "./client";

/** Each feature needs all of its scopes. */
const SCOPES: [WorkloadFeature, string[]][] = [
  ["deploy", ["blueprints:propose", "blueprints:read", "workloads:deploy"]], ["control", ["workloads:operate"]], ["remove", ["workloads:delete"]], ["nodes", ["nodes:read"]], ["secrets", ["secrets:write"]],
  ["logs", ["logs:read"]], ["metrics", ["metrics:read"]], ["backups", ["backups:read"]], ["backup-create", ["backups:read", "backups:write"]], ["backup-restore", ["backups:read", "backups:restore"]], ["backup-delete", ["backups:read", "backups:delete"]],
  ["update", ["blueprints:propose", "blueprints:read", "workloads:deploy"]], ["rollback", ["workloads:deploy"]], ["registries", ["registries:manage", "nodes:read"]],
];
const KIND: Record<string, string> = { daily: "Daily", manual: "On request", before_restore: "Before restore", before_update: "Before update", copied: "Copied" };
const NODE_SECONDS = 60_000;

const proposalOf = (b: Blueprint): Proposal => ({ id: b.id, state: b.status === "approved" ? "approved" : b.status === "pending" ? "waiting" : "refused", note: b.note ?? null });
const secretsFor = (secrets: Record<string, string>) => Object.fromEntries(Object.entries(secrets).map(([name, value]) => [plainName(name), value]));

/** Runs applications on the devices of an Orbit installation, through its Service API only. */
export class OrbitProvider implements WorkloadProvider {
  private readonly api: OrbitClient;

  constructor(settings: ConnectionSettings) { this.api = new OrbitClient(settings); }

  async discover(signal?: AbortSignal): Promise<PlatformInfo> {
    const s = await this.api.call("getService", { ...(signal ? { signal } : {}) });
    if (!/^1\./.test(s.api_version)) throw new WorkloadError("unsupported", `This Orbit speaks version ${s.api_version} of the Service API, which CraftPanel doesn't know`, { hint: "Update CraftPanel." });
    const scopes = new Set<string>(s.account.scopes);
    if (!scopes.has("workloads:read")) throw new WorkloadError("denied", "The service account may not read its workloads", { hint: "An administrator of Orbit has to give it the scope workloads:read." });
    return {
      version: s.orbit_version, apiVersion: s.api_version,
      features: new Set<WorkloadFeature>(["approval", ...SCOPES.filter(([, needs]) => needs.every((n) => scopes.has(n))).map(([f]) => f)]),
      quota: {
        workloads: { used: s.usage.workloads, limit: s.quota.workloads }, memoryBytes: { used: s.usage.memory_mb * 1024 ** 2, limit: s.quota.memory_mb * 1024 ** 2 }, cpuPercent: { used: s.usage.cpus * 100, limit: s.quota.cpus * 100 },
      },
      credentialExpiresAt: Date.parse(s.account.credential_expires_at) || null,
    };
  }

  async list(signal?: AbortSignal): Promise<RemoteWorkload[]> {
    const out: Workload[] = [];
    let cursor: string | null = null;
    do {
      const page: { workloads: Workload[]; next_cursor: string | null } = await this.api.call("listWorkloads", { query: { limit: 200, cursor: cursor ?? undefined }, ...(signal ? { signal } : {}) });
      out.push(...page.workloads);
      cursor = page.next_cursor;
    } while (cursor && out.length < 10_000);
    return out.filter((w) => w.state !== "removed").map(workloadOf);
  }

  async get(id: string, signal?: AbortSignal): Promise<RemoteWorkload | null> {
    try {
      const { workload } = await this.api.call("getWorkload", { params: { workload: id }, ...(signal ? { signal } : {}) });
      return workload.state === "removed" ? null : workloadOf(workload);
    } catch (err) { if (err instanceof OrbitError && err.kind === "not_found") return null; throw err; }
  }

  async nodes(signal?: AbortSignal): Promise<PlatformNode[]> {
    return (await this.api.call("listNodes", { ...(signal ? { signal } : {}) })).nodes.map((n) => ({
      id: n.id, name: n.name, online: n.status !== "offline", architecture: n.architecture ?? null, memoryFreeBytes: n.memory_free_mb === undefined ? null : n.memory_free_mb * 1024 ** 2,
      problem: n.status === "ready" ? null : (n.message ?? (n.status === "offline" ? "Offline" : "Not ready")),
    }));
  }

  // ---- proposals: Orbit's blueprints ---------------------------------------------------------------

  check(definition: ApplicationDefinition) { return check(definition); }

  async propose(spec: WorkloadSpec): Promise<Proposal> {
    return proposalOf((await this.api.call("proposeBlueprint", { body: blueprintOf(spec) })).blueprint);
  }

  async proposal(id: string): Promise<Proposal | null> {
    try { return proposalOf((await this.api.call("getBlueprint", { params: { blueprint: id } })).blueprint); }
    catch (err) { if (err instanceof OrbitError && err.kind === "not_found") return null; throw err; }
  }

  async withdraw(id: string) { await this.gone(() => this.api.call("withdrawBlueprint", { params: { blueprint: id }, query: { confirm: true } })); }

  async bestNode(proposalId: string): Promise<string> {
    // Orbit asks the registry on the way and may take half a minute.
    const { placements } = await this.api.call("findPlacements", { body: { blueprint_id: proposalId }, timeoutMs: 45_000 });
    const best = placements.find((p) => p.recommended && p.fits) ?? placements.find((p) => p.fits);
    if (best) return best.node_id;
    throw new WorkloadError("quota", "No node of Orbit fits this application", { hint: placements.map((p) => `${p.node_name}: ${p.reason ?? "doesn't fit"}`).join(". ") || "The service account has no nodes." });
  }

  // ---- changes -----------------------------------------------------------------------------------------

  /** An answer that never came doesn't mean that nothing happened: the workload tells (contract, "Error"). */
  private async change(w: RemoteWorkload, fn: () => Promise<{ workload: Workload }>): Promise<RemoteWorkload> {
    try { return workloadOf((await fn()).workload); }
    catch (err) {
      if (err instanceof OrbitError && err.code === "no_change") return (await this.get(w.id)) ?? w;
      if (!(err instanceof WorkloadError) || err.kind !== "unavailable" || (err instanceof OrbitError && err.code === "node_offline")) throw err;
      const now = await this.get(w.id).catch(() => null);
      if (now && now.revision > w.revision) return now;
      throw err;
    }
  }

  private async gone(fn: () => Promise<unknown>) {
    try { await fn(); } catch (err) { if (!(err instanceof OrbitError && err.kind === "not_found")) throw err; }
  }

  async create(o: { reference: string; name: string; proposalId: string; nodeId: string | null; secrets: Record<string, string> }): Promise<RemoteWorkload> {
    const body = { reference: o.reference, name: o.name.replace(/["'`%$\\]/g, " ").trim() || "Application", blueprint_id: o.proposalId, ...(o.nodeId ? { placement: { node_id: o.nodeId } } : {}), secrets: secretsFor(o.secrets) };
    // The reference makes repeating safe, so a lost answer is simply asked for again.
    const send = () => this.api.call("deployWorkload", { body, timeoutMs: NODE_SECONDS });
    try { return workloadOf((await send()).workload); }
    catch (err) {
      if (!(err instanceof WorkloadError) || err.kind !== "unavailable" || (err instanceof OrbitError && err.code === "node_offline")) throw err;
      return workloadOf((await send()).workload);
    }
  }

  configure(w: RemoteWorkload, o: { proposalId: string; secrets: Record<string, string> }) {
    return this.change(w, () => this.api.call("changeWorkload", { params: { workload: w.id }, ifMatch: w.revision, body: { blueprint_id: o.proposalId, secrets: secretsFor(o.secrets), confirm: true }, timeoutMs: NODE_SECONDS }));
  }

  setSecrets(w: RemoteWorkload, secrets: Record<string, string>) {
    return this.change(w, () => this.api.call("replaceSecrets", { params: { workload: w.id }, ifMatch: w.revision, body: { secrets: secretsFor(secrets), confirm: true }, timeoutMs: NODE_SECONDS }));
  }

  update(w: RemoteWorkload, proposalId: string) {
    return this.change(w, () => this.api.call("updateWorkload", { params: { workload: w.id }, ifMatch: w.revision, body: { blueprint_id: proposalId, confirm: true }, timeoutMs: NODE_SECONDS }));
  }

  rollback(w: RemoteWorkload, versionId: string) {
    return this.change(w, () => this.api.call("rollbackWorkload", { params: { workload: w.id }, ifMatch: w.revision, body: { version_id: Number(versionId), confirm: true }, timeoutMs: NODE_SECONDS }));
  }

  control(w: RemoteWorkload, action: "start" | "stop" | "restart") {
    // Without If-Match: stopping is meant whatever else changed.
    const params = { workload: w.id };
    return this.change(w, () => (action === "start" ? this.api.call("startWorkload", { params, timeoutMs: NODE_SECONDS })
      : this.api.call(action === "stop" ? "stopWorkload" : "restartWorkload", { params, body: { confirm: true }, timeoutMs: NODE_SECONDS })));
  }

  async remove(w: RemoteWorkload) {
    await this.gone(() => this.api.call("removeWorkload", { params: { workload: w.id }, query: { confirm: true, delete_data: true }, timeoutMs: NODE_SECONDS }));
  }

  // ---- watching --------------------------------------------------------------------------------------------

  async followLogs(id: string, services: string[], on: (line: WorkloadLogLine) => void, signal: AbortSignal): Promise<void> {
    await Promise.all(services.map(async (service) => {
      let after: string | undefined;
      while (!signal.aborted) {
        // Orbit waits up to 12 seconds for a new line.
        const asked = Date.now();
        const { lines, cursor } = await this.api.call("getLogs", { params: { workload: id }, query: { container: service, after }, signal, timeoutMs: 30_000 });
        const ts = Date.now();
        for (const text of lines) on({ ts, service, stream: "stdout", text });
        // This node can't follow a log: asking again would repeat the same lines.
        if (!cursor) return void (await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true }))));
        after = cursor;
        if (!lines.length && Date.now() - asked < 1000) await new Promise((r) => setTimeout(r, 1000));
      }
    }));
  }

  async history(id: string, range: "1h" | "24h" | "7d"): Promise<UsageHistory> {
    const m = await this.api.call("getMetrics", { params: { workload: id }, query: { range } });
    return { resolutionMs: m.bucket_seconds * 1000, points: m.points.map((p) => ({ ts: Date.parse(p.at), cpuAvg: p.cpu_percent_avg, cpuMax: p.cpu_percent_max, memoryAvg: p.memory_bytes_avg, memoryMax: p.memory_bytes_max, networkPerSecond: p.network_bytes_per_second })) };
  }

  // ---- backups ------------------------------------------------------------------------------------------------

  async backups(id: string): Promise<WorkloadBackup[]> {
    return (await this.api.call("listBackups", { params: { workload: id }, timeoutMs: 30_000 })).backups.map((b) => ({ id: b.id, createdAt: Date.parse(b.created_at), sizeBytes: b.bytes, reason: KIND[b.kind] ?? b.kind })).sort((a, b) => b.createdAt - a.createdAt);
  }
  async createBackup(id: string) { await this.api.call("createBackup", { params: { workload: id }, body: { confirm: true }, timeoutMs: NODE_SECONDS }); }
  async restoreBackup(id: string, backup: string) { await this.api.call("restoreBackup", { params: { workload: id, backup }, body: { confirm: true }, timeoutMs: NODE_SECONDS }); }
  async deleteBackup(id: string, backup: string) { await this.gone(() => this.api.call("deleteBackup", { params: { workload: id, backup }, query: { confirm: true }, timeoutMs: NODE_SECONDS })); }

  async saveRegistry(node: string, { host, username, password }: { host: string; username: string; password: string }) {
    await this.api.call("saveRegistry", { params: { node, host }, body: { username, password }, timeoutMs: NODE_SECONDS });
  }
}

export const ORBIT: ProviderType = { kind: "orbit", name: "Orbit", connect: (settings) => new OrbitProvider(settings) };
