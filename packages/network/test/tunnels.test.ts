import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { router } from "./router";
import { addMapping, createSshKey, deleteMapping, externalAddress, findGateway, parseGateway, getMapping, ngrokSshArgs, parsePlayitMessage, parseTailscaleStatus, parseTcpAddress, pinggySshArgs, pingMinecraft, splitAddress, PlayitApi, playitAsset, sshReason, vpsSetupScript, vpsSshArgs } from "../src";

describe("ssh tunnels", () => {
  const known = "C:\\Program Data\\100%\\known_hosts";
  const target = { host: "127.0.0.1", port: 25570 };
  it("Pinggy: forwards only the given port and ignores the user's SSH setup", () => {
    const args = pinggySshArgs(target, { knownHostsFile: known });
    expect(args.slice(-3)).toEqual(["-R", "0:127.0.0.1:25570", "tcp@free.pinggy.io"]);
    expect(args.slice(0, 2)).toEqual(["-F", "none"]);
    expect(args).toContain("PubkeyAuthentication=no");
    expect(args).toContain('UserKnownHostsFile="C:/Program Data/100%%/known_hosts"');
    expect(pinggySshArgs({ host: "fd00::5", port: 1 }, { knownHostsFile: "k", proxyProtocol: true }).slice(-3)).toEqual(["0:[fd00::5]:1", "tcp@free.pinggy.io", "x:haproxy:v2"]);
  });
  it("ngrok and an own server get CraftPanel's key and nothing else", () => {
    for (const args of [ngrokSshArgs(target, { knownHostsFile: known, keyFile: "{file:key}" }), vpsSshArgs(target, { host: "vps.example.com", sshPort: 2222, user: "tunnel", address: "" }, 25565, { knownHostsFile: known, keyFile: "{file:key}" })]) {
      expect(args).toEqual(expect.arrayContaining(["IdentityFile={file:key}", "IdentitiesOnly=yes", "IdentityAgent=none", "BatchMode=yes"]));
      expect(args).not.toContain("PubkeyAuthentication=no");
    }
    const vps = vpsSshArgs(target, { host: "vps.example.com", sshPort: 2222, user: "tunnel", address: "" }, 25565, { knownHostsFile: "k", keyFile: "k" });
    expect(vps.slice(-7)).toEqual(["-N", "-R", "*:25565:127.0.0.1:25570", "-l", "tunnel", "--", "vps.example.com"]);
    expect(vps[vps.indexOf("-p") + 1]).toBe("2222");
  });
  it("reads the address", () => {
    expect(parseTcpAddress("Your tunnel will expire in 60 minutes. https://dashboard.pinggy.io")).toBeNull();
    expect(parseTcpAddress("tcp://abcde-203-0-113-7.run.pinggy-free.link:39787")).toBe("abcde-203-0-113-7.run.pinggy-free.link:39787");
    expect(parseTcpAddress("Forwarding   tcp://0.tcp.eu.ngrok.io:12345 -> localhost:25565")).toBe("0.tcp.eu.ngrok.io:12345");
  });
  it("finds the line that explains a failure", () => {
    expect(sshReason(["Warning: Permanently added 'x' (RSA) to the list of known hosts.", "v2@connect.ngrok-agent.com: Permission denied (publickey).", "debug1: Exit status 255", ""])).toBe("Permission denied (publickey).");
    expect(sshReason(["ssh: connect to host 203.0.113.7 port 22: Connection refused"])).toBe("connect to host 203.0.113.7 port 22: Connection refused");
    expect(sshReason(["debug1: x"])).toBeNull();
  });
  it("makes keys OpenSSH can read", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-key-"));
    try {
      const key = createSshKey();
      expect(key.publicKey).toMatch(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA[A-Za-z0-9+/]+ craftpanel$/);
      if (process.platform === "win32") return; // the permission check needs an ACL there; tunnel-host.test.ts covers it
      fs.writeFileSync(path.join(dir, "id"), key.privateKey, { mode: 0o600 });
      expect(execFileSync("ssh-keygen", ["-y", "-f", path.join(dir, "id")], { encoding: "utf8" }).trim()).toBe(key.publicKey);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return t.skip();
      throw err;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("the setup script contains the key and refuses anything else", () => {
    const key = createSshKey().publicKey;
    expect(vpsSetupScript(key)).toContain(`echo 'restrict,port-forwarding ${key}'`);
    expect(() => vpsSetupScript("ssh-ed25519 AAAA'; rm -rf / #")).toThrow();
  });
});

describe("server list ping", () => {
  const answer = async (reply: Buffer[]) => {
    const server = net.createServer((s) => {
      s.on("error", () => undefined);
      s.once("data", async () => { for (const part of reply) { s.write(part); await new Promise((r) => setTimeout(r, 5)); } });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { address: `127.0.0.1:${(server.address() as net.AddressInfo).port}`, close: () => server.close() };
  };
  it("reads an answer that arrives in pieces, and refuses anything else", async () => {
    const json = Buffer.from(JSON.stringify({ version: { name: "Paper 1.21.4" }, description: "x".repeat(200) }));
    const v = (n: number) => Buffer.from([(n & 0x7f) | 0x80, n >> 7]);
    const full = Buffer.concat([v(json.length + 3), Buffer.from([0]), v(json.length), json]);
    const good = await answer([full.subarray(0, 1), full.subarray(1, 50), full.subarray(50)]);
    const web = await answer([Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n".repeat(10))]);
    const silent = await answer([]);
    try {
      expect(await pingMinecraft(good.address)).toMatchObject({ version: "Paper 1.21.4", latencyMs: expect.any(Number) });
      await expect(pingMinecraft(web.address)).rejects.toThrow();
      await expect(pingMinecraft(silent.address, { timeoutMs: 100 })).rejects.toThrow("no answer in time");
    } finally { for (const s of [good, web, silent]) s.close(); }
  });
  it("splits addresses", () => {
    expect([splitAddress("a.example"), splitAddress("a.example:1"), splitAddress("[fd00::1]:2")]).toEqual([{ host: "a.example", port: null }, { host: "a.example", port: 1 }, { host: "fd00::1", port: 2 }]);
  });
});

describe("tailscale", () => {
  it("reduces the status to what is shown", () => {
    const raw = { BackendState: "Running", Self: { DNSName: "home.tail1234.ts.net.", TailscaleIPs: ["100.101.102.103", "fd7a:115c:a1e0::1"] }, Peer: { a: { Online: true }, b: { Online: false } }, CurrentTailnet: { MagicDNSEnabled: true } };
    expect(parseTailscaleStatus(JSON.stringify(raw))).toEqual({ state: "running", ip: "100.101.102.103", name: "home.tail1234.ts.net", devices: 2, online: 1, peers: [], loginUrl: null, expiresAt: null });
    expect(parseTailscaleStatus(JSON.stringify({ BackendState: "NeedsLogin", Self: null, Peer: null }))).toEqual({ state: "login", ip: null, name: null, devices: 0, online: 0, peers: [], loginUrl: null, expiresAt: null });
    const login = (AuthURL: string) => parseTailscaleStatus(JSON.stringify({ BackendState: "NeedsLogin", AuthURL }))!.loginUrl;
    expect(login("https://login.tailscale.com/a/1")).toBe("https://login.tailscale.com/a/1");
    for (const bad of ["https://login.tailscale.com.evil.example/a", "javascript:alert(1)", ""]) expect(login(bad)).toBeNull();
    expect(parseTailscaleStatus(JSON.stringify({ ...raw, Self: { ...raw.Self, KeyExpiry: "2027-01-01T00:00:00Z" }, Peer: { a: { DNSName: "zeta.t.ts.net.", Online: true }, b: { HostName: "Alpha" } } }))).toMatchObject({ expiresAt: Date.UTC(2027, 0, 1), peers: [{ name: "zeta", online: true }, { name: "Alpha", online: false }] });
    expect(parseTailscaleStatus(JSON.stringify({ ...raw, BackendState: "Stopped" }))).toMatchObject({ state: "stopped", ip: null });
    for (const bad of ["", "null", "{}", "The Tailscale GUI failed to start"]) expect(parseTailscaleStatus(bad)).toBeNull();
  });
});

describe("UPnP", () => {
  it("reads a hostile description quickly", () => {
    const started = performance.now();
    for (const xml of ["<service>".repeat(7000), "<serviceType " + " ".repeat(64_000), `<service><serviceType>${" ".repeat(64_000)}`, "<a:".repeat(20_000)]) expect(parseGateway(xml, "http://192.168.1.1/")).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });
  const mapping = { protocol: "TCP" as const, externalPort: 25565, internalPort: 25565, internalClient: "127.0.0.1", description: "CraftPanel <Test>" };
  it("finds the router, adds, reads and removes a port", async () => {
    const r = await router();
    try {
      const g = await findGateway({ ssdp: r.ssdp });
      expect(g).toMatchObject({ localAddress: "127.0.0.1", serviceType: "urn:schemas-upnp-org:service:WANIPConnection:1" });
      expect(await externalAddress(g)).toBe("203.0.113.9");
      expect(await getMapping(g, "TCP", 25565)).toBeNull();
      expect(await addMapping(g, mapping, 3600)).toBe(true);
      expect(await getMapping(g, "TCP", 25565)).toMatchObject({ client: "127.0.0.1", port: 25565 });
      r.mappings.get("TCP 25565")!.client = "192.168.1.77";
      await expect(addMapping(g, mapping, 3600)).rejects.toMatchObject({ code: "718" });
      await deleteMapping(g, "TCP", 25565);
      await deleteMapping(g, "TCP", 25565);
      expect(r.mappings.size).toBe(0);
    } finally { r.close(); }
  });
  it("copes with routers that only know permanent mappings", async () => {
    const r = await router({ permanentOnly: true });
    try {
      expect(await addMapping(await findGateway({ ssdp: r.ssdp }), mapping, 3600)).toBe(false);
      expect(r.mappings.get("TCP 25565")!.lease).toBe("0");
    } finally { r.close(); }
  });
  it("ignores a router that points somewhere else, and reports none", async () => {
    const r = await router({ controlUrl: "http://198.51.100.1/ctl" });
    try { await expect(findGateway({ ssdp: r.ssdp })).rejects.toMatchObject({ code: "no-router" }); } finally { r.close(); }
    await expect(findGateway({ ssdp: r.ssdp, timeoutMs: 200 })).rejects.toMatchObject({ code: "no-router" });
  });
});

describe("playit", () => {
  it("has a pinned download for every supported platform", () => {
    for (const [p, a] of [["linux", "x64"], ["linux", "arm64"], ["linux", "arm"], ["win32", "x64"], ["win32", "arm64"], ["darwin", "arm64"]]) {
      const asset = playitAsset(p, a)!;
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(asset.url).toMatch(/^https:\/\/github\.com\/playit-cloud\/playit-agent\/releases\/download\/v[\d.]+\//);
    }
    expect(playitAsset("freebsd", "x64")).toBeNull();
  });
  it("reads the agent's state from snapshots and events", () => {
    // Recorded from playitd 2.1.1.
    expect(parsePlayitMessage('{"message_kind":"response","data":{"ipc_version":3,"request_id":1,"response":{"type":"subscribe","data":{"protocol":{"ipc_version":3,"capabilities":[]},"snapshot":{"status":{"phase":"starting"},"lifecycle":{"state":"starting"},"stats":{}}}}}}')?.state).toBe("starting");
    expect(parsePlayitMessage('{"message_kind":"event","data":{"ipc_version":3,"event":{"type":"lifecycle","data":{"state":"waiting_for_secret"}}}}')?.state).toBe("waiting_for_secret");
    expect(parsePlayitMessage('{"message_kind":"hello","data":{"protocol":{"ipc_version":3,"capabilities":[]}}}')).toBeNull();
    expect(parsePlayitMessage('{"message_kind":"event","data":{"ipc_version":3,"event":{"type":"stats","data":{"bytes_in":0}}}}')).toBeNull();
    expect(parsePlayitMessage("not json")).toBeNull();
    expect(parsePlayitMessage("null")).toBeNull();
    const running = parsePlayitMessage(JSON.stringify({ message_kind: "event", data: { ipc_version: 3, event: { type: "lifecycle", data: { state: "running", data: {
      account_status: "guest",
      tunnels: [{ id: "a", display_address: "x.joinmc.link", destination: "127.0.0.1:25565", is_disabled: false, disabled_reason: null }],
      pending_tunnels: [{ id: "b", status_msg: "allocating" }],
      notices: [{ priority: "High", message: "m", resolve_link: "https://playit.gg/account" }, { priority: "Low", message: "n", resolve_link: "https://playit.gg.evil.example/" }],
    } } } } }));
    expect(running).toEqual({ state: "running", message: null, guest: true, tunnels: [{ id: "a", address: "x.joinmc.link", disabled: null }], pending: [{ id: "b", message: "allocating" }], notices: [{ message: "m", url: "https://playit.gg/account" }, { message: "n", url: null }] });
  });
  it("names playit's own error codes", async () => {
    const answer = (body: unknown, status = 200) => new PlayitApi("k", (async () => new Response(JSON.stringify(body), { status })) as typeof fetch);
    await expect(answer({ status: "fail", data: "RequiresVerifiedAccount" }).createTunnel({ name: "x", type: "minecraft-java", localIp: "127.0.0.1", localPort: 1 })).rejects.toMatchObject({ code: "RequiresVerifiedAccount" });
    await expect(answer({ status: "error", data: { type: "auth", message: "InvalidAgentKey" } }, 401).tunnels()).rejects.toMatchObject({ code: "InvalidAgentKey" });
    await expect(answer({ status: "fail", data: { error: "NothingToUpdate" } }).moveTunnel("a", { localIp: "127.0.0.1", localPort: 1 })).rejects.toMatchObject({ code: "NothingToUpdate" });
    await expect(answer({}, 429).tunnels()).rejects.toMatchObject({ code: "rate-limit" });
  });
});
