import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import formats from "ajv-formats";
import { parse } from "yaml";
import type { Blueprint, BlueprintSpec, Node, Workload } from "./orbit/contract.gen";

/**
 * Orbit's Service API for tests, held to the vendored contract from both sides: a request that breaks it is answered
 * with `invalid_request` and noted in `violations`, and so is an answer of this server that breaks it. It doesn't use
 * the client's own schema check, so the two can't be wrong in the same way.
 *
 * Only for tests: nothing in the product imports this file.
 */
type Schema = Record<string, unknown>;
interface Route { id: string; method: string; pattern: RegExp; names: string[]; scope: string | null; query: Map<string, { required: boolean; check: ValidateFunction }>; body: ValidateFunction | null; bodyRequired: boolean; answers: Map<string, ValidateFunction | null> }
interface Stored { workload: Workload; secrets: Map<string, string>; backups: { id: string; created_at: string; kind: string; bytes: number }[]; log: string[]; after: (() => void)[] }

const ajvOptions = { strict: false, allErrors: false, coerceTypes: false } as const;

function routes(file: string): { routes: Route[]; error: ValidateFunction } {
  const api = parse(fs.readFileSync(file, "utf8")) as { paths: Record<string, Record<string, Schema>>; components: Schema };
  const ajv = new Ajv2020(ajvOptions);
  // Query parameters arrive as text.
  const loose = new Ajv2020({ ...ajvOptions, coerceTypes: true });
  for (const a of [ajv, loose]) { formats.default(a); a.addSchema({ $id: "contract", ...api }); }
  const at = (a: Ajv2020, s: unknown) => a.compile(JSON.parse(JSON.stringify(s).replaceAll('"#/', '"contract#/')) as Schema);
  const resolve = (x: Schema): Schema => (typeof x?.$ref === "string" ? (x.$ref.slice(2).split("/").reduce<unknown>((o, k) => (o as Schema)[k], api) as Schema) : x);
  const json = (x: Schema) => (resolve(x).content as Record<string, { schema: Schema }> | undefined)?.["application/json"]?.schema;
  const out: Route[] = [];
  for (const [url, item] of Object.entries(api.paths)) for (const method of ["get", "post", "put", "delete"]) {
    const op = item[method];
    if (!op) continue;
    const parameters = [...((item.parameters ?? []) as unknown as Schema[]), ...((op.parameters ?? []) as Schema[])].map(resolve);
    const body = op.requestBody ? resolve(op.requestBody as Schema) : null;
    out.push({
      id: op.operationId as string, method: method.toUpperCase(), names: [...url.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!), pattern: new RegExp(`^${url.replace(/\{\w+\}/g, "([^/]+)")}$`), scope: (op["x-orbit-scope"] as string | null) ?? null,
      query: new Map(parameters.filter((p) => p.in === "query").map((p) => [p.name as string, { required: !!p.required, check: at(loose, { type: "object", properties: { v: p.schema } }) }])),
      body: body ? at(ajv, json(body)) : null, bodyRequired: !!body?.required,
      answers: new Map(Object.entries(op.responses as Record<string, Schema>).filter(([s]) => s !== "default").map(([s, r]) => { const schema = json(r); return [s, schema ? at(ajv, schema) : null]; })),
    });
  }
  return { routes: out, error: at(ajv, { $ref: "#/components/schemas/Error" }) };
}

const STATUS: Record<string, number> = { invalid_request: 400, confirmation_required: 400, unauthorized: 401, service_api_disabled: 403, account_disabled: 403, network_denied: 403, scope_denied: 403, access_denied: 403, not_found: 404, revision_mismatch: 412, rate_limited: 429, internal_error: 500, node_error: 502, node_timeout: 504 };
class Refusal extends Error { constructor(readonly code: string, message: string) { super(message); } }

export const ALL_SCOPES = ["nodes:read", "blueprints:read", "blueprints:propose", "workloads:read", "workloads:deploy", "workloads:operate", "workloads:delete", "secrets:write", "metrics:read", "logs:read", "events:read", "backups:read", "backups:write", "backups:restore", "backups:delete", "registries:manage"];

export class OrbitMock {
  /** Where one side broke the contract; a test expects this to stay empty. */
  violations: string[] = [];
  requests: { id: string; query: string; body: unknown }[] = [];
  credential = "chv_test-credential";
  scopes = [...ALL_SCOPES];
  quota = { workloads: 5, memory_mb: 8192, cpus: 8, pids: 8192, ports: 20, data_mb: 10_000, backups: 10 };
  nodes: Node[] = [
    { id: "dev_1", name: "attic", status: "ready", labels: [], architecture: "amd64", cpus: 8, memory_mb: 8192, memory_free_mb: 6144, disk_free_mb: 50_000, features: ["udp", "updates", "registries", "lifecycle"] },
    { id: "dev_2", name: "cellar", status: "offline", labels: [], features: [] },
  ];
  blueprints = new Map<string, Blueprint>();
  workloads = new Map<string, Stored>();
  registries = new Map<string, { host: string; username: string; password: string }>();
  /** Registries that show their images only to who has signed in on that node. */
  privateRegistries = new Set<string>();
  /** Digests that never become healthy. */
  broken = new Set<string>();
  /** The next answers of an operation: an error code, or "lost" for work that is done without an answer. */
  next = new Map<string, string[]>();
  /** How long the node takes for each step. */
  stepMs: number;
  approveAtOnce = false;
  private server: http.Server | null = null;
  private timers = new Set<NodeJS.Timeout>();
  private readonly api: ReturnType<typeof routes>;

  constructor(o: { stepMs?: number; contract?: string } = {}) {
    this.stepMs = o.stepMs ?? 10;
    this.api = routes(o.contract ?? fileURLToPath(new URL("../contract/orbit-service-v1.yaml", import.meta.url)));
  }

  async listen(port = 0): Promise<string> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(port, "127.0.0.1", r));
    return this.url;
  }
  get url() { return `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`; }
  async close() {
    for (const t of this.timers) clearTimeout(t);
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }

  // ---- what people do in Orbit's dashboard -----------------------------------------------------------

  decide(id: string, status: "approved" | "rejected" | "revoked", note?: string) { Object.assign(this.blueprints.get(id)!, { status, decided_at: new Date().toISOString(), ...(note ? { note } : {}) }); }
  approveAll() { for (const b of this.blueprints.values()) if (b.status === "pending") this.decide(b.id, "approved"); }
  get only() { return [...this.workloads.values()][0]!; }

  // ---- the node ---------------------------------------------------------------------------------------------

  private later(fn: () => void) { const t = setTimeout(() => { this.timers.delete(t); fn(); }, this.stepMs); this.timers.add(t); }
  private set(s: Stored, state: Workload["state"], message?: string) {
    s.workload.state = state;
    if (message) s.workload.message = message; else delete s.workload.message;
    s.workload.usage = ["running", "unhealthy"].includes(state) ? s.workload.containers.map((c) => ({ container: c.name, cpu_percent: 12.5, memory_bytes: 64 * 1024 ** 2, pids: 5, restarts: 0, network_bytes_per_second: 2048 })) : [];
    for (const e of s.workload.endpoints) { e.open = state === "running"; if (e.open) e.address = "attic.example.ts.net"; }
  }
  private isBroken(s: Stored) { return s.workload.containers.some((c) => [...this.broken].some((d) => c.image.endsWith(d))); }
  private up(s: Stored) {
    this.set(s, "pending");
    this.later(() => { this.set(s, "starting"); this.later(() => { if (this.isBroken(s)) return this.set(s, "failed", "It ended with code 1"); s.workload.started_at = new Date().toISOString(); s.log.push("ready"); this.set(s, "running"); }); });
  }
  private containers(b: BlueprintSpec): Workload["containers"] { return b.containers.map((c) => ({ name: c.name, image: c.image, ...(c.tag ? { tag: c.tag } : {}), resources: c.resources, root: c.root ?? false, restart: c.restart ?? "always" })); }
  private endpoints(b: BlueprintSpec): Workload["endpoints"] { return (b.endpoints ?? []).map((e) => ({ name: e.name, protocol: e.protocol ?? "tcp", port: e.port, web: e.web ?? false, open: false, reach: "tailnet" })); }
  private swap(s: Stored, to: Workload["containers"], blueprint: string | null) {
    const w = s.workload;
    const old = { containers: w.containers, blueprint_id: w.blueprint_id };
    w.update = { in_progress: true, ...(w.update.last ? { last: w.update.last } : {}) };
    this.set(s, "updating");
    this.later(() => {
      if (w.backup.has_data) { s.backups.push(this.backup("before_update")); w.backup.last_at = new Date().toISOString(); }
      w.containers = to;
      const bad = this.isBroken(s);
      if (bad) Object.assign(w, old);
      else { w.blueprint_id = blueprint; w.previous_versions = [{ id: Date.now(), until: new Date().toISOString(), images: Object.fromEntries(old.containers.map((c) => [c.name, c.image])) }, ...w.previous_versions].slice(0, 5); }
      w.update = { in_progress: false, last: { succeeded: !bad, at: new Date().toISOString(), ...(bad ? { message: "The new version ended with code 1" } : {}) } };
      this.set(s, "running");
    });
  }
  private backup(kind: string) { return { id: `bak_${crypto.randomBytes(6).toString("hex")}`, created_at: new Date().toISOString(), kind, bytes: 1234 }; }

  // ---- the API ------------------------------------------------------------------------------------------------

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const request = `req_${crypto.randomBytes(12).toString("hex")}`;
    const url = new URL(req.url!, "http://mock");
    const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "application/json", "orbit-request-id": request, ...headers }); res.end(body === null ? undefined : JSON.stringify(body)); };
    const refuse = (code: string, message: string) => {
      const body = { error: { code, message, request_id: request } };
      if (!this.api.error(body)) this.violations.push(`answer ${code} breaks the contract`);
      answer(STATUS[code] ?? 409, body, code === "rate_limited" ? { "retry-after": "1" } : {});
    };
    let text = "";
    for await (const d of req) text += d;
    const path = url.pathname.startsWith("/api/service/v1/") ? url.pathname.slice("/api/service/v1".length) : null;
    const route = path === null ? undefined : this.api.routes.find((r) => r.method === req.method && r.pattern.test(path));
    if (!route) { this.violations.push(`${req.method} ${url.pathname} isn't in the contract`); return refuse("not_found", "Not found"); }
    if (req.headers.authorization !== `Bearer ${this.credential}`) return refuse("unauthorized", "The credential is not valid");
    if (req.headers.origin) return refuse("invalid_request", "No browsers");
    if (route.scope && !this.scopes.includes(route.scope)) return refuse("scope_denied", `The scope ${route.scope} is missing`);
    for (const [name, value] of url.searchParams) {
      const p = route.query.get(name);
      if (!p || !p.check({ v: value })) this.violations.push(`${route.id}: query ${name}=${value}`);
    }
    for (const [name, p] of route.query) if (p.required && !url.searchParams.has(name)) this.violations.push(`${route.id}: query ${name} is missing`);
    let body: unknown;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    this.requests.push({ id: route.id, query: url.search, body });
    if (route.body ? (body !== undefined || route.bodyRequired) && !route.body(body) : body !== undefined) {
      const why = `${route.id}: ${route.body?.errors?.map((e) => `${e.instancePath} ${e.message}`).join(", ") ?? "no body expected"}`;
      this.violations.push(why);
      return refuse("invalid_request", why);
    }
    const params = Object.fromEntries(route.pattern.exec(path!)!.slice(1).map((v, i) => [route.names[i]!, decodeURIComponent(v)]));
    const planned = this.next.get(route.id)?.shift();
    if (planned && planned !== "lost") return refuse(planned, `Planned: ${planned}`);
    try {
      const [status, result] = this.act(route.id, params, url.searchParams, body, req.headers["if-match"]);
      const check = route.answers.get(String(status));
      if (check === undefined || (check && !check(result))) this.violations.push(`answer of ${route.id} (${status}): ${check?.errors?.map((e) => `${e.instancePath} ${e.message}`).join(", ") ?? "unknown status"}`);
      if (planned === "lost") return void res.destroy();
      answer(status, check ? result : null);
    } catch (err) {
      if (err instanceof Refusal) return refuse(err.code, err.message);
      this.violations.push(String((err as Error).stack));
      refuse("internal_error", "Mock failed");
    }
  }

  private find(id: string): Stored { const s = this.workloads.get(id); if (!s) throw new Refusal("not_found", "This workload does not exist"); return s; }
  private approved(id: string): Blueprint {
    const b = this.blueprints.get(id);
    if (!b) throw new Refusal("not_found", "This blueprint does not exist");
    if (b.status !== "approved") throw new Refusal("blueprint_not_approved", "The blueprint is not approved");
    return b;
  }
  private needSecrets(b: BlueprintSpec, given: Record<string, string>, have: Map<string, string>) {
    const names = new Set(b.containers.flatMap((c) => (c.secrets ?? []).map((x) => x.name)));
    for (const n of Object.keys(given)) if (!names.has(n)) throw new Refusal("invalid_request", `The blueprint has no secret ${n}`);
    for (const n of names) if (given[n] === undefined && !have.has(n)) throw new Refusal("invalid_request", `The secret ${n} is missing`);
  }

  private act(id: string, p: Record<string, string>, query: URLSearchParams, raw: unknown, ifMatch: string | undefined): [number, unknown] {
    const now = new Date().toISOString();
    const body = raw as never;
    const s = p.workload && id !== "restoreKeptWorkload" && id !== "deleteKeptWorkload" ? this.find(p.workload) : null!;
    const result = (x: Stored) => ({ workload: structuredClone(x.workload) });
    if (s && ifMatch !== undefined && ifMatch.replaceAll('"', "") !== String(s.workload.revision)) throw new Refusal("revision_mismatch", "The workload changed");
    const idle = () => { if (["updating", "backing_up", "restoring"].includes(s.workload.state)) throw new Refusal("busy", "Another change is not finished"); };
    const bump = () => { idle(); s.workload.revision++; };
    switch (id) {
      case "getService": {
        const all = [...this.workloads.values()].flatMap((x) => x.workload.containers);
        const sum = (f: (r: { memory_mb: number; cpus: number; pids: number }) => number) => all.reduce((n, c) => n + f(c.resources), 0);
        return [200, { api_version: "1.0.0", orbit_version: "0.18.0", account: { id: "acc_1", name: "CraftPanel", scopes: this.scopes, credential_expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString() }, quota: this.quota, usage: { workloads: this.workloads.size, memory_mb: sum((r) => r.memory_mb), cpus: sum((r) => r.cpus), pids: sum((r) => r.pids), ports: 0, data_mb: 0 } }];
      }
      case "listNodes": return [200, { nodes: this.nodes }];
      case "findPlacements": {
        const spec = this.blueprints.get((body as { blueprint_id: string }).blueprint_id)?.spec;
        if (!spec) throw new Refusal("not_found", "This blueprint does not exist");
        const hidden = (n: Node) => spec.containers.map((c) => c.image.split("/")[0]!).find((h) => this.privateRegistries.has(h) && !this.registries.has(`${n.id}/${h}`));
        const reason = (n: Node) => (n.status !== "ready" ? "The node is offline" : hidden(n) ? `${hidden(n)}: The image was not found` : null);
        const best = this.nodes.find((n) => !reason(n));
        return [200, { placements: this.nodes.map((n) => ({ node_id: n.id, node_name: n.name, fits: !reason(n), recommended: n === best, ...(reason(n) ? { reason: reason(n) } : {}) })) }];
      }
      case "listBlueprints": return [200, { blueprints: [...this.blueprints.values()], next_cursor: null }];
      case "proposeBlueprint": {
        const spec = body as BlueprintSpec;
        const same = [...this.blueprints.values()].find((b) => b.spec.name === spec.name && b.spec.version === spec.version);
        if (same && JSON.stringify(same.spec) !== JSON.stringify(spec)) throw new Refusal("already_exists", "This version exists with other content");
        if (same) return [200, { blueprint: same }];
        const b: Blueprint = { id: `bp_${crypto.randomBytes(12).toString("hex")}`, status: this.approveAtOnce ? "approved" : "pending", created_at: now, spec };
        this.blueprints.set(b.id, b);
        return [201, { blueprint: b }];
      }
      case "getBlueprint": { const b = this.blueprints.get(p.blueprint!); if (!b) throw new Refusal("not_found", "This blueprint does not exist"); return [200, { blueprint: b }]; }
      case "withdrawBlueprint": {
        if (!this.blueprints.has(p.blueprint!)) throw new Refusal("not_found", "This blueprint does not exist");
        if ([...this.workloads.values()].some((x) => x.workload.blueprint_id === p.blueprint)) throw new Refusal("conflict", "A workload uses it");
        this.blueprints.delete(p.blueprint!);
        return [204, null];
      }
      case "listWorkloads": {
        // Small pages, so that a client that forgets about them is found out.
        const all = [...this.workloads.values()].filter((x) => (!query.get("reference") || x.workload.reference === query.get("reference")) && (!query.get("node_id") || x.workload.node_id === query.get("node_id")));
        const from = Number(query.get("cursor") ?? 0);
        return [200, { workloads: all.slice(from, from + 2).map((x) => structuredClone(x.workload)), next_cursor: from + 2 < all.length ? String(from + 2) : null }];
      }
      case "deployWorkload": {
        const d = body as { reference: string; name: string; blueprint_id: string; placement?: { node_id?: string }; secrets?: Record<string, string> };
        const existing = [...this.workloads.values()].find((x) => x.workload.reference === d.reference);
        if (existing) { if (existing.workload.blueprint_id !== d.blueprint_id) throw new Refusal("already_exists", "This reference has another blueprint"); return [200, result(existing)]; }
        const b = this.approved(d.blueprint_id);
        this.needSecrets(b.spec, d.secrets ?? {}, new Map());
        if (this.workloads.size >= this.quota.workloads) throw new Refusal("quota_exceeded", `The quota of this account allows ${this.quota.workloads} workloads`);
        const node = d.placement?.node_id ? this.nodes.find((n) => n.id === d.placement!.node_id) : this.nodes.find((n) => n.status === "ready");
        if (!node) throw new Refusal("not_found", "This node does not exist");
        if (node.status === "offline") throw new Refusal("node_offline", `${node.name} is offline`);
        const x: Stored = {
          secrets: new Map(Object.entries(d.secrets ?? {})), backups: [], log: ["starting"], after: [],
          workload: { id: `wl_${crypto.randomBytes(8).toString("hex")}`, reference: d.reference, name: d.name, node_id: node.id, blueprint_id: b.id, revision: 1, desired_state: "running", state: "pending", created_at: now, containers: this.containers(b.spec), endpoints: this.endpoints(b.spec), backup: { has_data: b.spec.containers.some((c) => c.volumes?.length), hour: 4 }, update: { in_progress: false }, previous_versions: [], usage: [] },
        };
        this.workloads.set(x.workload.id, x);
        this.up(x);
        return [202, result(x)];
      }
      case "getWorkload": return [200, result(s)];
      case "changeWorkload": {
        const c = body as { blueprint_id: string; secrets?: Record<string, string> };
        const b = this.approved(c.blueprint_id);
        this.needSecrets(b.spec, c.secrets ?? {}, s.secrets);
        bump();
        for (const [k, v] of Object.entries(c.secrets ?? {})) s.secrets.set(k, v);
        Object.assign(s.workload, { blueprint_id: b.id, containers: this.containers(b.spec), endpoints: this.endpoints(b.spec), desired_state: "running" });
        this.up(s);
        return [202, result(s)];
      }
      case "removeWorkload": bump(); s.workload.desired_state = "removed"; this.set(s, "stopping"); this.later(() => this.workloads.delete(s.workload.id)); return [202, result(s)];
      case "replaceSecrets": bump(); for (const [k, v] of Object.entries((body as { secrets: Record<string, string> }).secrets)) { if (!s.secrets.has(k)) throw new Refusal("invalid_request", `The workload has no secret ${k}`); s.secrets.set(k, v); } this.up(s); return [202, result(s)];
      case "startWorkload": if (s.workload.state === "running") throw new Refusal("no_change", "It runs already"); bump(); s.workload.desired_state = "running"; this.up(s); return [202, result(s)];
      case "stopWorkload": bump(); s.workload.desired_state = "stopped"; this.set(s, "stopping"); this.later(() => this.set(s, "stopped")); return [202, result(s)];
      case "restartWorkload": if (s.workload.desired_state !== "running") throw new Refusal("not_running", "It does not run"); bump(); this.up(s); return [202, result(s)];
      case "updateWorkload": {
        const b = this.approved((body as { blueprint_id: string }).blueprint_id);
        if (s.workload.state !== "running") throw new Refusal("not_running", "It does not run");
        const old = this.blueprints.get(s.workload.blueprint_id ?? "")?.spec;
        const shape = (x: BlueprintSpec | undefined) => JSON.stringify(x?.containers.map((c) => ({ ...c, image: "", tag: "" })));
        if (shape(old) !== shape(b.spec)) throw new Refusal("not_an_update", "More than the images changed");
        if (s.workload.blueprint_id === b.id) throw new Refusal("no_change", "It runs already");
        bump(); this.swap(s, this.containers(b.spec), b.id);
        return [202, result(s)];
      }
      case "rollbackWorkload": {
        const v = s.workload.previous_versions.find((x) => x.id === (body as { version_id: number }).version_id);
        if (!v) throw new Refusal("not_found", "This version does not exist");
        const b = [...this.blueprints.values()].find((x) => x.status === "approved" && x.spec.containers.every((c) => v.images[c.name] === c.image));
        if (!b) throw new Refusal("blueprint_not_approved", "These images are in no approved blueprint");
        bump(); this.swap(s, s.workload.containers.map((c) => ({ ...c, image: v.images[c.name]! })), b.id);
        return [202, result(s)];
      }
      case "getMetrics": return [200, { range: query.get("range") ?? "1h", bucket_seconds: 60, from: now, to: now, points: [{ at: now, cpu_percent_avg: 10, cpu_percent_max: 20, memory_bytes_avg: 1000, memory_bytes_max: 2000, network_bytes_per_second: 30 }] }];
      case "getLogs": { const from = Number(query.get("after") ?? 0); return [200, { lines: s.log.slice(from), cursor: String(s.log.length) }]; }
      case "listBackups": return [200, { backups: s.backups }];
      case "createBackup": idle(); if (!s.workload.backup.has_data) throw new Refusal("conflict", "There is nothing to back up"); this.set(s, "backing_up"); this.later(() => { s.backups.push(this.backup("manual")); s.workload.backup.last_at = new Date().toISOString(); this.set(s, "running"); }); return [202, null];
      case "restoreBackup": case "deleteBackup": {
        if (!s.backups.some((b) => b.id === p.backup)) throw new Refusal("not_found", "This backup does not exist");
        if (id === "deleteBackup") { s.backups = s.backups.filter((b) => b.id !== p.backup); return [202, null]; }
        idle(); this.set(s, "restoring");
        this.later(() => { s.backups.push(this.backup("before_restore")); this.set(s, "running"); });
        return [202, null];
      }
      case "saveRegistry": this.registries.set(`${p.node}/${p.host}`, { host: p.host!, ...(body as { username: string; password: string }) }); return [204, null];
      default: throw new Refusal("internal_error", `The mock has no ${id}`);
    }
  }
}
