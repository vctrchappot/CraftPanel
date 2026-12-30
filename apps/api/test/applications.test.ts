import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { applicationSecrets, applications, eq, jobs, servers } from "@craftpanel/database";
import { readZipEntry } from "@craftpanel/backup";
import { dataLayout } from "@craftpanel/server-runtime";
import { BLUEPRINTS, applicationDefinitionSchema, connectionOf, fromBlueprint, type ApplicationDetail, type WsServerMessage } from "@craftpanel/shared";
import { createContext } from "../src/bootstrap";
import { buildApp } from "../src/app";
import type { AppContext } from "../src/context";
import type { AppConfig } from "../src/config";
import { importApplicationBackup } from "../src/app-restore";
import { rates } from "../src/services/applications/monitor";
import { SecretBox } from "../src/services/applications/secrets";
import { FakeEngine } from "./fake-engine";

type Auth = { cookie: string; csrf: string };
const roots: string[] = [];
const temp = async () => { const d = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-apps-")); roots.push(d); return d; };
const configFor = (root: string): AppConfig => ({ profile: "local", host: "127.0.0.1", port: 18080, serveWeb: false, webDir: null, logFormat: "json", tls: null, layout: dataLayout(root), corsOrigins: [], secureCookies: false, trustProxy: false, publicUrl: null, sessionTtlMs: 3600_000, logLevel: "silent", isLoopbackOnly: true });
const freePort = () => new Promise<number>((r) => { const s = net.createServer().listen(0, () => { const { port } = s.address() as net.AddressInfo; s.close(() => r(port)); }); });

describe("applications", () => {
  let ctx: AppContext;
  let app: FastifyInstance;
  let root: string;
  let auth: Record<"owner" | "admin" | "operator" | "viewer" | "limited", Auth>;
  const engine = new FakeEngine();
  const sent: WsServerMessage[] = [];
  const session = (r: { headers: Record<string, unknown>; json: () => { csrfToken: string } }): Auth => ({ cookie: String(r.headers["set-cookie"]).split(";")[0]!, csrf: r.json().csrfToken });
  const call = async (who: keyof typeof auth, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => {
    const r = await app.inject({ method, url: `/api${url}`, payload, headers: { cookie: auth[who].cookie, "x-csrf-token": auth[who].csrf } });
    return { status: r.statusCode, body: r.body && r.headers["content-type"]?.toString().includes("json") ? r.json() : null };
  };
  const detail = async (id: string) => (await call("owner", "GET", `/applications/${id}`)).body as ApplicationDetail;
  const idle = (id: string) => expect.poll(async () => !ctx.applications.docker.isBusy(id) && (await ctx.database.db.select().from(jobs).where(eq(jobs.applicationId, id))).every((j) => j.state !== "running"), { timeout: 5000 }).toBe(true);
  const definition = (o: Record<string, unknown> = {}) => ({ services: [{ name: "app", image: "demo:1", volumes: [{ name: "data", path: "/data" }], ...o }] });
  const make = async (name: string, o: Record<string, unknown> = {}, secrets = {}) => {
    const r = await call("owner", "POST", "/applications", { name, source: "image", definition: definition(o), secrets });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await idle(r.body.id);
    return r.body.id as string;
  };

  beforeAll(async () => {
    root = await temp();
    ctx = await createContext(configFor(root), { engine, applications: { settleMs: 20, pollMs: 5 } });
    const broadcast = ctx.hub.broadcast.bind(ctx.hub);
    vi.spyOn(ctx.hub, "broadcast").mockImplementation((m) => { sent.push(m); broadcast(m); });
    app = await buildApp(ctx, { logger: { level: "error" } });
    const owner = session(await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "owner-password-1" } }));
    auth = { owner } as typeof auth;
    for (const role of ["admin", "operator", "viewer", "limited"] as const) {
      await call("owner", "POST", "/users", { username: role, password: "some-password-1", role: role === "limited" ? "admin" : role, serverScope: role === "limited" ? "selected" : "all", serverRoles: {} });
      auth[role] = session(await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: role, password: "some-password-1" } }));
    }
  });
  afterAll(async () => {
    ctx.applications.stop();
    await app.close();
    ctx.database.close();
    for (const r of roots) await fsp.rm(r, { recursive: true, force: true });
  });

  it("is off until the owner switches it on, and doesn't contact Docker before", async () => {
    const info = vi.spyOn(engine, "info");
    await ctx.applications.start();
    expect(info).not.toHaveBeenCalled();
    expect((await call("owner", "GET", "/applications")).body.error.code).toBe("applications_off");
    expect((await call("owner", "GET", "/applications/state")).body).toMatchObject({ enabled: false, engine: { connected: false, problem: null } });
    expect((await call("admin", "PUT", "/applications/state", { enabled: true })).status).toBe(403);
    expect((await call("owner", "PUT", "/applications/state", { enabled: true })).body).toMatchObject({ enabled: true, engine: { connected: true, version: "29.0" } });
  });

  it("creates, stops, starts and keeps secrets secret", async () => {
    const id = await make("Shop", { env: { PASSWORD: "${PW}" } }, { PW: "hunter2-secret" });
    expect(await detail(id)).toMatchObject({ status: "running", secrets: ["PW"], revision: { number: 1 }, capabilities: { storage: true, web: false, network: false, tunnel: false, services: false } });
    expect(engine.apps.get(id)!.request.secrets).toEqual({ PW: "hunter2-secret" });
    const everything = JSON.stringify([await detail(id), sent, (await call("owner", "GET", `/applications/${id}/revisions`)).body, (await call("owner", "GET", "/audit")).body, await ctx.database.db.select().from(applicationSecrets), await ctx.database.db.select().from(applications)]);
    expect(everything).not.toContain("hunter2");
    expect((await call("viewer", "GET", `/applications/${id}`)).body.definition.services[0].env).toEqual({});
    expect((await call("operator", "POST", `/applications/${id}/secrets/reveal`, { name: "PW" })).status).toBe(403);
    expect((await call("admin", "POST", `/applications/${id}/secrets/reveal`, { name: "PW" })).body).toEqual({ value: "hunter2-secret" });
    expect((await call("operator", "POST", `/applications/${id}/stop`)).body.status).toBe("stopped");
    expect((await call("operator", "POST", `/applications/${id}/start`)).body.status).toBe("running");
  });

  it("gives every route its permission", async () => {
    const id = await make("Guarded");
    const routes: [string, string, "GET" | "POST" | "PUT" | "DELETE", string, object?][] = [
      ["viewer", "limited", "GET", "/applications"], ["viewer", "limited", "GET", "/applications/state"], ["viewer", "limited", "GET", `/applications/${id}`], ["viewer", "limited", "GET", `/applications/${id}/metrics`], ["viewer", "limited", "GET", `/applications/${id}/revisions`], ["viewer", "limited", "GET", `/applications/${id}/backups`],
      ["viewer", "limited", "GET", `/activity?applicationId=${id}`], ["viewer", "limited", "GET", `/jobs?applicationId=${id}`], ["viewer", "limited", "GET", `/schedules?applicationId=${id}`],
      ["", "viewer", "POST", `/applications/${id}/start`], ["", "viewer", "POST", `/applications/${id}/stop`], ["", "viewer", "POST", `/applications/${id}/restart`], ["", "viewer", "POST", `/applications/${id}/backups`],
      ["", "operator", "POST", "/applications", {}], ["", "operator", "POST", "/applications/import", { text: "a" }], ["", "operator", "POST", "/applications/image", { image: "a" }], ["", "operator", "GET", "/applications/port?port=1"],
      ["", "operator", "PUT", `/applications/${id}`, {}], ["", "operator", "DELETE", `/applications/${id}`], ["", "operator", "POST", `/applications/${id}/update`], ["", "operator", "POST", `/applications/${id}/updates/check`], ["", "operator", "GET", `/applications/${id}/tunnels`], ["", "operator", "PUT", `/applications/${id}/tunnels`, {}],
      ["", "operator", "GET", "/application-backups"], ["", "operator", "POST", "/application-backups/x/restore"], ["", "operator", "GET", "/application-backups/x/download"], ["", "operator", "DELETE", "/application-backups/x"], ["", "operator", "POST", "/schedules", { applicationId: id, name: "x", cron: "0 4 * * *", action: "backup" }],
      ["", "admin", "GET", "/applications/registries"], ["", "admin", "POST", "/applications/registries", {}], ["", "admin", "DELETE", "/applications/registries/x"],
    ];
    for (const [yes, no, method, url, body] of routes) {
      expect((await call(no as "viewer", method, url, body)).status, `${no} ${method} ${url}`).toBe(403);
      expect((await call("limited", method, url, body)).status, `limited ${method} ${url}`).toBe(403);
      if (yes) expect((await call(yes as "viewer", method, url, body)).status, `${yes} ${method} ${url}`).toBe(200);
    }
    expect((await app.inject({ method: "GET", url: "/api/applications" })).statusCode).toBe(401);
  });

  it("refuses what the policy forbids, missing values, unknown folders and taken ports", async () => {
    const port = await freePort();
    const post = (name: string, o: Record<string, unknown>, extra = {}) => call("owner", "POST", "/applications", { name, source: "image", definition: definition(o), ...extra });
    expect((await post("X", { privileged: true })).status).toBe(400);
    expect((await post("X", { env: { A: "${NOPE}" } })).body.error.message).toMatch(/NOPE/);
    expect((await post("X", { hostFolders: [{ source: "/etc", path: "/x" }] })).body.error.message).toMatch(/not allowed/);
    await make("Holder", { ports: [{ container: 80, host: port, exposure: "local" }] });
    const taken = await post("Other", { ports: [{ container: 80, host: port, exposure: "network" }] });
    expect(taken).toMatchObject({ status: 409, body: { error: { message: `Port ${port} is used by the application "Holder"` } } });
    expect((await post("Other", { ports: [{ container: 80, host: 18080, exposure: "local" }] })).body.error.message).toMatch(/dashboard/);
    await expect(ctx.servers.hooks.portOwner[0]!(port)).resolves.toBe("Holder");
    await ctx.database.db.insert(servers).values({ id: crypto.randomUUID(), name: "Lobby", software: "paper", mcVersion: "1.21.4", javaMajor: 21, memoryMb: 1024, directory: path.join(root, "servers", "x"), port: 25599, bindAddress: "", maxPlayers: 8, installState: "installed", eulaAccepted: true, jarFile: "server.jar", createdAt: 1, updatedAt: 1 });
    expect((await post("Other", { ports: [{ container: 80, host: 25599, exposure: "local" }] })).body.error.message).toMatch(/server "Lobby"/);
    expect((await call("owner", "GET", "/applications/port?port=25599")).body.port).toBeGreaterThan(25599);
    expect((await post("holder", {})).status).toBe(409);
  });

  it("goes back to the previous version when a change or an update doesn't work", async () => {
    const id = await make("Update me", { env: { V: "1" } });
    const volume = [...engine.volumes.keys()].find((v) => v.includes(id))!;
    engine.volumes.set(volume, "precious");
    const before = await detail(id);

    // A change whose image doesn't exist leaves the running application alone.
    const deploys = () => engine.calls.filter((c) => c === `deploy ${id}`).length;
    const n = deploys();
    await call("owner", "PUT", `/applications/${id}`, { definition: definition({ image: "missing:1" }) });
    await idle(id);
    expect(deploys()).toBe(n);
    expect(await detail(id)).toMatchObject({ status: "running", definition: before.definition, lastError: expect.stringMatching(/not found/) });

    // An update that crashes: old version, old data.
    engine.broken.add(`docker.io/library/demo@${engine.release("demo:1", "bad")}`);
    expect((await call("owner", "POST", `/applications/${id}/updates/check`)).body.updateAvailable).toBe(true);
    await call("owner", "POST", `/applications/${id}/update`);
    await idle(id);
    const failed = await detail(id);
    expect(failed).toMatchObject({ status: "running", revision: { number: 1 }, updateAvailable: true, lastError: expect.stringMatching(/Exited with code 1.*previous version runs again/) });
    expect([...engine.volumes].filter(([v]) => v.includes(id))).toEqual([[volume, "precious"]]);

    // One that works: data comes along, the old volume goes.
    const good = engine.release("demo:1", "good");
    await call("owner", "POST", `/applications/${id}/update`);
    await idle(id);
    expect(await detail(id)).toMatchObject({ status: "running", updateAvailable: false, lastError: null });
    expect(engine.apps.get(id)!.request.images["demo:1"]).toContain(good);
    expect([...engine.volumes].filter(([v]) => v.includes(id))).toEqual([[`craftpanel-${id}-data-2`, "precious"]]);
    const backups = (await call("owner", "GET", `/applications/${id}/backups`)).body;
    expect(backups[0]).toMatchObject({ kind: "pre-update", status: "completed" });
    expect((await call("owner", "GET", `/applications/${id}/revisions`)).body.map((r: { state: string }) => r.state)).toEqual(["active", "failed", "failed", "replaced"]);

    // Back to the old version with its data.
    engine.volumes.set(`craftpanel-${id}-data-2`, "converted");
    expect((await call("owner", "POST", `/application-backups/${backups[0].id}/restore`)).status).toBe(202);
    await idle(id);
    expect(await detail(id)).toMatchObject({ status: "running", lastError: null });
    expect([...engine.volumes].filter(([v]) => v.includes(id))).toEqual([[`craftpanel-${id}-data-3`, "precious"]]);
    expect(engine.apps.get(id)!.request.images["demo:1"]).not.toContain(good);
  });

  it("removes an unused image, but not one that another application is about to start with", async () => {
    const image = { image: "shared:1", volumes: [] };
    const first = await make("First", image);
    const [pinned] = Object.values(engine.apps.get(first)!.request.images);
    // The first one goes in the moment between the second one's download and its start.
    engine.pulled = async () => { engine.pulled = async () => undefined; expect((await call("owner", "DELETE", `/applications/${first}?backup=0`)).status).toBe(204); };
    const second = await make("Second", image);
    expect(await detail(second)).toMatchObject({ status: "running", lastError: null });
    expect(engine.images.has(pinned!)).toBe(true);
    await call("owner", "DELETE", `/applications/${second}?backup=0`);
    expect(engine.images.has(pinned!)).toBe(false);
  });

  it("applies changes to a stopped application at its next start", async () => {
    const id = await make("Sleepy");
    await call("owner", "POST", `/applications/${id}/stop`);
    await call("owner", "PUT", `/applications/${id}`, { definition: definition({ env: { NEW: "1" } }) });
    expect((await detail(id)).status).toBe("stopped");
    await call("owner", "POST", `/applications/${id}/start`);
    await idle(id);
    expect(engine.apps.get(id)!.request.definition.services[0]!.env).toEqual({ NEW: "1" });
    expect((await detail(id)).revision!.number).toBe(2);
  });

  it("notices crashes, recovery and a lost connection", async () => {
    const id = await make("Fragile");
    engine.crash(id);
    await expect.poll(async () => (await detail(id)).status).toBe("failed");
    expect((await detail(id)).statusDetail).toBe("Memory limit reached");
    const kinds = async () => ((await call("viewer", "GET", `/activity?applicationId=${id}`)).body as { kind: string }[]).map((e) => e.kind);
    await expect.poll(kinds).toContain("application.failed");
    await engine.start(id);
    await expect.poll(kinds).toContain("application.recovered");
    engine.drop();
    await expect.poll(async () => (await detail(id)).status).toBe("unknown");
    await expect.poll(async () => (await call("owner", "GET", "/applications/state")).body.engine.problem, { timeout: 3000 }).toMatch(/isn't running/);
    expect(await call("owner", "POST", `/applications/${id}/stop`)).toMatchObject({ status: 503, body: { error: { hint: "Start it" } } });
    engine.down = false;
    ctx.applications.stop();
    await ctx.applications.start();
    expect((await detail(id)).status).toBe("running");
  });

  it("backs up, restores a deleted application, and refuses a damaged backup", async () => {
    const id = await make("Kept", { env: { P: "${PW}" } }, { PW: "s3cret-value" });
    engine.volumes.set(`craftpanel-${id}-data-1`, "my data");
    await ctx.applicationBackups.create(id, "manual", { id: null, username: "t" });
    expect((await detail(id)).status).toBe("running");
    const [manual] = (await call("owner", "GET", `/applications/${id}/backups`)).body;
    const file = await ctx.applicationBackups.file(await ctx.applicationBackups.get(manual.id));
    expect((await readZipEntry(file, "volumes/data.tar"))!.toString()).toBe("my data");
    expect((await readZipEntry(file, "manifest.json"))!.toString()).not.toContain("s3cret");
    if (process.platform !== "win32") expect((await fsp.stat(file)).mode & 0o077).toBe(0);
    expect((await call("owner", "DELETE", `/applications/${id}`)).status).toBe(204);
    expect(engine.apps.has(id)).toBe(false);
    expect([...engine.volumes.keys()].some((v) => v.includes(id))).toBe(false);
    const orphans = (await call("owner", "GET", "/application-backups")).body;
    expect(orphans.map((b: { kind: string; applicationName: string }) => [b.kind, b.applicationName])).toEqual([["pre-delete", "Kept"], ["manual", "Kept"]]);
    await fsp.appendFile(file, "x");
    expect((await call("owner", "POST", `/application-backups/${manual.id}/restore`)).body.error.message).toMatch(/damaged/);
    expect((await call("owner", "POST", `/application-backups/${orphans[0].id}/restore`)).body).toEqual({ applicationId: id });
    await idle(id);
    expect(await detail(id)).toMatchObject({ name: "Kept", status: "running", secrets: ["PW"] });
    expect(engine.volumes.get(`craftpanel-${id}-data-1`)).toBe("my data");
    expect(engine.apps.get(id)!.request.secrets).toEqual({ PW: "s3cret-value" });
  });

  it("runs schedules for applications and keeps them out of the servers' lists", async () => {
    const id = await make("Timed");
    const s = (await call("admin", "POST", "/schedules", { applicationId: id, name: "Nightly", cron: "0 4 * * *", action: "backup" })).body;
    expect((await call("viewer", "GET", `/schedules?applicationId=${id}`)).body).toHaveLength(1);
    expect(((await call("owner", "GET", "/schedules")).body as { id: string }[]).some((x) => x.id === s.id)).toBe(false);
    expect((await call("admin", "POST", "/schedules", { applicationId: id, name: "x", cron: "0 4 * * *", action: "command", payload: { command: "x" } })).status).toBe(400);
    await call("admin", "POST", `/schedules/${s.id}/run`);
    await expect.poll(async () => (await call("owner", "GET", `/applications/${id}/backups`)).body.map((b: { kind: string; status: string }) => `${b.kind} ${b.status}`)).toEqual(["scheduled completed"]);
  });

  it("signs in to private registries without showing the token", async () => {
    expect((await call("owner", "POST", "/applications/registries", { host: "ghcr.io", username: "me", token: "ghp_token" })).body).toEqual([expect.objectContaining({ host: "ghcr.io", username: "me" })]);
    expect((await call("owner", "GET", "/applications/registries")).body[0]).not.toHaveProperty("token");
    engine.auths = [];
    await call("owner", "POST", "/applications/image", { image: "ghcr.io/me/app" });
    await call("owner", "POST", "/applications/image", { image: "evil.example/ghcr.io/app" });
    expect(engine.auths).toEqual([{ host: "ghcr.io", username: "me", password: "ghp_token" }, null]);
  });

  it("moves with an encrypted CraftPanel backup, data and values included", async () => {
    const id = (await call("owner", "GET", "/applications")).body.find((a: { name: string }) => a.name === "Kept").id as string;
    // Servers of this test have no files to back up.
    await ctx.database.db.delete(servers);
    for (const [passphrase, readable] of [["a long passphrase", true], [undefined, false]] as const) {
      const name = await ctx.appBackups.run(true, { id: null, username: "t" }, undefined, { passphrase });
      expect((await detail(id)).status).toBe("running");
      const target = await temp();
      await fsp.rm(target, { recursive: true });
      const result = await importApplicationBackup(dataLayout(target), path.join(root, "backups", "application", name), { passphrase });
      expect(result.notes.join()).toMatch(readable ? /set up but stopped/ : /Enter them again/);
      const there = new FakeEngine();
      const next = await createContext(configFor(target), { engine: there, applications: { settleMs: 20, pollMs: 5 } });
      await next.applications.start();
      expect(next.applications.docker.status(await next.applications.docker.row(id)).status).toBe("stopped");
      if (!readable) await next.applications.docker.setSecrets(id, { PW: "entered again" });
      await next.applications.docker.startApplication(id, { id: null, username: "t" });
      await expect.poll(async () => next.applications.docker.status(await next.applications.docker.row(id)).status, { timeout: 5000 }).toBe("running");
      expect(there.volumes.get(`craftpanel-${id}-data-1`)).toBe("my data");
      expect(there.apps.get(id)!.request.secrets).toEqual({ PW: readable ? "s3cret-value" : "entered again" });
      next.applications.stop();
      next.database.close();
    }
  });

  it("can be switched off again without touching the containers", async () => {
    const running = engine.apps.size;
    await call("owner", "PUT", "/applications/state", { enabled: false });
    expect(engine.apps.size).toBe(running);
    expect((await call("owner", "GET", "/applications")).body.error.code).toBe("applications_off");
  });
});

it("ships valid blueprints", () => {
  for (const b of BLUEPRINTS) {
    const { definition, secrets } = fromBlueprint(b, { DB_PASSWORD: "p$1", database: "my$db" });
    const d = applicationDefinitionSchema.parse(definition);
    for (const c of connectionOf(b.id, d)) expect(c.value ?? c.secret).toBeTruthy();
    expect(Object.keys(secrets).every((k) => JSON.stringify(d).includes(k))).toBe(true);
    if (b.id === "mariadb") expect(connectionOf(b.id, d)[1]!.value).toBe("my$db");
  }
});

it("binds encrypted values to their place and their key", async () => {
  const [a, b] = [new SecretBox(await temp()), new SecretBox(await temp())];
  const sealed = await a.seal("value", "application:1:PW");
  expect(await a.open(sealed, "application:1:PW")).toBe("value");
  expect(await a.open(sealed, "application:2:PW")).toBeNull();
  expect(await b.open(sealed, "application:1:PW")).toBeNull();
  if (process.platform !== "win32") expect((await fsp.stat(a.file)).mode & 0o777).toBe(0o600);
});

it("computes rates only between readings of the same containers", () => {
  const s = { ts: 0, containers: "a", cpuNanos: 0, memoryBytes: 5, memoryLimitBytes: null, rxBytes: 0, txBytes: 0 };
  expect(rates(s, { ...s, ts: 10_000, cpuNanos: 5e9, rxBytes: 1000 })).toMatchObject({ cpuPercent: 50, rxPerSecond: 100, txPerSecond: 0 });
  expect(rates(s, { ...s, ts: 10_000, cpuNanos: 5e9, containers: "b" })).toMatchObject({ cpuPercent: null, rxPerSecond: null, memoryBytes: 5 });
});
