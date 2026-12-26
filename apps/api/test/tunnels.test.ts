import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, serverTunnels, servers } from "@craftpanel/database";
import { dataLayout, TunnelHost, type RuntimeAgent } from "@craftpanel/server-runtime";
import type { ExternalAnswer, ExternalChecker, ExternalServiceId } from "@craftpanel/network";
import type { ServerTunnels } from "@craftpanel/shared";
import { createContext } from "../src/bootstrap";
import { buildApp } from "../src/app";
import type { AppContext } from "../src/context";
import { addonAddress } from "../src/services/tunnels/addon";
import { explainSsh } from "../src/services/tunnels/ssh";
import { TunnelSupervisor } from "../src/services/tunnels/supervisor";
import type { AppConfig } from "../src/config";
import { router as fakeRouter } from "../../../packages/network/test/router";

/** playit.gg's API as far as CraftPanel uses it. */
const cloud = {
  claim: "WaitingForUserVisit",
  createError: null as string | null,
  /** Answers "AgentVersionTooOld" this often, as it does until it has seen the agent online. */
  unseen: 2,
  tunnels: [] as { id: string; port: string; ip: string; enabled: boolean; type?: string; proxy?: string | null }[],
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
      return ok({ agent_id: "agent-1", tunnels: cloud.tunnels.filter((t) => t.enabled).map((t) => ({ id: t.id, display_address: `${t.id}.joinmc.link`, tunnel_type: t.type ?? "minecraft-java", agent_config: { fields: [{ name: "local_ip", value: t.ip }, { name: "local_port", value: t.port }] } })), pending: [] });
    case "/v1/tunnels/create": {
      if (cloud.createError) return fail(cloud.createError);
      // The real service refuses anything that doesn't fit its schema this way.
      if (typeof body.name !== "string" || !body.protocol?.type || !body.endpoint?.type || body.ports || body.origin?.data?.agent_id !== "agent-1") return new Response(JSON.stringify({ status: "error", data: { type: "validation", message: "failed to parse body" } }), { status: 400 });
      if (!launches.some((l) => l.command === "playitd") || cloud.unseen-- > 0) return fail("AgentVersionTooOld");
      const t = { id: `t${cloud.tunnels.length + 1}`, ...fields(body.origin.data.config), enabled: true, type: body.protocol.details as string, proxy: null as string | null };
      cloud.tunnels.push(t);
      return ok({ id: t.id });
    }
    case "/v1/tunnels/config": Object.assign(find()!, fields(body.new_config)); return ok(null);
    case "/tunnels/enable": { const t = find(); if (!t) return fail("TunnelNotFound"); t.enabled = body.enabled; return ok(null); }
    case "/tunnels/proxy/set": find()!.proxy = body.proxy_protocol; return ok(null);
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
let router: Awaited<ReturnType<typeof fakeRouter>>;
const relay = { reachable: false, ngrok: false };
const pinged: string[] = [];
/** What the status services on the internet answer; null: not reachable. */
const outside = { mcstatus: null as ExternalAnswer | null, mcsrvstat: null as ExternalAnswer | null, asked: [] as string[] };
const sshOutput = "tcp://abcde-203-0-113-7.run.pinggy-free.link:39787\\r\\n";

async function addServer(name: string, port: number, software: "paper" | "velocity" | "fabric" = "paper") {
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
  router = await fakeRouter();
  ctx = await createContext(config, {
    tunnels: {
      ssdp: router.ssdp,
      fetch: fakeFetch,
      agentPath: path.join(root, "tunnels", "playitd"),
      claimPollMs: 10,
      createRetryMs: 10,
      probe: async () => relay.reachable,
      tailscale: async () => ({ state: "running", ip: "100.64.0.5", name: "home.tail1.ts.net", devices: 2, online: 1, peers: [{ name: "phone", online: true }], loginUrl: "https://login.tailscale.com/a/secret", expiresAt: null }),
      publicIp: async () => "203.0.113.7",
      external: { ask: async (id: ExternalServiceId, address: string) => { outside.asked.push(address); if (!outside[id]) throw new Error("refused"); return outside[id]; } } as unknown as ExternalChecker,
      ping: async (address) => { pinged.push(address); if (address.startsWith("dead")) throw new Error("no"); return { version: address.startsWith("other") ? "Hub" : "Paper", latencyMs: 42 }; },
      spawn: ((command: string, args: string[], opts: object) => {
        launches.push({ command: path.basename(command), args });
        const last = args.at(-1)!;
        const script = command !== "ssh" ? agent(["t1", "t2", "t3", "own"])
          : last === "tcp" ? (relay.ngrok ? `console.log("Forwarding tcp://${args[args.indexOf("-R") + 1]!.startsWith("0:") ? "0.tcp.eu.ngrok.io:12345" : args[args.indexOf("-R") + 1]!.split(":").slice(0, 2).join(":")}"); setInterval(() => {}, 1000)` : `console.error("v2@connect.ngrok-agent.com: Permission denied (publickey)."); process.exitCode = 255`)
          : last === "vps.example.com" ? `console.error("debug1: remote forward success for: listen 0.0.0.0:25565, connect 127.0.0.1:1"); setInterval(() => {}, 1000)`
          : `process.stdout.write("${sshOutput}"); setInterval(() => {}, 1000)`;
        return spawn(process.execPath, ["-e", script], opts);
      }) as unknown as typeof spawn,
    },
  });
  await fs.mkdir(path.join(root, "tunnels"), { recursive: true });
  await fs.writeFile(path.join(root, "tunnels", "playitd"), "");
  app = await buildApp(ctx, { logger: false });
  await ctx.tunnels.start();
  const session = (r: Awaited<ReturnType<typeof app.inject>>) => ({ cookie: String(r.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": r.json().csrfToken as string });
  owner = session(await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "owner-password-1" } }));
  for (const role of ["admin", "operator"]) await call(owner, "POST", "/api/users", { username: role, password: `${role}-password-1`, role });
  admin = session(await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "admin", password: "admin-password-1" } }));
});
afterAll(async () => {
  await ctx.tunnels.stop();
  router.close();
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
    expect((await call({ cookie: String(operator.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": operator.json().csrfToken }, "GET", `/api/servers/${id}/tunnels`)).statusCode).toBe(403);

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
    expect(created.body).toMatchObject({ name: "CraftPanel berlebens-Welt", protocol: { type: "tunnel-type", details: "minecraft-java" }, origin: { data: { config: { fields: [{ name: "local_ip", value: "127.0.0.1" }, { name: "local_port", value: "25601" }] } } } });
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
    await vi.waitFor(() => expect(cloud.tunnels[0]!.enabled).toBe(true));
    await vi.waitFor(async () => expect((await view(id)).playit.state).toBe("online"));
  });

  it("adopts a tunnel made at playit.gg and explains refusals", async () => {
    cloud.tunnels.push({ id: "own", ip: "127.0.0.1", port: "25610", enabled: true });
    const second = await addServer("Second", 25610);
    cloud.createError = "RequiresVerifiedAccount";
    await call(owner, "PUT", `/api/servers/${second}/tunnels/playit`, { enabled: true });
    await vi.waitFor(async () => expect((await view(second)).playit.address).toBe("own.joinmc.link"));
    const third = await addServer("Third", 25611);
    const toggle = (enabled: boolean) => call(owner, "PUT", `/api/servers/${third}/tunnels/playit`, { enabled });
    await toggle(true);
    await vi.waitFor(async () => expect((await view(third)).playit).toMatchObject({ state: "error", exists: false, message: "playit.gg wants a verified account first" }));
    // Trying again after fixing it.
    cloud.createError = null;
    await toggle(true);
    await vi.waitFor(async () => expect((await view(third)).playit).toMatchObject({ state: "online", exists: true }));
    await call(owner, "DELETE", `/api/servers/${third}/tunnels/playit`);
    expect((await view(third)).playit).toMatchObject({ state: "off", exists: false });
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

  it("opens a tunnel through the own server once and explains a closed firewall", async () => {
    expect((await call(admin, "PUT", "/api/tunnels/vps", { host: "vps.example.com" })).statusCode).toBe(403);
    expect((await call(owner, "PUT", `/api/servers/${id}/tunnels/vps`, { enabled: true })).statusCode).toBe(409);
    for (const bad of [{ host: "-oProxyCommand=x" }, { host: "a b" }, { host: "ok.example.com", user: "Root;" }]) expect((await call(owner, "PUT", "/api/tunnels/vps", bad)).statusCode).toBe(400);
    expect((await call(owner, "PUT", "/api/tunnels/vps", { host: "vps.example.com", address: "play.example.com" })).statusCode).toBe(204);
    await call(owner, "PUT", `/api/servers/${id}/tunnels/vps`, { enabled: true, port: 25565 });
    await vi.waitFor(async () => expect((await view(id)).vps).toMatchObject({ state: "error", message: expect.stringContaining("can't be reached") }));
    await call(owner, "PUT", `/api/servers/${id}/tunnels/vps`, { enabled: false });
    relay.reachable = true;
    const v = await call(owner, "PUT", `/api/servers/${id}/tunnels/vps`, { enabled: true });
    expect(v.statusCode).toBe(200);
    await vi.waitFor(async () => expect((await view(id)).vps).toMatchObject({ state: "online", address: "play.example.com", port: 25565 }));
    // The private key goes through a private file and never reaches the browser.
    const args = launches.at(-1)!.args;
    const key = await fs.readFile(args.find((a) => a.startsWith("IdentityFile="))!.slice("IdentityFile=".length).replace(/"/g, ""), "utf8");
    expect(key).toContain("OPENSSH PRIVATE KEY");
    for (const url of ["/api/settings", `/api/servers/${id}/tunnels`]) expect((await call(owner, "GET", url)).body).not.toContain("PRIVATE KEY");
    const other = await addServer("Other", 25640);
    expect((await call(owner, "PUT", `/api/servers/${other}/tunnels/vps`, { enabled: true, port: 25565 })).statusCode).toBe(409);
    expect((await call(owner, "DELETE", "/api/tunnels/vps")).statusCode).toBe(204);
    expect((await view(id)).vps).toMatchObject({ state: "off", config: null });
  });

  it("explains that ngrok needs the key, and connects once it has it", async () => {
    await call(owner, "PUT", `/api/servers/${id}/tunnels/ngrok`, { enabled: true });
    await vi.waitFor(async () => expect((await view(id)).ngrok).toMatchObject({ state: "error", message: "ngrok doesn't know CraftPanel's key" }));
    await call(owner, "PUT", `/api/servers/${id}/tunnels/ngrok`, { enabled: false });
    relay.ngrok = true;
    await call(owner, "PUT", `/api/servers/${id}/tunnels/ngrok`, { enabled: true });
    await vi.waitFor(async () => expect((await view(id)).ngrok).toMatchObject({ state: "online", address: "0.tcp.eu.ngrok.io:12345" }));
    expect((await view(id)).ssh.publicKey).toMatch(/^ssh-ed25519 /);
    // An address reserved at ngrok, and back to a random one.
    const put = (address: string) => call(owner, "PUT", `/api/servers/${id}/tunnels/ngrok`, { enabled: true, address });
    for (const bad of ["1.tcp.ngrok.io", "-R:1", "a b:1", "0:0:1"]) expect((await put(bad)).statusCode).toBe(400);
    await put("tcp://1.tcp.eu.ngrok.io:20000");
    await vi.waitFor(async () => expect((await view(id)).ngrok).toMatchObject({ state: "online", address: "1.tcp.eu.ngrok.io:20000", reserved: "1.tcp.eu.ngrok.io:20000" }));
    await put("");
    await vi.waitFor(async () => expect((await view(id)).ngrok).toMatchObject({ state: "online", address: "0.tcp.eu.ngrok.io:12345", reserved: null }));
  });

  it("explains ngrok's own error codes", () => {
    expect(explainSsh("ngrok", ["ERROR: You must add a credit or debit card before you can use TCP endpoints.", "", "ERR_NGROK_8013"], null)).toMatchObject({ message: expect.stringContaining("ERR_NGROK_8013"), hint: expect.stringContaining("Billing") });
    expect(explainSsh("ngrok", ["ERROR: x", "ERR_NGROK_999"], null).hint).toContain("ngrok.com/docs/errors/err_ngrok_999");
  });

  it("asks services on the internet, with a second opinion only when needed", async () => {
    const check = (target: string, headers = owner) => call(headers, "POST", `/api/servers/${id}/network/check-from-outside`, { target });
    const said = (online: boolean, x = {}) => ({ online, checkedAt: Date.now(), expiresAt: Date.now() + 60_000, version: online ? "Paper" : null, motd: null, players: null, ...x });
    const names = (r: { json: () => { services: { name: string }[] } }) => r.json().services.map((s) => s.name);
    expect((await check("vps")).json()).toMatchObject({ state: "offline", message: "The server isn't running", services: [] });
    expect((await check("evil.example")).statusCode).toBe(400);
    expect(outside.asked).toEqual([]);
    const status = vi.spyOn(ctx.servers.agent, "status").mockReturnValue("running");
    try {
      expect((await check("vps")).statusCode).toBe(409);
      // One yes is enough.
      outside.mcstatus = said(true);
      const port = (await ctx.servers.row(id)).port;
      const yes = await check("public");
      expect(yes.json()).toMatchObject({ state: "online", address: `203.0.113.7:${port}`, services: [{ name: "mcstatus.io", result: "online" }] });
      expect(names(yes)).toHaveLength(1);
      // A no, a refusal and an old answer.
      outside.mcstatus = said(false);
      outside.mcsrvstat = said(true, { checkedAt: Date.now() - 200_000 });
      const no = await check("public");
      expect(names(no)).toEqual(["mcstatus.io", "mcsrvstat.us"]);
      expect(no.json()).toMatchObject({ state: "offline", hint: expect.stringContaining("router") });
      outside.mcsrvstat = said(true);
      expect((await check("public")).json().state).toBe("online");
      outside.mcstatus = null;
      expect((await check("public")).json()).toMatchObject({ state: "online", services: [{ result: "unavailable" }, { result: "online" }] });
      outside.mcsrvstat = null;
      expect((await check("public")).json()).toMatchObject({ state: "unknown", hint: expect.stringContaining("nothing about your server") });
      // From before the start.
      await ctx.database.db.update(servers).set({ startedAt: Date.now() }).where(eq(servers.id, id));
      outside.mcstatus = outside.mcsrvstat = said(false, { checkedAt: Date.now() - 30_000 });
      expect((await check("public")).json()).toMatchObject({ state: "unknown", message: expect.stringContaining("before the server started") });
      // Another server at the address; an own address may lead through a proxy.
      outside.mcstatus = said(true, { version: "Hub 1.8" });
      expect((await check("public")).json()).toMatchObject({ state: "other", hint: expect.stringContaining("Hub 1.8") });
      await call(owner, "PUT", `/api/servers/${id}/tunnels/manual`, { address: "play.example.com" });
      expect((await check("manual")).json().state).toBe("online");
      // Nothing to ask the internet about.
      outside.asked.length = 0;
      for (const local of ["192.168.1.5:25565", "100.64.0.5", "localhost"]) {
        await call(owner, "PUT", `/api/servers/${id}/tunnels/manual`, { address: local });
        expect((await check("manual")).json()).toMatchObject({ state: "offline", message: expect.stringContaining("own network") });
      }
      expect(outside.asked).toEqual([]);
    } finally {
      status.mockRestore();
      await ctx.database.db.update(servers).set({ startedAt: null }).where(eq(servers.id, id));
      await call(owner, "PUT", `/api/servers/${id}/tunnels/manual`, { address: "" });
      pinged.length = 0;
    }
  });

  it("tests an address from outside, and only the server's own", async () => {
    const test = (provider: string, server = id) => call(owner, "POST", `/api/servers/${server}/tunnels/test`, { provider });
    expect((await test("vps")).statusCode).toBe(409);
    expect((await test("https://evil.example")).statusCode).toBe(400);
    expect((await test("ngrok")).json()).toMatchObject({ ok: false, message: "The server isn't running" });
    expect(pinged).toEqual([]);
    const status = vi.spyOn(ctx.servers.agent, "status").mockReturnValue("running");
    try {
      expect((await test("ngrok")).json()).toMatchObject({ ok: true, latencyMs: 42 });
      await call(owner, "PUT", `/api/servers/${id}/tunnels/manual`, { address: "dead.example.com" });
      expect((await test("manual")).json()).toMatchObject({ ok: false, hint: expect.stringContaining("tunnel program") });
      expect(pinged).toEqual(["0.tcp.eu.ngrok.io:12345", expect.stringMatching(/^127\.0\.0\.1:\d+$/), "dead.example.com"]);
      // A service that answers in the server's place, and Minekube's copy of an old answer.
      const at = (provider: "ngrok" | "minekube", address: string) => vi.spyOn(ctx.tunnels, "publicAddresses").mockResolvedValueOnce([{ provider, address, label: "" }]);
      at("ngrok", "other.example.com");
      expect((await test("ngrok")).json()).toMatchObject({ ok: false, message: "Something else answers at other.example.com" });
      at("minekube", "x.play.minekube.net");
      expect((await test("minekube")).json()).toMatchObject({ ok: true, latencyMs: null, hint: expect.stringContaining("only joining proves") });
    } finally {
      status.mockRestore();
      await call(owner, "PUT", `/api/servers/${id}/tunnels/manual`, { address: "" });
    }
  });

  it("real player addresses: only with tunnels that send them, and only on this computer", async () => {
    const put = (name: string, enabled: boolean) => call(owner, "PUT", `/api/servers/${id}/tunnels/${name}`, { enabled });
    expect((await put("real-ips", true)).json().error.message).toContain("ngrok");
    await put("ngrok", false);
    expect((await put("real-ips", true)).json()).toMatchObject({ realIps: { enabled: true, restart: false } });
    expect((await call(owner, "GET", `/api/servers/${id}/network`)).json().bindAddress).toBe("127.0.0.1");
    expect((await call(owner, "PUT", `/api/servers/${id}/network`, { mode: "wan", port: 25602, bindAddress: "" })).statusCode).toBe(409);
    for (const other of ["ngrok", "upnp"]) expect((await put(other, true)).statusCode).toBe(409);
    // Applied together with the server's own setting, at its start.
    expect(cloud.tunnels[0]!.proxy ?? null).toBeNull();
    const start = async () => { for (const hook of ctx.servers.hooks.beforeStart) await hook(await ctx.servers.row(id)); };
    await start();
    const paper = path.join(root, "servers", id, "config", "paper-global.yml");
    expect(await fs.readFile(paper, "utf8")).toBe("proxies:\n  proxy-protocol: true\n");
    await vi.waitFor(() => expect(cloud.tunnels[0]!.proxy).toBe("proxy-protocol-v2"));
    await put("pinggy", true);
    await vi.waitFor(async () => expect((await view(id)).pinggy.state).toBe("online"));
    expect(launches.at(-1)!.args.at(-1)).toBe("x:haproxy:v2");
    await put("real-ips", false);
    expect((await call(owner, "GET", `/api/servers/${id}/network`)).json().bindAddress).toBe("");
    await start();
    expect(await fs.readFile(paper, "utf8")).toBe("proxies:\n  proxy-protocol: false\n");
    await vi.waitFor(() => expect(cloud.tunnels[0]!.proxy).toBeNull());
    // Pinggy fixes the setting when it connects.
    await vi.waitFor(async () => expect((await view(id)).pinggy.state).toBe("error"));
    const fabric = await addServer("Mods", 25650, "fabric");
    expect((await view(fabric)).realIps.unsupported).toMatch(/Fabric/);
  });

  it("asks the router only when switched on, and takes back only its own rules", async () => {
    const home = await addServer("Home", 25660);
    const upnp = async (enabled: boolean) => (await call(owner, "PUT", `/api/servers/${home}/tunnels/upnp`, { enabled })).json() as ServerTunnels;
    expect(router.mappings.size).toBe(0);
    expect((await upnp(true)).upnp).toMatchObject({ state: "online", address: "203.0.113.9:25660" });
    expect([...router.mappings.keys()]).toEqual(["TCP 25660"]);
    // Bedrock players need their port for both protocols.
    await ctx.database.db.update(serverTunnels).set({ bedrockPort: 19140 }).where(eq(serverTunnels.serverId, home));
    await ctx.tunnels.upnp.follow(await ctx.servers.row(home));
    expect([...router.mappings.keys()].sort()).toEqual(["TCP 19140", "TCP 25660", "UDP 19140"]);
    expect((await upnp(false)).upnp.state).toBe("off");
    expect(router.mappings.size).toBe(0);

    router.mappings.set("TCP 25660", { client: "192.168.1.77", port: "25660", lease: "0", description: "CraftPanel 25660" });
    expect((await upnp(true)).upnp).toMatchObject({ state: "error", message: expect.stringContaining("192.168.1.77") });
    await upnp(false);
    expect(router.mappings.size).toBe(1);
    router.mappings.clear();
  });

  it("picks up the address e4mc writes to the log", async () => {
    const mods = await addServer("Mods 2", 25651, "fabric");
    expect((await view(mods)).e4mc).toMatchObject({ state: "off", installed: false });
    expect((await view(id)).e4mc).toBeNull();
    expect((await view(mods)).minekube).toBeNull();
    expect((await view(id)).minekube).toMatchObject({ state: "off", installed: false });
    expect((await call(owner, "PUT", `/api/servers/${mods}/tunnels/minekube`, { enabled: true })).statusCode).toBe(409);
    for (const line of ["[15:47:40 INFO]: [connect] Your public address: heather-romy.play.minekube.net", "[15:47:40 INFO] [connect]: Your public address: heather-romy.play.minekube.net"]) expect(addonAddress("minekube", line)).toBe("heather-romy.play.minekube.net");
    for (const said of ["[12:00:00 INFO]: <P> Your public address: x.play.minekube.net", "[connect] Your public address: evil.example.com"]) expect(addonAddress("minekube", said)).toBeNull();
    expect(addonAddress("e4mc", "[12:00:00] [quic/INFO]: Domain assigned: brave-fox.eu.e4mc.link")).toBe("brave-fox.eu.e4mc.link");
    for (const said of ["[12:00:00] [Server thread/INFO]: <P> Domain assigned: x.e4mc.link", "[12:00:00] [Server thread/INFO]: <P> ]: Domain assigned: x.e4mc.link", "Domain assigned: evil.example.com"]) expect(addonAddress("e4mc", said)).toBeNull();
  });

  it("shows Tailscale and says who can't have Bedrock players", async () => {
    expect((await view(id)).tailscale).toMatchObject({ state: "running", ip: "100.64.0.5", loginUrl: "https://login.tailscale.com/a/secret" });
    expect((await call(admin, "GET", `/api/servers/${id}/tunnels`)).json().tailscale.loginUrl).toBeNull();
    expect((await view(id)).bedrock).toMatchObject({ unsupported: null, enabled: false });
    expect((await call(owner, "PUT", `/api/servers/${id}/tunnels/playit-bedrock`, { enabled: true })).statusCode).toBe(409);
  });

  it("unlinking closes every tunnel and deletes the key", async () => {
    expect((await call(owner, "DELETE", "/api/tunnels/playit/link")).statusCode).toBe(204);
    expect((await view(id)).playit).toMatchObject({ state: "off", exists: false, account: { linked: false, agent: { state: "off" } } });
    await expect(fs.stat(path.join(root, "tunnels", "private", "playit"))).rejects.toThrow();
  });
});

describe("tunnels in the runtime", () => {
  it("stay open for the next dashboard, which picks them up unless nobody wants them", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cp-supervisor-"));
    const runtime = new TunnelHost(dir, { spawn: ((_c: string, _a: string[], opts: object) => spawn(process.execPath, ["-e", `console.log("address here"); setInterval(() => {}, 1000)`], opts)) as unknown as typeof spawn });
    const agent = { tunnelRunner: runtime } as unknown as RuntimeAgent;
    const dashboard = () => { const lines: string[] = []; return { sup: new TunnelSupervisor(agent, dir), lines, handler: { line: (l: { text: string }) => void lines.push(l.text), exit: () => undefined } }; };
    try {
      const first = dashboard();
      expect(first.sup.persistent).toBe(true);
      await first.sup.run("pinggy-1", "k", { program: "ssh", args: [], keep: ["address"] }, first.handler);
      await vi.waitFor(() => expect(first.lines).toEqual(["address here"]));
      await first.sup.stop(false);
      const next = dashboard();
      expect(next.sup.ids()).toEqual(["pinggy-1"]);
      expect(next.sup.adopt("pinggy-1", "other settings", next.handler)).toBe(false);
      expect(next.sup.adopt("pinggy-1", "k", next.handler)).toBe(true);
      expect(next.lines).toEqual(["address here"]);
      await next.sup.closeUnclaimed();
      expect(next.sup.ids()).toEqual(["pinggy-1"]);
      await dashboard().sup.closeUnclaimed();
      expect(runtime.list().filter((t) => t.running)).toEqual([]);
    } finally {
      await runtime.shutdown();
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
