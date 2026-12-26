// The ways into a server besides playit.gg, against real servers and services. Args: <base> [parts] [first port]
//   survive  a Pinggy address stays open (with a connection on it) while the dashboard restarts
//   ips      Paper sees the visitor's real address through Pinggy, and refuses connections without it
//   vps      a relay over SSH; a private sshd on this machine plays the own server (needs /usr/sbin/sshd)
//   e4mc     a Fabric server gets an address from the e4mc mod and answers on it
//   minekube Paper and Velocity get an address from Minekube Connect, keep it, and answer on it
//   bedrock  Geyser and Floodgate start on Paper, Fabric and Velocity and Geyser listens for Bedrock players
// Nothing asks a router for a port: that would change the network this runs in.
import { execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { client } from "./client.mjs";
import { knock, ping } from "./minecraft.mjs";

const [base, only = "survive,ips,vps,e4mc,minekube,bedrock", firstPort = "25700"] = process.argv.slice(2);
const parts = new Set(only.split(","));
const c = client(base);
let port = Number(firstPort);
const tunnels = (id) => c.call("GET", `/api/servers/${id}/tunnels`);
const put = (id, name, body) => c.call("PUT", `/api/servers/${id}/tunnels/${name}`, body);
const log = async (id) => [(await c.call("GET", `/api/servers/${id}/console?limit=2000`))].map((r) => (r.lines ?? r).map((l) => l.text).join("\n"))[0];
async function until(what, fn, ms = 90_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch((err) => { if (err instanceof assert.AssertionError) throw err; return null; });
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await c.sleep(1000);
  }
}
const online = (id, name, ms) => until(`${name} address`, async () => {
  const t = (await tunnels(id))[name];
  if (t.state === "error") console.log(`  ${name}: ${t.message}`);
  return t.state === "online" && t.address;
}, ms);
async function server(input) {
  const s = await c.create({ mcVersion: "1.21.4", port: port++, ...input });
  await c.waitInstalled(s.id);
  return s;
}
const node = (env) => spawn(process.execPath, [path.join(process.env.CP_DIST, "index.js")], { env, stdio: "ignore" });
let api = null;
async function restartDashboard() {
  const control = JSON.parse(fs.readFileSync(path.join(process.env.CP_DATA, "control.json"), "utf8"));
  await fetch(`${base}/api/control/shutdown`, { method: "POST", headers: { "x-craftpanel-control": control.token } });
  await until("dashboard down", () => fetch(`${base}/api/health`).then(() => false, () => true));
  api = node({ ...process.env, CRAFTPANEL_PORT: new URL(base).port, CRAFTPANEL_HOST: "127.0.0.1", CRAFTPANEL_DATA_DIR: process.env.CP_DATA, CRAFTPANEL_UPDATE_CHECK: "false" });
  await until("dashboard up", async () => (await fetch(`${base}/api/ready`)).ok);
  await c.signIn();
}
process.on("exit", () => api?.kill());
/** The listener and the sessions it started; other sshd processes on this machine are left alone. */
function stopSshd(sshd) {
  const children = (pid) => { try { return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number); } catch { return []; } };
  const all = (pid) => [pid, ...children(pid).flatMap(all)];
  for (const pid of all(sshd.pid)) { try { process.kill(pid); } catch { /* already gone */ } }
}

await c.signIn();
const paper = parts.has("survive") || parts.has("ips") || parts.has("vps") ? await server({ name: "Paper", software: "paper", onlineMode: true }) : null;
if (paper) await c.start(paper.id);

if (parts.has("survive")) {
  await put(paper.id, "pinggy", { enabled: true });
  const address = await online(paper.id, "pinggy");
  assert.equal((await tunnels(paper.id)).persistent, true);
  const [host, p] = address.split(":");
  const player = net.connect({ host, port: Number(p) });
  await new Promise((r, x) => player.once("connect", r).once("error", x));
  let lost = false;
  player.once("close", () => (lost = true));
  await restartDashboard();
  assert.equal((await tunnels(paper.id)).pinggy.address, address);
  assert.equal(lost, false, "the open connection ended");
  assert.match((await ping(address)).version.name, /Paper/);
  const tested = await c.call("POST", `/api/servers/${paper.id}/tunnels/test`, { provider: "pinggy" });
  assert.ok(tested.ok, JSON.stringify(tested));
  console.log(`ok: Test address reaches Paper through Pinggy in ${tested.latencyMs} ms`);
  const outside = await c.call("POST", `/api/servers/${paper.id}/network/check-from-outside`, { target: "pinggy" });
  assert.equal(outside.state, "online", JSON.stringify(outside));
  assert.match(outside.version, /1\.21\.4/);
  console.log(`ok: ${outside.services.map((s) => `${s.name} says ${s.result}`).join(", ")}: ${outside.version}, ${outside.players.online}/${outside.players.max}`);
  player.destroy();
  await put(paper.id, "pinggy", { enabled: false });
  await until("closed", () => ping(address).then(() => false, () => true));
  console.log("ok: the tunnel, its address and a connection on it outlive a dashboard restart");
}

if (parts.has("ips")) {
  await put(paper.id, "real-ips", { enabled: true });
  assert.equal((await tunnels(paper.id)).realIps.restart, true);
  await c.stop(paper.id);
  await c.start(paper.id);
  await put(paper.id, "pinggy", { enabled: true });
  const address = await online(paper.id, "pinggy");
  assert.match((await ping(address)).version.name, /Paper/);
  await knock(address, "RealVisitor");
  const seen = await until("visitor in the log", async () => /RealVisitor.*?\/(\d+\.\d+\.\d+\.\d+):\d+/.exec(await log(paper.id))?.[1]);
  assert.ok(!/^(127|10|192\.168)\./.test(seen), "a local address");
  await assert.rejects(ping(`127.0.0.1:${paper.port}`));
  await put(paper.id, "pinggy", { enabled: false });
  await put(paper.id, "real-ips", { enabled: false });
  await c.stop(paper.id);
  await c.start(paper.id);
  assert.match((await ping(`127.0.0.1:${paper.port}`)).version.name, /Paper/);
  console.log("ok: Paper sees a public visitor address, and direct connections work again afterwards");
}

if (parts.has("vps")) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-sshd-"));
  const sshPort = port++, publicPort = port++;
  const user = os.userInfo().username;
  await c.call("PUT", "/api/tunnels/vps", { host: "127.0.0.1", sshPort, user });
  const { ssh } = await tunnels(paper.id);
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "host")]);
  // The same restrictions as in the setup commands CraftPanel shows.
  const restrictions = /'(restrict,port-forwarding) ssh-ed25519/.exec(ssh.vpsSetup)[1];
  const forwarding = /AllowTcpForwarding \w+\n\s+GatewayPorts \w+/.exec(ssh.vpsSetup)[0];
  fs.writeFileSync(path.join(dir, "sshd_config"), `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${dir}/host\nPidFile none\nAuthorizedKeysFile ${dir}/keys\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\n${forwarding}\n`);
  let sshd = spawn("/usr/sbin/sshd", ["-D", "-f", path.join(dir, "sshd_config")], { stdio: "ignore" });
  try {
    await put(paper.id, "vps", { enabled: true, port: publicPort });
    await until("refused key", async () => /doesn't accept/.test((await tunnels(paper.id)).vps.message ?? ""));
    fs.writeFileSync(path.join(dir, "keys"), `${restrictions} ${ssh.publicKey}\n`, { mode: 0o600 });
    const address = await online(paper.id, "vps");
    assert.equal(address, `127.0.0.1:${publicPort}`);
    assert.match((await ping(address)).version.name, /Paper/);
  } finally {
    stopSshd(sshd);
  }
  await until("noticed", async () => (await tunnels(paper.id)).vps.state === "error");
  sshd = spawn("/usr/sbin/sshd", ["-D", "-f", path.join(dir, "sshd_config")], { stdio: "ignore" });
  await online(paper.id, "vps");
  assert.match((await ping(`127.0.0.1:${publicPort}`)).version.name, /Paper/);
  await c.call("DELETE", "/api/tunnels/vps");
  await until("closed", () => ping(`127.0.0.1:${publicPort}`).then(() => false, () => true));
  stopSshd(sshd);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("ok: relay over SSH with a restricted key, back by itself after the server was gone");
}
if (paper) await c.stop(paper.id);

if (parts.has("e4mc")) {
  const s = await server({ name: "Fabric e4mc", software: "fabric", memoryMb: 1536 });
  await put(s.id, "e4mc", { enabled: true });
  await c.start(s.id);
  const address = await online(s.id, "e4mc", 120_000);
  assert.match(address, /\.e4mc\.link$/);
  const seen = await until("answer through e4mc", () => ping(address), 60_000);
  console.log(`ok: ${seen.version.name} answers through e4mc`);
  await c.stop(s.id);
}

if (parts.has("minekube")) {
  const newest = [await c.call("GET", "/api/catalog/velocity/versions")].map((v) => (v.versions ?? v)[0]).map((v) => v.id ?? v.version ?? v)[0];
  for (const [software, mcVersion] of [["paper", "1.21.4"], ["velocity", newest]]) {
    const s = await server({ name: `Connect ${software}`, software, mcVersion, memoryMb: 1536, onlineMode: true });
    await put(s.id, "minekube", { enabled: true });
    let before = null;
    for (let run = 0; run < 2; run++) {
      await c.start(s.id);
      const address = await online(s.id, "minekube", 60_000);
      assert.match(address, /\.play\.minekube\.net$/);
      assert.equal(address, before ?? address, "the address changed");
      before = address;
      // Minekube answers from a copy later on, but for a new address the first answer can only come from the server.
      if (!run) await until("the server's own answer", async () => (await ping(address)).version.name.toLowerCase().includes(software), 30_000);
      const seen = await until("a good test", async () => { const r = await c.call("POST", `/api/servers/${s.id}/tunnels/test`, { provider: "minekube" }); return r.ok && r; }, 30_000);
      if (run) console.log(`ok: ${software} ${mcVersion} answers through Minekube Connect ("${seen.message}"), same address after a restart`);
      await c.stop(s.id);
    }
  }
}

if (parts.has("bedrock")) {
  for (const [software, mcVersion] of [["paper", "1.21.4"], ["fabric", process.env.BEDROCK_FABRIC ?? "26.4.1"], ["velocity", null]].filter(([x]) => !process.env.BEDROCK_ON || process.env.BEDROCK_ON.split(",").includes(x))) {
    let version = mcVersion;
    if (!version) version = [await c.call("GET", "/api/catalog/velocity/versions")].map((v) => (v.versions ?? v)[0]).map((v) => v.id ?? v.version ?? v)[0];
    const s = await server({ name: `Bedrock ${software}`, software, mcVersion: version, memoryMb: 2048 });
    const t = await put(s.id, "bedrock", { enabled: true });
    assert.equal(t.bedrock.enabled, true);
    await c.start(s.id);
    // Bedrock players find the server through a web request (signaling) and then play over UDP.
    const text = await until(`Geyser (${software})`, async () => { const l = await log(s.id); assert.doesNotMatch(l, /signaling could not start/i); return /signaling started on /i.test(l) && /Run \/geyser help/.test(l) && l; }, 90_000);
    const answer = await fetch(`http://127.0.0.1:${t.bedrock.port}/`);
    console.log(`  signaling: HTTP ${answer.status} ${(await answer.text()).slice(0, 200)}`);
    assert.doesNotMatch(text, /(Could not|Unable to|Failed to) load.*(geyser|floodgate)/i);
    console.log(`ok: ${software} ${version} runs Geyser on port ${t.bedrock.port}; Floodgate ${/floodgate/i.test(text) ? "loaded" : "NOT in the log"}`);
    await c.stop(s.id);
  }
}
console.log("PASS internet-access");
// The restarted dashboard is a child of this process and would keep it running.
process.exit(0);
