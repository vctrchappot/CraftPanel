import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { servers, serverTunnels } from "@craftpanel/database";
import { dataLayout } from "@craftpanel/server-runtime";
import type { ApplicationTunnelInfo } from "@craftpanel/shared";
import { router as fakeRouter } from "../../../packages/network/test/router";
import { buildApp } from "../src/app";
import { createContext } from "../src/bootstrap";
import type { AppContext } from "../src/context";
import { FakeEngine } from "./fake-engine";

let root: string;
let ctx: AppContext;
let app: FastifyInstance;
let id: string;
let router: Awaited<ReturnType<typeof fakeRouter>>;
const headers: Record<string, Record<string, string>> = {};
const relay = { reachable: false };
const launches: string[][] = [];
/** SSH processes of the application that still run; the game server has its own. */
let open = 0;

const call = (method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: object, who = "owner") => app.inject({ method, url: `/api${url}`, payload, headers: headers[who] });
const set = (body: object, who?: string) => call("PUT", `/applications/${id}/tunnels`, body, who);
const tunnels = async () => (await call("GET", `/applications/${id}/tunnels`)).json().tunnels as ApplicationTunnelInfo[];
const port = (container: number, host: number, protocol: "tcp" | "udp", exposure: "local" | "network") => ({ container, host, protocol, exposure });
const definition = (ports: object[]) => ({ services: [{ name: "app", image: "demo:1", ports }] });
const configure = async (ports: object[]) => {
  expect((await call("PUT", `/applications/${id}`, { definition: definition(ports) })).statusCode).toBe(200);
  await vi.waitFor(async () => expect((await call("GET", `/applications/${id}`)).json()).toMatchObject({ status: "running", ports }));
};
const [WEB, DB, GAME] = [port(80, 28080, "tcp", "network"), port(3306, 23306, "tcp", "local"), port(30000, 30990, "udp", "network")];

beforeAll(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-app-tunnels-"));
  router = await fakeRouter();
  ctx = await createContext({ profile: "local", serveWeb: false, logFormat: "json", tls: null, host: "127.0.0.1", port: 0, layout: dataLayout(root), corsOrigins: [], secureCookies: false, trustProxy: false, publicUrl: null, webDir: null, sessionTtlMs: 3600_000, logLevel: "silent", isLoopbackOnly: true }, {
    engine: new FakeEngine(), applications: { settleMs: 5, pollMs: 5 },
    tunnels: {
      ssdp: router.ssdp,
      probe: async () => relay.reachable,
      spawn: ((_command: string, args: string[], opts: object) => {
        const mine = args.some((a) => a.includes("127.0.0.1:28080"));
        if (mine) { launches.push(args); open++; }
        const child = spawn(process.execPath, ["-e", `console.error("debug1: remote forward success for: listen 0.0.0.0:1, connect 127.0.0.1:1"); setInterval(() => {}, 1000)`], opts);
        child.once("exit", () => { if (mine) open--; });
        return child;
      }) as unknown as typeof spawn,
    },
  });
  app = await buildApp(ctx, { logger: false });
  const session = (r: Awaited<ReturnType<typeof app.inject>>) => ({ cookie: String(r.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": r.json().csrfToken as string });
  headers.owner = session(await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "owner-password-1" } }));
  await call("POST", "/users", { username: "operator", password: "operator-password-1", role: "operator" });
  headers.operator = session(await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "operator", password: "operator-password-1" } }));
  await call("PUT", "/applications/state", { enabled: true });
  id = (await call("POST", "/applications", { name: "Shop", source: "image", definition: definition([WEB, DB, GAME]) })).json().id;
  await vi.waitFor(async () => expect((await call("GET", `/applications/${id}`)).json().status).toBe("running"));
});
afterAll(async () => {
  ctx.applicationTunnels.reset();
  ctx.applications.stop();
  await ctx.tunnels.stop();
  router.close();
  await app.close();
  ctx.database.close();
  await fsp.rm(root, { recursive: true, force: true });
});

it("opens ports only where that makes sense, and only for people who may", async () => {
  expect((await set({ port: "tcp:28080", provider: "upnp", enabled: true }, "operator")).statusCode).toBe(403);
  expect((await set({ port: "tcp:1", provider: "upnp", enabled: true })).statusCode).toBe(404);
  expect((await set({ port: "tcp:23306", provider: "upnp", enabled: true })).json().error.message).toMatch(/only open to this computer/);
  expect((await set({ port: "tcp:28080", provider: "vps", enabled: true })).json().error.message).toMatch(/Set up your own server first/);
  expect((await set({ port: "tcp:28080", provider: "manual", enabled: true, address: "a b" })).statusCode).toBe(400);
  expect(await tunnels()).toEqual([]);
  expect(router.mappings.size).toBe(0);
});

it("forwards TCP and UDP on the router, and takes back only its own rules", async () => {
  await set({ port: "tcp:28080", provider: "upnp", enabled: true });
  await set({ port: "udp:30990", provider: "upnp", enabled: true });
  expect(await tunnels()).toMatchObject([{ port: "tcp:28080", state: "online", address: "203.0.113.9:28080" }, { port: "udp:30990", state: "online" }]);
  expect([...router.mappings.keys()].sort()).toEqual(["TCP 28080", "UDP 30990"]);
  await set({ port: "tcp:28080", provider: "upnp", enabled: false });
  expect([...router.mappings.keys()]).toEqual(["UDP 30990"]);

  router.mappings.set("TCP 28080", { client: "192.168.1.77", port: "28080", lease: "0", description: "NAS" });
  await set({ port: "tcp:28080", provider: "upnp", enabled: true });
  expect((await tunnels()).find((t) => t.port === "tcp:28080")).toMatchObject({ state: "error", message: expect.stringContaining("192.168.1.77") });
  await set({ port: "tcp:28080", provider: "upnp", enabled: false });
  expect(router.mappings.get("TCP 28080")?.description).toBe("NAS");
});

it("uses the relay of the game servers without taking their ports", async () => {
  await ctx.database.db.insert(servers).values({ id: "s1", name: "Survival", software: "paper", mcVersion: "1.21.4", javaMajor: 21, memoryMb: 1024, directory: path.join(root, "servers", "s1"), port: 25565, installState: "installed", createdAt: 1, updatedAt: 1 });
  await ctx.database.db.insert(serverTunnels).values({ serverId: "s1", vpsEnabled: true });
  expect((await call("PUT", "/tunnels/vps", { host: "vps.example.com", address: "play.example.com" })).statusCode).toBe(204);
  expect((await set({ port: "udp:30990", provider: "vps", enabled: true })).json().error.message).toMatch(/only TCP/);
  expect((await set({ port: "tcp:28080", provider: "vps", enabled: true, publicPort: 25565 })).json().error.message).toMatch(/already used by "Survival"/);

  await set({ port: "tcp:28080", provider: "vps", enabled: true, publicPort: 8443 });
  const vps = async () => (await tunnels()).find((t) => t.provider === "vps");
  await vi.waitFor(async () => expect(await vps()).toMatchObject({ state: "error", message: expect.stringMatching(/port 8443 on your server can't be reached/) }));
  expect(launches.at(-1)!.join(" ")).toContain("8443:127.0.0.1:28080");
  relay.reachable = true;
  await set({ port: "tcp:28080", provider: "vps", enabled: true, publicPort: 8443 });
  await vi.waitFor(async () => expect(await vps()).toMatchObject({ state: "online", address: "play.example.com:8443", publicPort: 8443 }));
  expect(open).toBe(1);
});

it("closes what is no longer published, and everything while the section is off", async () => {
  await configure([WEB, DB, port(30000, 30991, "udp", "network")]);
  await vi.waitFor(async () => expect((await tunnels()).map((t) => t.port)).toEqual(["tcp:28080"]));
  expect([...router.mappings.keys()]).toEqual(["TCP 28080"]); // the NAS

  await call("PUT", "/applications/state", { enabled: false });
  await vi.waitFor(() => expect(open).toBe(0));
  await call("PUT", "/applications/state", { enabled: true });
  await vi.waitFor(async () => expect((await tunnels())[0]).toMatchObject({ state: "online", address: "play.example.com:8443" }));
  expect(open).toBe(1);

  expect((await call("DELETE", `/applications/${id}?backup=0`)).statusCode).toBe(204);
  await vi.waitFor(() => expect(open).toBe(0));
});
