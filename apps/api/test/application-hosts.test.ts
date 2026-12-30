import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { applicationHosts, applicationPlacements, applications, applicationSecrets, eq, jobs, registries } from "@craftpanel/database";
import { dataLayout } from "@craftpanel/server-runtime";
import { pinnedImage, type ApplicationDetail, type WsServerMessage } from "@craftpanel/shared";
import { WorkloadError, type RegistryClient } from "@craftpanel/workloads";
import { ALL_SCOPES, OrbitMock } from "@craftpanel/workloads/testing";
import { createContext } from "../src/bootstrap";
import { buildApp } from "../src/app";
import type { AppContext } from "../src/context";
import type { AppConfig } from "../src/config";
import { FakeEngine } from "./fake-engine";

type Auth = { cookie: string; csrf: string };
const configFor = (root: string): AppConfig => ({ profile: "local", host: "127.0.0.1", port: 18081, serveWeb: false, webDir: null, logFormat: "json", tls: null, layout: dataLayout(root), corsOrigins: [], secureCookies: false, trustProxy: false, publicUrl: null, sessionTtlMs: 3600_000, logLevel: "silent", isLoopbackOnly: true });

/** What each tag means; changing it is a new release. */
class FakeRegistry {
  releases = new Map<string, string>();
  digest(image: string) { return `sha256:${crypto.createHash("sha256").update(image + (this.releases.get(image) ?? "")).digest("hex")}`; }
  logins: unknown[] = [];
  async inspect(image: string, login: unknown) {
    this.logins.push(login);
    if (image.includes("missing")) throw new WorkloadError("invalid", `${image} was not found, or it is private`);
    const digest = image.split("@")[1] ?? this.digest(image);
    return { image, digest, pinned: pinnedImage(image, digest), user: "1000", ports: [], volumes: [], env: {}, size: 1 };
  }
}

describe("applications on a platform", () => {
  let root: string; let ctx: AppContext; let app: FastifyInstance; let host: string;
  let auth: Record<"owner" | "admin", Auth>;
  // Docker isn't there at all: platforms don't need it.
  const engine = new FakeEngine();
  engine.down = true;
  const registry = new FakeRegistry();
  const mock = new OrbitMock({ stepMs: 5 });
  const sent: WsServerMessage[] = [];

  const boot = async () => {
    ctx = await createContext(configFor(root), { engine, platforms: { registry: registry as unknown as RegistryClient, pollMs: 15, retryMs: [15] } });
    const broadcast = ctx.hub.broadcast.bind(ctx.hub);
    vi.spyOn(ctx.hub, "broadcast").mockImplementation((m) => { sent.push(m); broadcast(m); });
    app = await buildApp(ctx, { logger: { level: "error" } });
  };
  const halt = async () => { ctx.applications.stop(); await app.close(); ctx.database.close(); };
  const call = async (who: keyof typeof auth, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => {
    const r = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: auth[who].cookie, "x-csrf-token": auth[who].csrf } });
    return { status: r.statusCode, body: r.body && r.headers["content-type"]?.toString().includes("json") ? r.json() : null };
  };
  const detail = async (id: string) => (await call("owner", "GET", `/applications/${id}`)).body as ApplicationDetail;
  const becomes = (id: string, status: string) => expect.poll(async () => (await detail(id)).status, { timeout: 5000 }).toBe(status);
  const idle = (id: string) => expect.poll(async () => { const d = await detail(id); return d.pending === null && !["deploying", "starting", "stopping"].includes(d.status) && (await ctx.database.db.select().from(jobs).where(eq(jobs.applicationId, id))).every((j) => j.state !== "running"); }, { timeout: 5000 }).toBe(true);
  const definition = (o: Record<string, unknown> = {}) => ({ services: [{ name: "app", image: "demo:1", volumes: [{ name: "data", path: "/data" }], ports: [{ container: 80, host: 8080, exposure: "network", web: true, label: "Page" }, { container: 9000, host: 9000, protocol: "udp", exposure: "network", label: "Game" }], ...o }] });
  const create = async (name: string, o: Record<string, unknown> = {}, secrets = {}, extra = {}) => call("admin", "POST", "/applications", { name, source: "image", host, definition: definition(o), secrets, ...extra });
  const make = async (name: string, o: Record<string, unknown> = {}, secrets = {}) => {
    const r = await create(name, o, secrets);
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    mock.approveAll();
    await becomes(r.body.id, "running");
    await idle(r.body.id);
    return r.body.id as string;
  };
  const workload = (id: string) => [...mock.workloads.values()].find((w) => w.workload.reference === `craftpanel/${id}`)!;

  beforeAll(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-hosts-"));
    await mock.listen();
    await boot();
    const session = (r: { headers: Record<string, unknown>; json: () => { csrfToken: string } }): Auth => ({ cookie: String(r.headers["set-cookie"]).split(";")[0]!, csrf: r.json().csrfToken });
    auth = { owner: session(await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "owner-password-1" } })) } as typeof auth;
    await call("owner", "POST", "/users", { username: "admin", password: "some-password-1", role: "admin", serverScope: "all", serverRoles: {} });
    auth.admin = session(await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: "some-password-1" } }));
    await call("owner", "PUT", "/applications/state", { enabled: true });
  });
  afterAll(async () => { await halt(); await mock.close(); await fsp.rm(root, { recursive: true, force: true }); expect(mock.violations).toEqual([]); });

  it("connects only for owners, only when it works, and never tells the credential", async () => {
    const input = { kind: "orbit", name: "Attic", url: mock.url, credential: mock.credential };
    expect((await call("admin", "POST", "/application-hosts", input)).status).toBe(403);
    expect((await call("admin", "GET", "/application-hosts")).status).toBe(403);
    expect((await call("owner", "POST", "/application-hosts", { ...input, credential: "chv_wrong" })).body.error.message).toMatch(/doesn't accept/);
    expect((await call("owner", "POST", "/application-hosts", { ...input, url: "http://orbit.example.com" })).body.error.message).toMatch(/https/);
    expect((await call("owner", "GET", "/application-hosts")).body.hosts).toEqual([]);
    expect((await call("owner", "POST", "/application-hosts", input)).status).toBe(201);
    const { hosts, kinds } = (await call("owner", "GET", "/application-hosts")).body;
    expect(kinds).toEqual([{ kind: "orbit", name: "Orbit" }]);
    expect(hosts).toMatchObject([{ name: "Attic", connected: true, version: "0.18.0", apiVersion: "1.0.0", quota: { workloads: { used: 0, limit: 5 } } }]);
    host = hosts[0].id;
    const everything = JSON.stringify([hosts, (await call("admin", "GET", "/applications/state")).body, (await call("owner", "GET", "/audit")).body, await ctx.database.db.select().from(applicationHosts), sent]);
    expect(everything).not.toContain(mock.credential);
    expect((await call("admin", "GET", "/applications/state")).body).toMatchObject({ engine: { connected: false }, hosts: [{ id: host, name: "Attic", connected: true }] });
    expect((await call("owner", "PUT", `/application-hosts/${host}`, { url: "https://evil.example.com" })).body.error.message).toMatch(/credential again/);
  });

  it("waits for approval, then deploys by itself, and lets go of the secrets", async () => {
    const r = await create("Shop", { env: { PASSWORD: "${PW}" } }, { PW: "hunter2-secret" });
    const id = r.body.id as string;
    expect(await detail(id)).toMatchObject({ status: "waiting", pending: { kind: "create", approval: true }, host: { id: host, name: "Attic" } });
    expect(mock.workloads.size).toBe(0);
    expect(await ctx.database.db.select().from(applicationSecrets)).toHaveLength(1);
    expect(sent.some((m) => m.type === "event" && m.event.kind === "application.approval")).toBe(true);
    mock.approveAll();
    await becomes(id, "running");
    await idle(id);
    expect(workload(id).secrets.get("pw")).toBe("hunter2-secret");
    expect(await ctx.database.db.select().from(applicationSecrets)).toHaveLength(0);
    const d = await detail(id);
    expect(d).toMatchObject({
      secrets: ["PW"], revision: { number: 1 }, host: { node: "attic" }, capabilities: { reveal: false, network: false, tunnel: false, autoStart: false, backups: true, rollback: true, web: true },
      endpoints: [{ name: "Page 80/tcp", url: "https://attic.example.ts.net:8080/" }, { name: "Game 9000/udp", protocol: "udp", host: "attic.example.ts.net", port: 9000 }],
    });
    expect((await call("admin", "POST", `/applications/${id}/secrets/reveal`, { name: "PW" })).status).toBe(404);
    expect((await call("admin", "PUT", `/applications/${id}/tunnels`, { port: "tcp:8080", provider: "upnp", enabled: true })).status).toBe(404);
    // Its ports are the platform's: here they stay free.
    await ctx.applications.docker.ports.check([{ port: 9000, protocol: "udp" }]);
    expect(JSON.stringify([d, sent])).not.toContain("hunter2");
  });

  it("refuses what the platform can't do before anything is proposed", async () => {
    const before = mock.blueprints.size;
    expect((await create("X", { entrypoint: ["sh"] })).body.error.message).toMatch(/entrypoint/);
    expect((await create("X", { image: "missing:1" })).body.error.message).toMatch(/not found/);
    expect((await create("X", {}, {}, { node: "dev_9" })).body.error.message).toMatch(/node/);
    expect((await create("shop")).status).toBe(409);
    expect((await call("admin", "POST", `/application-hosts/${host}/check`, { definition: definition({ init: true }) })).body.issues).toHaveLength(1);
    expect(mock.blueprints.size).toBe(before);
    expect(await ctx.applications.list()).toHaveLength(1);
  });

  it("shows a declined proposal, and takes a waiting one back", async () => {
    const { body: { id } } = await create("Declined");
    mock.decide([...mock.blueprints.values()].at(-1)!.id, "rejected", "Too large");
    await becomes(id, "failed");
    expect((await detail(id)).lastError).toBe("Attic declined this: Too large");
    expect((await call("admin", "DELETE", `/applications/${id}`)).status).toBe(204);
    const { body: { id: other } } = await create("Second thoughts");
    expect((await call("admin", "DELETE", `/applications/${other}/pending`)).status).toBe(204);
    expect(await detail(other)).toMatchObject({ status: "stopped", pending: null });
    expect((await call("admin", "POST", `/applications/${other}/start`)).body.status).toBe("waiting");
    expect((await call("admin", "DELETE", `/applications/${other}`)).status).toBe(204);
  });

  it("stops, starts and restarts; a change made over there shows here", async () => {
    const id = await make("Lifecycle");
    await call("admin", "POST", `/applications/${id}/stop`);
    await becomes(id, "stopped");
    expect((await detail(id)).desiredRunning).toBe(false);
    await call("admin", "POST", `/applications/${id}/start`);
    await becomes(id, "running");
    await call("admin", "POST", `/applications/${id}/restart`);
    await becomes(id, "running");
    const w = workload(id);
    w.workload.state = "failed"; w.workload.message = "It ended with code 137"; w.workload.usage = [];
    await becomes(id, "failed");
    expect((await detail(id)).statusDetail).toBe("It ended with code 137");
    await expect.poll(() => sent.some((m) => m.type === "event" && m.event.kind === "application.failed" && m.event.applicationId === id)).toBe(true);
    mock.workloads.delete(w.workload.id);
    await expect.poll(async () => (await detail(id)).statusDetail).toMatch(/doesn't show it any more/);
    // It may still be there, out of sight: nothing is said to be deleted.
    expect((await detail(id)).status).toBe("unknown");
    expect((await call("admin", "DELETE", `/applications/${id}`)).body.error.hint).toMatch(/only from CraftPanel/);
    expect((await call("admin", "DELETE", `/applications/${id}?forget=1`)).status).toBe(204);
  });

  it("changes settings after approval while the old ones go on, and values without one", async () => {
    const id = await make("Settings", { env: { A: "1", PASSWORD: "${PW}" } }, { PW: "first" });
    const next = definition({ env: { A: "2", PASSWORD: "${PW}" } });
    const r = await call("admin", "PUT", `/applications/${id}`, { definition: next });
    expect(r.body).toMatchObject({ status: "running", pending: { kind: "configure", approval: true } });
    expect(r.body.definition.services[0].env.A).toBe("1");
    mock.approveAll();
    await idle(id);
    await expect.poll(async () => (await detail(id)).definition.services[0]!.env.A).toBe("2");
    expect(workload(id).secrets.get("pw")).toBe("first");
    const proposals = mock.blueprints.size;
    await call("admin", "PUT", `/applications/${id}`, { secrets: { PW: "second" } });
    await expect.poll(() => workload(id).secrets.get("pw")).toBe("second");
    await idle(id);
    expect(mock.blueprints.size).toBe(proposals);
    expect(await ctx.database.db.select().from(applicationSecrets).where(eq(applicationSecrets.applicationId, id))).toHaveLength(0);
    await call("admin", "DELETE", `/applications/${id}`);
  });

  it("updates, keeps the old version when the new one fails, and goes back on request", async () => {
    const id = await make("Updates");
    const old = workload(id).workload.containers[0]!.image;
    expect((await call("admin", "POST", `/applications/${id}/update`)).body.error.message).toMatch(/up to date/);
    registry.releases.set("demo:1", "v2");
    expect((await call("admin", "POST", `/applications/${id}/updates/check`)).body.updateAvailable).toBe(true);
    expect((await call("admin", "POST", `/applications/${id}/update`)).status).toBe(202);
    mock.approveAll();
    await expect.poll(() => workload(id).workload.containers[0]!.image).toContain(registry.digest("demo:1"));
    await idle(id);
    expect(await detail(id)).toMatchObject({ status: "running", updateAvailable: false, lastError: null, revision: { number: 2 } });
    registry.releases.set("demo:1", "v3");
    mock.broken.add(registry.digest("demo:1"));
    await call("admin", "POST", `/applications/${id}/update`);
    mock.approveAll();
    await expect.poll(async () => (await detail(id)).lastError).toMatch(/.*previous version runs again/);
    await idle(id);
    expect(await detail(id)).toMatchObject({ status: "running", revision: { number: 2 } });
    const versions = (await call("admin", "GET", `/applications/${id}/versions`)).body;
    expect((await call("admin", "POST", `/applications/${id}/rollback`, { version: versions[0].id })).status).toBe(202);
    await expect.poll(() => workload(id).workload.containers[0]!.image).toBe(old);
    await idle(id);
    expect((await call("admin", "GET", `/applications/${id}/revisions`)).body.map((x: { state: string }) => x.state)).toEqual(["active", "failed", "replaced", "replaced"]);
    mock.broken.clear();
    await call("admin", "DELETE", `/applications/${id}`);
  });

  it("leaves backups to the platform", async () => {
    const id = await make("Backups");
    expect((await call("admin", "POST", `/applications/${id}/backups`)).status).toBe(202);
    await expect.poll(async () => (await call("admin", "GET", `/applications/${id}/backups`)).body.length).toBe(1);
    await idle(id);
    const [b] = (await call("admin", "GET", `/applications/${id}/backups`)).body;
    expect(b).toMatchObject({ kind: "platform", reason: "On request", status: "completed" });
    expect((await call("admin", "POST", `/applications/${id}/backups/${b.id}/restore`)).status).toBe(202);
    await expect.poll(async () => (await call("admin", "GET", `/applications/${id}/backups`)).body.length).toBe(2);
    await idle(id);
    expect((await call("admin", "DELETE", `/applications/${id}/backups/${b.id}`)).status).toBe(204);
    expect(await fsp.readdir(path.join(root, "backups", "applications")).catch(() => [])).toEqual([]);
    const s = (await call("admin", "POST", "/schedules", { applicationId: id, name: "Nightly", cron: "0 4 * * *", action: "backup" })).body;
    await ctx.schedules.runNow(s.id, { id: null, username: "test" });
    await expect.poll(async () => (await call("admin", "GET", `/applications/${id}/backups`)).body.length).toBe(2);
    await call("admin", "DELETE", `/applications/${id}`);
  });

  it("takes the sign-in for a private registry to the node first", async () => {
    // Until then the node doesn't see the image and seems not to fit.
    mock.privateRegistries.add("ghcr.io");
    await call("owner", "POST", "/applications/registries", { host: "ghcr.io", username: "me", token: "ghp_secret" });
    const id = await make("Private", { image: "ghcr.io/me/app:1" });
    expect(mock.registries.get("dev_1/ghcr.io")).toMatchObject({ username: "me", password: "ghp_secret" });
    expect(registry.logins).toContainEqual({ host: "ghcr.io", username: "me", password: "ghp_secret" });
    await ctx.database.db.delete(registries);
    await call("admin", "DELETE", `/applications/${id}`);
  });

  it("goes on after CraftPanel was gone: approved, lost and finished in between", async () => {
    const running = await make("Survivor");
    const { body: { id: waiting } } = await create("Approved meanwhile");
    // Deployed, but CraftPanel never learned the id.
    const { body: { id: lost } } = await create("Lost answer");
    await halt();
    expect(workload(running).workload.state).toBe("running");
    mock.approveAll();
    mock.next.set("deployWorkload", ["lost"]);
    await boot();
    await ctx.applications.start();
    for (const id of [running, waiting, lost]) await becomes(id, "running");
    expect([...mock.workloads.values()].filter((w) => w.workload.reference === `craftpanel/${lost}`)).toHaveLength(1);
    for (const id of [waiting, lost]) { await idle(id); await call("admin", "DELETE", `/applications/${id}`); }
    await call("admin", "DELETE", `/applications/${running}`);
  });

  it("sends an approved change again when the node was offline, without starting over", async () => {
    mock.next.set("deployWorkload", ["node_offline", "busy"]);
    const { body: { id } } = await create("Patient");
    const proposals = mock.blueprints.size;
    mock.approveAll();
    await expect.poll(async () => (await detail(id)).lastError).toMatch(/tries again by itself/);
    await becomes(id, "running");
    await idle(id);
    expect((await detail(id)).lastError).toBeNull();
    expect(mock.blueprints.size).toBe(proposals);
    workload(id).workload.blueprint_id = null;
    await expect.poll(async () => (await detail(id)).drifted).toBe(true);
    await call("admin", "DELETE", `/applications/${id}`);
  });

  it("doesn't take silence for a failure, and says when the credential was revoked", async () => {
    const id = await make("Silent");
    const errors = () => sent.filter((m) => m.type === "event" && m.event.applicationId === id && m.event.level === "error").length;
    const real = mock.credential;
    mock.credential = "chv_other";
    await expect.poll(async () => (await call("admin", "GET", "/applications/state")).body.hosts[0].problem).toMatch(/doesn't accept the credential any more/);
    expect(await detail(id)).toMatchObject({ status: "unknown", endpoints: [{ name: "Page 80/tcp" }, { name: "Game 9000/udp" }] });
    expect((await call("admin", "POST", `/applications/${id}/stop`)).status).toBe(503);
    expect(errors()).toBe(0);
    mock.credential = "chv_renewed";
    expect((await call("owner", "PUT", `/application-hosts/${host}`, { credential: "chv_renewed" })).status).toBe(200);
    await becomes(id, "running");
    mock.credential = real;
    expect((await call("owner", "PUT", `/application-hosts/${host}`, { credential: real })).status).toBe(200);
    await becomes(id, "running");
    await call("admin", "DELETE", `/applications/${id}`);
  });

  it("offers only what the credential may do", async () => {
    const id = await make("Read only");
    mock.scopes = ["workloads:read"];
    await call("owner", "PUT", `/application-hosts/${host}`, { paused: true });
    expect((await detail(id)).status).toBe("unknown");
    await call("owner", "PUT", `/application-hosts/${host}`, { paused: false });
    await becomes(id, "running");
    expect((await detail(id)).capabilities).toMatchObject({ logs: false, metrics: false, configure: false, backups: false, updates: false, rollback: false });
    expect((await create("No")).body.error.message).toMatch(/may not set up/);
    mock.scopes = [...ALL_SCOPES];
    await call("owner", "PUT", `/application-hosts/${host}`, { paused: true });
    await call("owner", "PUT", `/application-hosts/${host}`, { paused: false });
    await becomes(id, "running");
  });

  it("removes a platform only together with its applications, which go on there", async () => {
    expect((await call("owner", "DELETE", `/application-hosts/${host}`)).status).toBe(409);
    const there = mock.workloads.size;
    expect(there).toBeGreaterThan(0);
    expect((await call("owner", "DELETE", `/application-hosts/${host}?forget=1`)).status).toBe(204);
    expect(mock.workloads.size).toBe(there);
    expect(await ctx.applications.list()).toEqual([]);
    expect(await ctx.database.db.select().from(applications)).toEqual([]);
    expect(await ctx.database.db.select().from(applicationPlacements)).toEqual([]);
  });
});
