import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applicationDefinitionSchema, BLUEPRINTS, fromBlueprint, type ApplicationDefinitionInput } from "@craftpanel/shared";
import { endpointName, ORBIT, type RemoteWorkload, type WorkloadError, type WorkloadProvider } from "../src/index";
import { blueprintOf, check, plainName } from "../src/orbit/translate";
import { ALL_SCOPES, OrbitMock } from "../src/testing";
// @ts-expect-error plain JavaScript module
import { files, generate } from "../../../scripts/orbit-contract.mjs";

const DIGEST = (c: string) => `sha256:${c.repeat(64)}`;
const define = (...services: (Partial<ApplicationDefinitionInput["services"][number]> & { name?: string })[]) => applicationDefinitionSchema.parse({ services: services.map((s) => ({ name: "app", image: "demo:1", ...s })) });
const spec = (d = define({ env: { TOKEN: "${API_TOKEN}", MODE: "fast" }, volumes: [{ name: "data", path: "/data" }], ports: [{ container: 80, host: 8081, exposure: "network", web: true, label: "Page" }, { container: 9000, protocol: "udp", host: 9000, exposure: "network" }] }), c = "a", user: string | null = "1000") =>
  ({ name: "Demo", definition: d, images: Object.fromEntries(d.services.map((s) => [s.image, { pinned: `docker.io/library/demo@${DIGEST(c)}`, user }])) });
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error("should have failed"); }, (e: WorkloadError) => e);

describe("the contract", () => {
  it("is what the generated code was made from", () => {
    expect(fs.readFileSync(files.target, "utf8")).toBe(generate(fs.readFileSync(files.contract, "utf8")));
  });
});

describe("translating a definition", () => {
  it("makes the same blueprint from the same content, and another one from other content", () => {
    expect(blueprintOf(spec())).toEqual(blueprintOf(spec()));
    expect(blueprintOf(spec(undefined, "b")).version).not.toBe(blueprintOf(spec()).version);
    expect(blueprintOf(spec())).toMatchObject({
      name: "Demo", version: expect.stringMatching(/^1-[0-9a-f]{12}$/),
      containers: [{ image: `docker.io/library/demo@${DIGEST("a")}`, tag: "1", env: { MODE: "fast" }, secrets: [{ env: "TOKEN", name: "apitoken" }], writable: true, resources: { memory_mb: 512, cpus: 1, pids: 512 }, volumes: [{ name: "data", path: "/data" }] }],
      endpoints: [{ name: "Page 80/tcp", port: 8081, web: true }, { name: "app 9000/udp", protocol: "udp", port: 9000, web: false }],
    });
  });
  it("asks for root openly when the image runs as root", () => {
    expect(blueprintOf(spec(undefined, "a", null)).containers[0]!.root).toBe(true);
    expect(blueprintOf(spec(undefined, "a", "0:0")).containers[0]!.root).toBe(true);
    expect(blueprintOf(spec(undefined, "a", "1000")).containers[0]).not.toHaveProperty("root");
    expect(blueprintOf(spec(define({ user: "999" }), "a", null)).containers[0]).toMatchObject({ user: 999 });
  });
  it("starts services after those they need", () => {
    expect(blueprintOf(spec(define({ name: "web", dependsOn: [{ service: "db" }] }, { name: "db", image: "db:1" }))).containers.map((c) => c.name)).toEqual(["db", "web"]);
  });
  it("keeps long names of volumes and secrets apart and stable", () => {
    expect(plainName("DB_PASSWORD")).toBe("dbpassword");
    expect(plainName("a_very_long_name_of_a_secret_1")).toMatch(/^[a-z0-9]{20}$/);
    expect(plainName("a_very_long_name_of_a_secret_1")).not.toBe(plainName("a_very_long_name_of_a_secret_2"));
    expect(check(define({ volumes: [{ name: "a-b", path: "/a" }, { name: "ab", path: "/b" }] }))[0]!.message).toMatch(/same name/);
  });
  it("names what Orbit can't do instead of leaving it out", () => {
    const cases: [Partial<ApplicationDefinitionInput["services"][number]>, RegExp][] = [
      [{ entrypoint: ["sh"] }, /entrypoint/], [{ hostFolders: [{ source: "/srv/x", path: "/x" }] }, /Folders of a computer/], [{ tmpfs: ["/tmp"] }, /temporary folders/], [{ capAdd: ["SYS_NICE"] }, /capabilities/], [{ capDrop: ["ALL"] }, /capabilities/],
      [{ shmMb: 64 }, /shared memory/], [{ init: true }, /init/], [{ memoryMb: 0 }, /limit/], [{ user: "www-data" }, /number/], [{ command: ["sh", "-c", "a; b"] }, /command/], [{ env: { URL: "x:${PW}@y" } }, /mixes/], [{ env: { A: "it's" } }, /refuses/],
      [{ secretFiles: [{ secret: "PW", file: "pw" }] }, /files/], [{ healthcheck: { test: ["CMD-SHELL", "a || exit 1"] } }, /shell/], [{ volumes: [{ name: "d", path: "/d", readOnly: true }] }, /read-only/], [{ workingDir: "/app" }, /working folder/],
      [{ stopGraceSeconds: 600 }, /stop_seconds/], [{ memoryMb: 2_000_000 }, /memory_mb/],
    ];
    for (const [service, message] of cases) expect(check(define(service))[0]?.message, JSON.stringify(service)).toMatch(message);
    expect(check(spec().definition)).toEqual([]);
  });
  it("knows which templates run there", () => {
    const result = Object.fromEntries(BLUEPRINTS.map((b) => [b.id, check(applicationDefinitionSchema.parse(fromBlueprint(b, {}, true).definition)).length === 0]));
    expect(result).toEqual({ mariadb: true, postgres: true, redis: false, "uptime-kuma": true, luanti: false });
    const pg = applicationDefinitionSchema.parse(fromBlueprint(BLUEPRINTS.find((b) => b.id === "postgres")!, {}, true).definition);
    // The password file becomes the variable that the image reads it into.
    expect(blueprintOf(spec(pg)).containers[0]).toMatchObject({ secrets: [{ env: "POSTGRES_PASSWORD", name: "dbpassword" }], env: { POSTGRES_DB: "minecraft", POSTGRES_USER: "minecraft" } });
  });
});

describe("Orbit's Service API", () => {
  let mock: OrbitMock;
  let orbit: WorkloadProvider;
  const until = async (id: string, ok: (w: RemoteWorkload) => boolean) => { let w!: RemoteWorkload; await expect.poll(async () => { w = (await orbit.get(id))!; return ok(w); }, { timeout: 5000, interval: 5 }).toBe(true); return w; };
  const deployed = async (o: Partial<Parameters<WorkloadProvider["create"]>[0]> = {}) => {
    const p = await orbit.propose(spec());
    mock.approveAll();
    return until((await orbit.create({ reference: "craftpanel/1", name: "Demo", proposalId: p.id, nodeId: null, secrets: { API_TOKEN: "s3cret" }, ...o })).id, (w) => w.phase === "running");
  };

  beforeEach(async () => { mock = new OrbitMock({ stepMs: 5 }); orbit = ORBIT.connect({ url: await mock.listen(), credential: mock.credential, ca: null }); });
  afterEach(async () => { await mock.close(); expect(mock.violations).toEqual([]); });

  it("offers what the scopes of the credential allow", async () => {
    expect([...(await orbit.discover()).features].sort()).toEqual(["approval", "backup-create", "backup-delete", "backup-restore", "backups", "control", "deploy", "logs", "metrics", "nodes", "registries", "remove", "rollback", "secrets", "update"]);
    expect((await orbit.discover()).quota.memoryBytes).toEqual({ used: 0, limit: 8192 * 1024 ** 2 });
    mock.scopes = ["workloads:read", "logs:read", "blueprints:propose"];
    expect([...(await orbit.discover()).features].sort()).toEqual(["approval", "logs"]);
    mock.scopes = ALL_SCOPES.filter((s) => s !== "workloads:read");
    expect(await caught(orbit.discover())).toMatchObject({ kind: "denied" });
  });

  it("runs nothing before an administrator approved it", async () => {
    const p = await orbit.propose(spec());
    expect(p.state).toBe("waiting");
    expect(await orbit.propose(spec())).toEqual(p);
    const o = { reference: "craftpanel/1", name: "Demo", proposalId: p.id, nodeId: null, secrets: { API_TOKEN: "s3cret" } };
    expect(await caught(orbit.create(o))).toMatchObject({ kind: "denied", code: "blueprint_not_approved" });
    mock.decide(p.id, "rejected", "Not here");
    expect(await orbit.proposal(p.id)).toMatchObject({ state: "refused", note: "Not here" });
    await orbit.withdraw(p.id);
    expect(await orbit.proposal(p.id)).toBeNull();
    await orbit.withdraw(p.id);
  });

  it("deploys, tells addresses, and hands secrets over once", async () => {
    const w = await deployed();
    expect(w).toMatchObject({ reference: "craftpanel/1", nodeId: "dev_1", wanted: "running", services: [{ name: "app", state: "running" }], usage: { memoryBytes: 64 * 1024 ** 2 } });
    expect(w.endpoints).toEqual([
      { name: endpointName("app", { label: "Page", container: 80, protocol: "tcp" }), protocol: "tcp", host: "attic.example.ts.net", port: 8081, url: "https://attic.example.ts.net:8081/", open: true, message: null, scope: "private" },
      { name: endpointName("app", { label: "", container: 9000, protocol: "udp" }), protocol: "udp", host: "attic.example.ts.net", port: 9000, url: null, open: true, message: null, scope: "private" },
    ]);
    expect(mock.only.secrets.get("apitoken")).toBe("s3cret");
    expect(JSON.stringify(w)).not.toContain("s3cret");
  });

  it("doesn't deploy twice when the answer is lost", async () => {
    mock.next.set("deployWorkload", ["lost"]);
    await deployed();
    expect(mock.workloads.size).toBe(1);
  });

  it("notices that a change went through although its answer was lost", async () => {
    const w = await deployed();
    mock.next.set("stopWorkload", ["lost"]);
    expect(await orbit.control(w, "stop")).toMatchObject({ wanted: "stopped" });
    mock.next.set("startWorkload", ["node_timeout"]);
    expect(await caught(orbit.control(await until(w.id, (x) => x.phase === "stopped"), "start"))).toMatchObject({ kind: "unavailable", retryable: true });
  });

  it("never overwrites a change that it hasn't seen", async () => {
    const w = await deployed();
    await orbit.control(w, "restart");
    await until(w.id, (x) => x.phase === "running");
    expect(await caught(orbit.setSecrets(w, { API_TOKEN: "new" }))).toMatchObject({ kind: "conflict", code: "revision_mismatch" });
    expect(mock.only.secrets.get("apitoken")).toBe("s3cret");
  });

  it("updates, undoes what doesn't work, and goes back", async () => {
    const w = await deployed();
    const p = await orbit.propose(spec(undefined, "b"));
    mock.approveAll();
    await orbit.update(w, p.id);
    const updated = await until(w.id, (x) => !x.update.running && x.proposalId === p.id);
    expect(updated.update.last?.succeeded).toBe(true);
    mock.broken.add(DIGEST("c"));
    const bad = await orbit.propose(spec(undefined, "c"));
    mock.approveAll();
    await orbit.update(updated, bad.id);
    const undone = await until(w.id, (x) => !x.update.running && x.update.last?.succeeded === false);
    expect(undone).toMatchObject({ phase: "running", proposalId: p.id, images: { app: `docker.io/library/demo@${DIGEST("b")}` } });
    await orbit.rollback(undone, undone.versions[0]!.id);
    await until(w.id, (x) => !x.update.running && x.images.app!.endsWith(DIGEST("a")));
    const other = await orbit.propose(spec(define({ env: { MODE: "slow" } }), "d"));
    mock.approveAll();
    expect(await caught(orbit.update((await orbit.get(w.id))!, other.id))).toMatchObject({ code: "not_an_update" });
  });

  it("makes, restores and deletes backups, follows logs and reads the history", async () => {
    const w = await deployed();
    await orbit.createBackup(w.id);
    await until(w.id, (x) => x.backup.lastAt !== null && x.phase === "running");
    const [b] = await orbit.backups(w.id);
    expect(b).toMatchObject({ reason: "On request", sizeBytes: 1234 });
    await orbit.restoreBackup(w.id, b!.id);
    await until(w.id, (x) => x.phase === "running");
    expect((await orbit.backups(w.id)).map((x) => x.reason).sort()).toEqual(["Before restore", "On request"]);
    await orbit.deleteBackup(w.id, b!.id);
    expect(await orbit.backups(w.id)).toHaveLength(1);
    const stop = new AbortController();
    const lines: string[] = [];
    const following = orbit.followLogs(w.id, ["app"], (l) => { lines.push(l.text); if (l.text === "later") stop.abort(); }, stop.signal).catch(() => undefined);
    await expect.poll(() => lines.length).toBeGreaterThan(1);
    mock.only.log.push("later");
    await following;
    expect(lines).toEqual(["starting", "ready", "later"]);
    expect(await orbit.history(w.id, "24h")).toMatchObject({ resolutionMs: 60_000, points: [{ cpuAvg: 10, networkPerSecond: 30 }] });
  });

  it("reads all pages, and removes for good", async () => {
    const p = await orbit.propose(spec());
    mock.approveAll();
    for (const n of [1, 2, 3, 4, 5]) await orbit.create({ reference: `craftpanel/${n}`, name: "Demo", proposalId: p.id, nodeId: null, secrets: { API_TOKEN: "x" } });
    const all = await orbit.list();
    expect(all).toHaveLength(5);
    expect(await caught(orbit.create({ reference: "craftpanel/6", name: "Demo", proposalId: p.id, nodeId: null, secrets: { API_TOKEN: "x" } }))).toMatchObject({ kind: "quota" });
    await orbit.remove(all[0]!);
    await expect.poll(() => orbit.get(all[0]!.id)).toBeNull();
    expect(mock.requests.find((r) => r.id === "removeWorkload")!.query).toBe("?confirm=true&delete_data=true");
    await orbit.remove(all[0]!);
  });

  it("chooses a node that fits and leaves the sign-in for a registry there", async () => {
    const p = await orbit.propose(spec());
    expect(await orbit.bestNode(p.id)).toBe("dev_1");
    await orbit.saveRegistry("dev_1", { host: "ghcr.io", username: "me", password: "pat" });
    expect(mock.registries.get("dev_1/ghcr.io")).toEqual({ host: "ghcr.io", username: "me", password: "pat" });
    for (const n of mock.nodes) Object.assign(n, { status: "offline" });
    expect(await caught(orbit.bestNode(p.id))).toMatchObject({ kind: "quota", hint: expect.stringMatching(/attic: The node is offline/) });
  });

  it("translates errors, also those that a newer Orbit adds", async () => {
    const codes: [string, string][] = [["unauthorized", "unauthenticated"], ["network_denied", "denied"], ["node_offline", "unavailable"], ["quota_exceeded", "quota"], ["revision_mismatch", "conflict"], ["something_new", "conflict"]];
    for (const [code, kind] of codes) { mock.next.set("listWorkloads", [code]); expect(await caught(orbit.list()), code).toMatchObject({ kind, code, requestId: expect.stringMatching(/^req_/) }); }
    expect(mock.violations.splice(0)).toEqual(["answer something_new breaks the contract"]);
    mock.next.set("listWorkloads", ["rate_limited"]);
    expect(await caught(orbit.list())).toMatchObject({ kind: "rate_limited", retryAfterMs: 1000, retryable: true });
  });
});

describe("a connection", () => {
  const servers: http.Server[] = [];
  const serve = async (on: http.RequestListener) => { const s = http.createServer(on); servers.push(s); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };
  const discover = (url: string) => caught(ORBIT.connect({ url, credential: "chv_x", ca: null }).discover());
  afterEach(() => { for (const s of servers.splice(0)) s.close(); });

  it("is encrypted, except to this computer", () => {
    expect(() => ORBIT.connect({ url: "http://orbit.example.com", credential: "x", ca: null })).toThrow(/https/);
    expect(() => ORBIT.connect({ url: "https://user:pw@orbit.example.com", credential: "x", ca: null })).toThrow(/credentials/);
    expect(() => ORBIT.connect({ url: "file:///etc/passwd", credential: "x", ca: null })).toThrow(/https/);
  });
  it("doesn't follow redirects with the credential", async () => {
    let seen = 0;
    const other = await serve((_, res) => { seen++; res.end("{}"); });
    expect(await discover(await serve((_, res) => { res.writeHead(302, { location: other }).end(); }))).toMatchObject({ kind: "unavailable", message: expect.stringMatching(/redirects/) });
    expect(seen).toBe(0);
  });
  it("recognises what isn't Orbit, an older Orbit and a newer contract", async () => {
    expect(await discover(await serve((_, res) => { res.end("<html>Sign in</html>"); }))).toMatchObject({ kind: "unavailable", hint: expect.stringMatching(/sign-in page/) });
    expect(await discover(await serve((_, res) => { res.writeHead(404).end("404 page not found"); }))).toMatchObject({ kind: "unsupported" });
    expect(await discover(await serve((_, res) => { res.setHeader("content-type", "application/json").end("{}"); }))).toMatchObject({ kind: "unavailable", message: expect.stringMatching(/api_version is missing/) });
    expect(await discover("http://127.0.0.1:1")).toMatchObject({ kind: "unavailable", message: expect.stringMatching(/Nothing answers/) });
  });
});
