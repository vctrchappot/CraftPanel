import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { auditLog, servers } from "@craftpanel/database";
import { maskAddresses } from "@craftpanel/shared";
import { dataLayout } from "@craftpanel/server-runtime";
import { buildApp, pagePolicies, rateLimitKey } from "../src/app";
import { LoginThrottle, CodeLimit } from "../src/auth/throttle";
import { createContext } from "../src/bootstrap";
import type { AppConfig } from "../src/config";
import type { AppContext } from "../src/context";
import { isManagedFile } from "../src/services/managed-files";
import { advertisesPlayit } from "../src/services/tunnels/bedrock";

let root: string;
let ctx: AppContext;
let app: FastifyInstance;
type Session = { cookie: string; csrf: string };
const who: Record<string, Session> = {};
const ids: Record<string, string> = {};

const session = (r: { headers: Record<string, unknown>; json: () => { csrfToken: string } }): Session => ({ cookie: String(r.headers["set-cookie"]).split(";")[0]!, csrf: r.json().csrfToken });
const call = (s: Session, method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object) =>
  app.inject({ method, url, payload, headers: { cookie: s.cookie, "x-csrf-token": s.csrf } });
const config = (): AppConfig => ({ profile: "local", serveWeb: false, logFormat: "json", tls: null, host: "127.0.0.1", port: 8080, layout: dataLayout(root), corsOrigins: [], secureCookies: false,
  trustProxy: false, publicUrl: null, webDir: null, sessionTtlMs: 3600_000, logLevel: "silent", isLoopbackOnly: true });

async function addServer(name: string, port: number, software = "paper") {
  const id = crypto.randomUUID();
  const directory = path.join(root, "servers", name.toLowerCase());
  await fs.mkdir(path.join(directory, "logs"), { recursive: true });
  await fs.writeFile(path.join(directory, ".craftpanel"), "{}");
  await fs.writeFile(path.join(directory, "server.properties"), `motd=${name}\nrcon.password=hunter2\nmanagement-server-secret=topsecret\nmax-players=5\n`);
  await fs.writeFile(path.join(directory, "logs", "latest.log"), "[12:00:00] [Server thread/INFO]: Steve[/203.0.113.7:50123] logged in with entity id 1\n[12:00:01] [Server thread/INFO]: Done 1.21.11\n");
  const now = Date.now();
  await ctx.database.db.insert(servers).values({ id, name, software: software as "paper", mcVersion: "1.21.11", javaMajor: 21, memoryMb: 1024, directory, port, installState: "installed", jarFile: "server.jar", createdAt: now, updatedAt: now });
  return id;
}

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cp-sec-")));
  ctx = await createContext(config());
  app = await buildApp(ctx, { logger: false });
  const rebound = await app.inject({ method: "POST", url: "/api/auth/setup", headers: { host: "evil.example:8080", origin: "http://evil.example:8080" }, payload: { username: "evil", password: "evil-password-1" } });
  expect(rebound.statusCode).toBe(403);
  expect(rebound.json().error.code).toBe("bad_host");
  who.owner = session(await app.inject({ method: "POST", url: "/api/auth/setup", headers: { host: "localhost:8080" }, payload: { username: "owner", password: "owner-password-1" } }));
  ids.a = await addServer("Alpha", 25701);
  ids.b = await addServer("Beta", 25702);
  ids.proxy = await addServer("Gate", 25703, "velocity");
  for (const [name, payload] of Object.entries({
    admin: { role: "admin" }, viewer: { role: "viewer" },
    limited: { role: "viewer", serverScope: "selected", serverRoles: { [ids.a]: "admin" } },
    gatekeeper: { role: "viewer", serverScope: "selected", serverRoles: { [ids.proxy]: "admin" } },
  })) {
    expect((await call(who.owner, "POST", "/api/users", { username: name, password: `${name}-password-1`, ...payload })).statusCode).toBe(200);
    who[name] = session(await app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: `10.0.0.${Object.keys(who).length}`, payload: { username: name, password: `${name}-password-1` } }));
  }
});
afterAll(async () => {
  await app?.close();
  ctx?.database.close();
  await fs.rm(root, { recursive: true, force: true });
});

describe("a session cookie alone", () => {
  it("signs nobody in and hands out no token", async () => {
    const only = { cookie: who.owner.cookie };
    expect((await app.inject({ url: "/api/servers", headers: only })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/auth/state", headers: only })).json()).toMatchObject({ user: null, csrfToken: null });
    expect((await app.inject({ url: "/api/servers", headers: { ...only, "x-csrf-token": who.viewer.csrf } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/auth/download", headers: only, payload: { path: "/api/servers" } })).json().error.code).toBe("csrf");
    expect((await call(who.owner, "GET", "/api/auth/state")).json()).toMatchObject({ user: { username: "owner" }, csrfToken: who.owner.csrf });
  });

  it("is enough for pictures only", async () => {
    expect((await app.inject({ url: `/api/servers/${ids.a}/icon`, headers: { cookie: who.owner.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/servers/${ids.a}/icon` })).statusCode).toBe(401);
  });

  it("opens a download only with a signed link for exactly this address and session", async () => {
    const wanted = `/api/servers/${ids.a}/files/download?path=server.properties`;
    const { url } = (await call(who.owner, "POST", "/api/auth/download", { path: wanted })).json() as { url: string };
    const get = (u: string, s = who.owner) => app.inject({ url: u, headers: { cookie: s.cookie } }).then((r) => r.statusCode);
    expect(await get(url)).toBe(200);
    expect(await get(wanted)).toBe(401);
    expect(await get(url, who.admin)).toBe(401);
    expect(await get(url.replace("server.properties", "logs%2Flatest.log"))).toBe(401);
    expect(await get(url.replace(/ticket=\d+/, `ticket=${Date.now() + 9e8}`))).toBe(401);
    expect((await call(who.owner, "POST", "/api/auth/download", { path: "https://evil.example/" })).statusCode).toBe(400);
    vi.useFakeTimers({ now: Date.now() + 6 * 60_000, toFake: ["Date"] });
    try { expect(await get(url)).toBe(401); } finally { vi.useRealTimers(); }
  });

  it("does not open the live channel", async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const open = (protocols: string[]) => new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, { protocols, headers: { cookie: who.owner.cookie } } as unknown as string[]);
      ws.onmessage = (m) => { ws.close(); resolve(String((JSON.parse(String(m.data)) as { type: string }).type)); };
      ws.onclose = (e) => resolve(String(e.code));
      ws.onerror = () => resolve("error");
    });
    expect(await open(["craftpanel", who.owner.csrf])).toBe("hello");
    expect(await open(["craftpanel", "none"])).toBe("4001");
    expect(await open([])).toBe("4001");
  });
});

describe("routing", () => {
  it("applies the same checks however a path is spelled", async () => {
    const h = { cookie: who.owner.cookie };
    for (const url of [`/%61pi/servers/${ids.a}/stop`, `/ap%69/servers/${ids.a}/stop`]) {
      expect([403, 404]).toContain((await app.inject({ method: "POST", url, headers: h, payload: {} })).statusCode);
      expect([403, 404]).toContain((await app.inject({ method: "POST", url, headers: { ...h, "x-csrf-token": who.owner.csrf, origin: "https://evil.example" }, payload: {} })).statusCode);
    }
  });

  it("does not describe internal errors to strangers", async () => {
    const spy = vi.spyOn(ctx.sessions, "resolve").mockRejectedValue(new Error("SQLITE at /secret/path"));
    try {
      const r = await app.inject({ url: "/api/servers", headers: { cookie: "cp_session=x" } });
      expect(r.statusCode).toBe(500);
      expect(r.body).not.toContain("secret");
    } finally { spy.mockRestore(); }
  });
});

describe("what a role gets to see", () => {
  it("keeps passwords in server.properties from people who can't change it", async () => {
    const seen = (await call(who.viewer, "GET", `/api/servers/${ids.a}/properties`)).body;
    expect(seen).toContain("max-players");
    expect(seen).not.toMatch(/hunter2|topsecret/);
    expect((await call(who.admin, "GET", `/api/servers/${ids.a}/properties`)).body).toContain("hunter2");
    const exported = await call(who.admin, "GET", `/api/servers/${ids.a}/properties/export`);
    expect(exported.body).toMatch(/motd=Alpha/);
    expect(exported.body).not.toMatch(/hunter2|topsecret/);
  });

  it("hides player addresses in logs from people who don't manage players", async () => {
    const log = await call(who.viewer, "GET", `/api/servers/${ids.a}/logs/latest`);
    expect(log.body).toContain("Steve[/•••:50123] logged in");
    expect(log.body).toContain("Done 1.21.11");
    expect((await call(who.admin, "GET", `/api/servers/${ids.a}/logs/latest`)).body).toContain("203.0.113.7");
  });

  it("does not name servers behind a proxy that the user can't see, nor let them take part in it", async () => {
    const body = { backends: [{ serverId: ids.a, name: "alpha" }], order: ["alpha"] };
    await ctx.database.db.update(servers).set({ proxyConfig: JSON.stringify(body) });
    const r = await call(who.gatekeeper, "GET", `/api/servers/${ids.proxy}/proxy`);
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain("Alpha");
    expect(r.body).not.toContain(path.join(root, "servers", "alpha"));
    expect((await call(who.gatekeeper, "POST", `/api/servers/${ids.proxy}/proxy/secret`)).statusCode).not.toBe(200);
  });

  it("lets only somebody who configures CraftPanel name a program as Java", async () => {
    const evil = path.join(root, "servers", "alpha", "java");
    await fs.writeFile(evil, "#!/bin/sh\n", { mode: 0o755 });
    const set = (s: Session, javaPath: string) => call(s, "PATCH", `/api/servers/${ids.a}`, { javaPath });
    expect((await set(who.limited, "/usr/bin/env")).json().error.code).toBe("java_not_listed");
    expect((await set(who.owner, evil)).statusCode).toBe(400);
    expect((await set(who.owner, "java")).statusCode).toBe(400);
  });

  it("asks for a required second factor also when the role comes from one server", async () => {
    await call(who.owner, "PUT", "/api/settings", { twoFactorRoles: ["admin"] });
    try {
      for (const url of ["/api/system", "/api/servers", "/api/assistant", "/api/catalog/software"]) expect((await call(who.limited, "GET", url)).json().error?.code, url).toBe("two_factor_required");
      expect((await call(who.viewer, "GET", "/api/system")).statusCode).toBe(200);
    } finally { await call(who.owner, "PUT", "/api/settings", { twoFactorRoles: [] }); }
  });
});

describe("state from server folders", () => {
  it("is taken over once and never believed again", async () => {
    const dir = path.join(root, "servers", "gate");
    const gate = async () => (await ctx.servers.row(ids.proxy!));
    await ctx.database.db.update(servers).set({ proxyConfig: null, proxySecret: null });
    await fs.writeFile(path.join(dir, ".craftpanel-proxy.json"), JSON.stringify({ backends: [{ serverId: ids.a, name: "alpha" }], onlineMode: true, localOnly: true }));
    expect((await ctx.proxies.config(await gate())).backends.map((b) => b.serverId)).toEqual([ids.a]);
    // What a plugin would write to have CraftPanel hand its files over, or open the proxy to unverified names.
    await fs.writeFile(path.join(dir, ".craftpanel-proxy.json"), JSON.stringify({ backends: [{ serverId: ids.b, name: "beta" }], onlineMode: false, localOnly: false }));
    const kept = await ctx.proxies.config(await gate());
    expect(kept.backends.map((b) => b.serverId)).toEqual([ids.a]);
    expect(kept.onlineMode).toBe(true);
  });
});

describe("guessing", () => {
  it("counts all loopback addresses and a whole IPv6 network as one client", () => {
    expect(rateLimitKey("127.0.0.9")).toBe(rateLimitKey("::1"));
    expect(rateLimitKey("::ffff:127.1.2.3")).toBe("loopback");
    expect(rateLimitKey("2001:db8:0:1::5")).toBe(rateLimitKey("2001:db8:0:1:ffff:1:2:3"));
    expect(rateLimitKey("2001:db8::5")).not.toBe(rateLimitKey("2001:db8:0:1::5"));
    expect(rateLimitKey("192.168.1.2")).not.toBe(rateLimitKey("192.168.1.3"));
  });

  it("slows attempts at one account down without locking it", async () => {
    const t = new LoginThrottle(20);
    for (let i = 0; i < 10; i++) expect(await t.attempt("Steve", async () => null)).toBeNull();
    const started = performance.now();
    const waiting = Array.from({ length: 5 }, () => t.attempt("steve", async () => null));
    await expect(t.attempt("STEVE", async () => "in")).rejects.toMatchObject({ status: 429 });
    await Promise.all(waiting);
    expect(performance.now() - started).toBeGreaterThan(80);
    expect(await t.attempt("alex", async () => "in")).toBe("in");
    expect(await t.attempt("steve", async () => "in")).toBe("in");
  });

  it("stops accepting second factors after too many wrong ones", () => {
    const c = new CodeLimit();
    for (let i = 0; i < 20; i++) { c.check("u"); c.failed("u"); }
    expect(() => c.check("u")).toThrow(/Too many wrong codes/);
    expect(() => c.check("other")).not.toThrow();
  });
});

describe("helpers", () => {
  it("masks addresses and leaves versions, times and names alone", () => {
    expect(maskAddresses("A[/10.0.0.5:4242] B[/[2001:db8::1]:4242] ::1 fe80::1ff:fe23:4567:890a.")).toBe("A[/•••:4242] B[/[•••]:4242] ••• •••.");
    const plain = "[12:00:01] Paper 1.21.11-R0.1 build 26.1.2: dead:beef cafe 999.1.1.1 Done (3.2s)!";
    expect(maskAddresses(plain)).toBe(plain);
  });

  it("recognises its own files in every spelling", () => {
    for (const f of [".craftpanel", "./.craftpanel-map.json", "a/../.craftpanel", "\\.CraftPanel-x", "Forwarding.Secret", "//forwarding.secret"]) expect(isManagedFile(f), f).toBe(true);
    for (const f of ["config/x.yml", "world/.craftpanel", "server.properties"]) expect(isManagedFile(f), f).toBe(false);
  });

  it("finds playit.gg in Geyser's advertised addresses, quickly even in hostile files", () => {
    expect(advertisesPlayit("bedrock:\n  advertise-addresses: [a.b, x.ply.gg:1]\n")).toBe(true);
    expect(advertisesPlayit("bedrock:\n  advertise-addresses:\n    - a.b\n    - x.at.playit.gg\n")).toBe(true);
    expect(advertisesPlayit("bedrock:\n  advertise-addresses: []\n  motd: ply.gg\n")).toBe(false);
    const started = performance.now();
    advertisesPlayit(` advertise-addresses:${"\n - x".repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("keeps the audit log for a year", async () => {
    const add = (days: number) => ctx.database.db.insert(auditLog).values({ action: `old-${days}`, createdAt: Date.now() - days * 86400_000 });
    await add(400);
    await add(300);
    await ctx.activity.prune();
    const actions = (await ctx.database.db.select().from(auditLog)).map((a) => a.action);
    expect(actions).toContain("old-300");
    expect(actions).not.toContain("old-400");
  });
});

describe("storage locations", () => {
  it("must not reach into CraftPanel's data or another server", async () => {
    const base = { name: "X", software: "paper", mcVersion: "1.21.11", memoryMb: 1024, port: 25790, acceptEula: true };
    for (const directory of [path.join(root, "backups", "x"), path.join(root, "x"), path.join(root, "servers", "alpha", "plugins"), path.dirname(root)]) {
      const r = await call(who.owner, "POST", "/api/servers", { ...base, directory });
      expect(r.statusCode, `${directory}: ${r.body}`).toBe(400);
      expect(r.json().error.message, directory).toMatch(/storage location/i);
    }
  });
});

describe("content security policy", () => {
  it("allows a page's own inline scripts and no others", async () => {
    const web = path.join(root, "web");
    await fs.mkdir(path.join(web, "login"), { recursive: true });
    const inline = "self.__next_f=[1]";
    await fs.writeFile(path.join(web, "index.html"), "<script src=\"/a.js\"></script><p>home</p>");
    await fs.writeFile(path.join(web, "login", "index.html"), `<script>${inline}</script><script src="/a.js" async></script><script id="x">${inline}</script>`);
    const policies = pagePolicies(web);
    const home = policies.get(path.join(web, "index.html"))!;
    const login = policies.get(path.join(web, "login", "index.html"))!;
    expect(home).toMatch(/script-src 'self' ;/);
    expect(login.match(/'sha256-[^']+'/g)).toEqual([`'sha256-${crypto.createHash("sha256").update(inline).digest("base64")}'`]);
    for (const policy of [home, login]) {
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy.split(";").find((d) => d.includes("script-src"))).not.toMatch(/unsafe|\*|https?:/);
    }

    const other = await buildApp({ ...ctx, config: { ...ctx.config, webDir: web } } as AppContext, { logger: false });
    try {
      const page = await other.inject({ method: "GET", url: "/login/" });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-security-policy"]).toBe(login);
    } finally { await other.close(); }
  });
});
