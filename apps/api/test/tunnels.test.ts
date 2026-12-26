import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { servers } from "@craftpanel/database";
import { dataLayout } from "@craftpanel/server-runtime";
import type { ServerTunnels } from "@craftpanel/shared";
import { createContext } from "../src/bootstrap";
import { buildApp } from "../src/app";
import type { AppContext } from "../src/context";
import type { AppConfig } from "../src/config";

/** playit.gg's API as far as CraftPanel uses it. */
const cloud = {
  claim: "WaitingForUserVisit",
  createError: null as string | null,
  tunnels: [] as { id: string; port: string; ip: string; enabled: boolean }[],
  calls: [] as { path: string; auth: string | null; body: any }[],
};
const fakeFetch = (async (url: string, init: RequestInit) => {
  const p = new URL(url).pathname;
  const body = JSON.parse(String(init.body));
  cloud.calls.push({ path: p, auth: (init.headers as Record<string, string>).authorization ?? null, body });
  const ok = (data: unknown) => new Response(JSON.stringify({ status: "success", data }));
  const fail = (data: unknown) => new Response(JSON.stringify({ status: "fail", data }));
  const find = () => cloud.tunnels.find((t) => t.id === body.tunnel_id);
  const fields = (config: { fields: { name: string; value: string }[] }) => ({ ip: config.fields.find((f) => f.name === "local_ip")!.value, port: config.fields.find((f) => f.name === "local_port")!.value });
  switch (p) {
    case "/claim/setup": return ok(cloud.claim);
    case "/claim/exchange": return ok({ secret_key: "s3cret" });
    case "/v1/agents/rundata":
      return ok({ tunnels: cloud.tunnels.filter((t) => t.enabled).map((t) => ({ id: t.id, display_address: `${t.id}.joinmc.link`, tunnel_type: "minecraft-java", agent_config: { fields: [{ name: "local_ip", value: t.ip }, { name: "local_port", value: t.port }] } })), pending: [] });
    case "/v1/tunnels/create": {
      if (cloud.createError) return fail(cloud.createError);
      const t = { id: `t${cloud.tunnels.length + 1}`, ...fields(body.origin.data.config), enabled: true };
      cloud.tunnels.push(t);
      return ok({ id: t.id });
    }
    case "/v1/tunnels/config": Object.assign(find()!, fields(body.new_config)); return ok(null);
    case "/tunnels/enable": { const t = find(); if (!t) return fail("TunnelNotFound"); t.enabled = body.enabled; return ok(null); }
    case "/tunnels/delete": cloud.tunnels = cloud.tunnels.filter((t) => t.id !== body.tunnel_id); return ok(null);
  }
  return fail("unexpected");
}) as unknown as typeof fetch;

let root: string;
let ctx: AppContext;
let app: FastifyInstance;
let owner: Record<string, string>;
let admin: Record<string, string>;
const launches: { command: string; args: string[] }[] = [];
const sshOutput = "tcp://abcde-203-0-113-7.run.pinggy-free.link:39787\\r\\n";

async function addServer(name: string, port: number, software: "paper" | "velocity" = "paper") {
  const id = crypto.randomUUID();
  const directory = path.join(root, "servers", id);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "server.properties"), "online-mode=false\n");
  await ctx.database.db.insert(servers).values({ id, name, software, mcVersion: "1.21.4", javaMajor: 21, memoryMb: 1024, directory, port, installState: "installed", jarFile: "server.jar", createdAt: 1, updatedAt: 1 });
  return id;
}
const call = (who: Record<string, string>, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => app.inject({ method, url, payload, headers: who });
const view = async (id: string) => (await call(owner, "GET", `/api/servers/${id}/tunnels`)).json() as ServerTunnels;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cp-tunnels-"));
  const config: AppConfig = { profile: "local", serveWeb: false, logFormat: "json", tls: null, host: "127.0.0.1", port: 0, layout: dataLayout(root), corsOrigins: [], secureCookies: false, trustProxy: false, publicUrl: null, webDir: null, sessionTtlMs: 3600_000, logLevel: "silent", isLoopbackOnly: true };
  // Stand-in for playitd: online with every tunnel of the pretend account after the subscription.
  const agent = (ids: string[]) => `process.stdin.once("data", () => console.log(JSON.stringify({message_kind:"event",data:{event:{type:"lifecycle",data:{state:"running",data:{account_status:"verified",tunnels:${JSON.stringify(ids)}.map((id) => ({id,display_address:id+".joinmc.link",is_disabled:false})),pending_tunnels:[],notices:[]}}}}}))).on("end", () => process.exit(0))`;
  ctx = await createContext(config, {
    tunnels: {
      fetch: fakeFetch,
      agentPath: "playitd",
      claimPollMs: 10,
      launch: (command, args) => {
        launches.push({ command, args });
        return spawn(process.execPath, ["-e", command === "ssh" ? `process.stdout.write("${sshOutput}"); setInterval(() => {}, 1000)` : agent(["t1", "t2", "own"])], { stdio: ["pipe", "pipe", "pipe"] });
      },
    },
  });
  app = await buildApp(ctx, { logger: false });
  await ctx.tunnels.start();
  const session = (r: Awaited<ReturnType<typeof app.inject>>) => ({ cookie: String(r.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": r.json().csrfToken as string });
  owner = session(await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "owner-password-1" } }));
  for (const role of ["admin", "operator"]) await call(owner, "POST", "/api/users", { username: role, password: `${role}-password-1`, role });
  admin = session(await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: "admin-password-1" } }));
});
afterAll(async () => {
  ctx.tunnels.stop();
  await app.close();
  ctx.database.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("internet tunnels", () => {
  let id: string;

  it("needs a linked account, and only the owner links it", async () => {
    id = await addServer("Überlebens-Welt", 25601);
    expect((await call(admin, "PUT", `/api/servers/${id}/tunnels/playit`, { enabled: true })).statusCode).toBe(409);
    expect((await call(admin, "POST", "/api/tunnels/playit/link")).statusCode).toBe(403);
    const operator = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "operator", password: "operator-password-1" } });
    expect((await call({ cookie: String(operator.headers["set-cookie"]).split(";")[0]! }, "GET", `/api/servers/${id}/tunnels`)).statusCode).toBe(403);

    expect((await call(owner, "POST", "/api/tunnels/playit/link")).statusCode).toBe(204);
    const claim = (await view(id)).playit.account.claim!;
    expect(claim.url).toMatch(/^https:\/\/playit\.gg\/claim\/[0-9a-f]{10}$/);
    // Whoever approves the link owns the tunnels, so an administrator doesn't get it.
    expect((await call(admin, "GET", `/api/servers/${id}/tunnels`)).json().playit.account.claim.url).toBeNull();

    cloud.claim = "UserAccepted";
    await vi.waitFor(async () => expect((await view(id)).playit.account).toMatchObject({ linked: true, claim: null }));
    const settings = await call(owner, "GET", "/api/settings");
    expect(settings.body).not.toContain("s3cret");
  });

  it("creates the tunnel, runs the agent and shows the address", async () => {
    expect(launches).toHaveLength(0);
    expect((await call(admin, "PUT", `/api/servers/${id}/tunnels/playit`, { enabled: true })).statusCode).toBe(200);
    await vi.waitFor(async () => expect((await view(id)).playit).toMatchObject({ state: "online", address: "t1.joinmc.link" }));
    const created = cloud.calls.find((c) => c.path === "/v1/tunnels/create")!;
    expect(created.auth).toBe("Agent-Key s3cret");
    expect(created.body).toMatchObject({ name: "CraftPanel berlebens-Welt", ports: { details: "minecraft-java" }, origin: { data: { config: { fields: [{ name: "local_ip", value: "127.0.0.1" }, { name: "local_port", value: "25601" }] } } } });
    expect((await call(owner, "GET", `/api/servers/${id}/network`)).json().addresses.public).toEqual([{ address: "t1.joinmc.link", provider: "playit", label: "Internet (playit.gg)" }]);
    // The key is in a private file, not on the command line.
    expect(launches).toHaveLength(1);
    expect(JSON.stringify(launches)).not.toContain("s3cret");
    const file = launches[0]!.args[1]!;
    expect(await fs.readFile(file, "utf8")).toBe('secret_key = "s3cret"\n');
    if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await view(id)).offlineMode).toBe(true);
  });

  it("follows a changed port", async () => {
    expect((await call(owner, "PUT", `/api/servers/${id}/network`, { mode: "wan", port: 25602, bindAddress: "" })).statusCode).toBe(200);
    await vi.waitFor(() => expect(cloud.tunnels[0]!.port).toBe("25602"));
  });

  it("keeps the tunnel and its address while switched off", async () => {
    const off = (await call(owner, "PUT", `/api/servers/${id}/tunnels/playit`, { enabled: false })).json() as ServerTunnels;
    expect(off.playit).toMatchObject({ state: "off", exists: true });
    expect(cloud.tunnels[0]!.enabled).toBe(false);
    expect((await call(owner, "GET", `/api/servers/${id}/network`)).json().addresses.public).toEqual([]);
    await call(owner, "PUT", `/api/servers/${id}/tunnels/playit`, { enabled: true });
    expect(cloud.tunnels).toHaveLength(1);
    expect(cloud.tunnels[0]!.enabled).toBe(true);
    await vi.waitFor(async () => expect((await view(id)).playit.state).toBe("online"));
  });

  it("adopts a tunnel made at playit.gg and explains refusals", async () => {
    cloud.tunnels.push({ id: "own", ip: "127.0.0.1", port: "25610", enabled: true });
    const second = await addServer("Second", 25610);
    cloud.createError = "RequiresVerifiedAccount";
    await call(owner, "PUT", `/api/servers/${second}/tunnels/playit`, { enabled: true });
    await vi.waitFor(async () => expect((await view(second)).playit.address).toBe("own.joinmc.link"));
    const third = await addServer("Third", 25611);
    const refused = await call(owner, "PUT", `/api/servers/${third}/tunnels/playit`, { enabled: true });
    expect(refused.statusCode).toBe(502);
    expect(refused.json().error).toMatchObject({ message: "playit.gg wants a verified account first" });
    expect((await view(third)).playit.state).toBe("off");
    expect(launches.filter((l) => l.command === "playitd").length).toBeLessThanOrEqual(2);
  });

  it("opens a temporary link and closes it when the port changes", async () => {
    await call(owner, "PUT", `/api/servers/${id}/tunnels/pinggy`, { enabled: true });
    await vi.waitFor(async () => expect((await view(id)).pinggy).toMatchObject({ state: "online", address: "abcde-203-0-113-7.run.pinggy-free.link:39787" }));
    expect((await view(id)).pinggy.expiresAt).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect(launches.at(-1)!.args).toContain("0:127.0.0.1:25602");
    await call(owner, "PUT", `/api/servers/${id}/tunnels/pinggy`, { enabled: false });
    expect((await view(id)).pinggy).toMatchObject({ state: "off", address: null });
  });

  it("stores an own address without its scheme and refuses nonsense", async () => {
    const put = (address: string) => call(owner, "PUT", `/api/servers/${id}/tunnels/manual`, { address });
    expect((await put("tcp://0.tcp.eu.ngrok.io:12345")).json().manual.address).toBe("0.tcp.eu.ngrok.io:12345");
    for (const bad of ["not an address", "https://example.com/x", "host:99999"]) expect((await put(bad)).statusCode).toBe(400);
    expect((await put("")).json().manual.address).toBeNull();
  });

  it("sends players of a Velocity network to the proxy", async () => {
    const proxy = await addServer("Lobby proxy", 25620, "velocity");
    const backend = await addServer("Backend", 25621);
    await fs.writeFile(path.join(root, "servers", proxy, ".craftpanel-proxy.json"), JSON.stringify({ backends: [{ serverId: backend, name: "backend" }] }));
    expect((await view(backend)).behindProxy).toEqual({ id: proxy, name: "Lobby proxy" });
    for (const provider of ["playit", "pinggy"]) expect((await call(owner, "PUT", `/api/servers/${backend}/tunnels/${provider}`, { enabled: true })).statusCode).toBe(409);
  });

  it("unlinking closes every tunnel and deletes the key", async () => {
    expect((await call(owner, "DELETE", "/api/tunnels/playit/link")).statusCode).toBe(204);
    expect((await view(id)).playit).toMatchObject({ state: "off", exists: false, account: { linked: false, agent: { state: "off" } } });
    await expect(fs.stat(path.join(root, "tunnels", "playit.toml"))).rejects.toThrow();
  });
});
