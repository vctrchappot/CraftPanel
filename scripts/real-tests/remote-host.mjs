// A real server on a remote host: the dashboard (throwaway instance from run.sh) manages a Paper server whose files and
// process live under a second installation, set up with `install.sh --agent` as real systemd services (runtime + agent).
// Needs root and systemd, so it runs in a throwaway WSL distro:
//   node scripts/real-tests/wsl-sandbox.mjs -- "cd /mnt/c/…/CraftPanel && bash scripts/real-tests/run.sh 19700 /tmp/cp-panel remote-host.mjs release/craftpanel-vX.Y.Z.tar.gz [mcVersion] [mcPort]"
// (build the archive first: pnpm build && node scripts/release.mjs pack). Never run it on a machine that has a real CraftPanel.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { client } from "./client.mjs";

const base = process.argv[2];
const archive = path.resolve(process.argv[3] ?? "");
const mcVersion = process.argv[4] ?? "1.21.4";
const mcPort = Number(process.argv[5] ?? 25677);
if (!fs.existsSync(archive)) throw new Error("Usage: remote-host.mjs <base-url> <craftpanel-vX.Y.Z.tar.gz> [mcVersion] [mcPort]");
if (process.getuid?.() !== 0) throw new Error("Run as root inside a throwaway distro: the installer creates system services.");
if (fs.existsSync("/etc/systemd/system/craftpanel.service") || fs.existsSync("/opt/craftpanel")) throw new Error("A CraftPanel installation already exists on this machine; refusing to touch it.");

const installer = path.resolve(import.meta.dirname, "../../deploy/install.sh");
const c = client(base);
const ok = (cond, msg) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${msg}`);
  if (!cond) process.exitCode = 1;
};
const sh = (cmd) => execFileSync("bash", ["-c", cmd], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, timeoutMs = 60_000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout: ${what}`);
    await sleep(1000);
  }
};

await c.signIn();

// 1. A host entry, then the installer on "the other machine".
const created = await c.call("POST", "/api/hosts", { name: "Worker" });
const hostId = created.host.id;
const install = spawnSync("bash", [installer, "--archive", archive, "--agent", "--url", base, "--token", created.pairingToken], { encoding: "utf8" });
console.log(install.stdout.split("\n").slice(-12).join("\n"));
ok(install.status === 0, `install.sh --agent succeeded (exit ${install.status})`);
if (install.status !== 0) {
  console.log(install.stderr);
  process.exit(1);
}
ok(sh("systemctl is-active craftpanel-agent") === "active" && sh("systemctl is-active craftpanel-runtime") === "active", "agent and runtime services are active");
ok(!fs.existsSync("/etc/systemd/system/craftpanel.service"), "no dashboard service on the agent machine");

const hostOnline = await until("host online", async () => (await c.call("GET", "/api/hosts")).find((h) => h.id === hostId && h.status === "online"));
ok(!!hostOnline.hostInfo?.memoryBytes && !!hostOnline.agentVersion, `host online with hardware (${hostOnline.hostInfo?.arch}, ${hostOnline.hostInfo?.cpus} CPUs) and agent ${hostOnline.agentVersion}`);

// A pairing token is single-use.
const reuse = await fetch(`${base}/api/agent/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: created.pairingToken, publicKey: "x".repeat(100) }) });
ok(reuse.status >= 400, `the pairing token cannot be used again (${reuse.status})`);

// 2. A server on that host: Java and Paper are downloaded by the agent.
const s = await c.create({ name: "remote-paper", software: "paper", mcVersion, port: mcPort, memoryMb: 1024, hostId });
ok(s.hostId === hostId && s.hostName === "Worker", "the server belongs to the host");
ok(s.directory.startsWith("/var/lib/craftpanel/servers/"), `its files are on the host: ${s.directory}`);
ok(!fs.existsSync(path.join("/tmp/cp-panel/servers", path.basename(s.directory))), "nothing was created on the dashboard machine");
const installed = await c.waitInstalled(s.id);
ok(!!installed.javaPath?.startsWith("/var/lib/craftpanel/java") || !!installed.javaPath, `installed on the host with Java ${installed.javaMajor} (${installed.javaPath})`);
ok(fs.existsSync(path.join(s.directory, "server.jar")) || fs.readdirSync(s.directory).some((f) => f.endsWith(".jar")), "the server jar is in the host's directory");
const jobs = await c.call("GET", `/api/jobs?serverId=${s.id}`);
ok(jobs.some((j) => j.kind === "server.install" && j.state === "succeeded"), "the installation is recorded as a finished task");

// 3. Run it. The process belongs to the host's runtime, under its own game account.
await c.start(s.id);
const running = await c.server(s.id);
ok(running.status === "running" && running.pid > 0, `running on the host (pid ${running.pid})`);
const owner = sh(`ps -o user= -p ${running.pid}`);
ok(/^craftpanel-game-\d\d$/.test(owner), `the process runs under its own game account (${owner})`);
await c.command(s.id, "say hello from the dashboard");
await until("console line", async () => JSON.stringify(await c.log(s.id)).includes("hello from the dashboard"), 20_000);
ok(true, "a command typed in the dashboard reached the game and its output came back");
const list = await c.call("GET", `/api/system`);
ok(list.servers.running >= 1, "the dashboard counts the server as running");

// 4. Files and properties go through the agent.
await c.call("PUT", `/api/servers/${s.id}/files/content`, { path: "plugins-notes.txt", content: "written remotely" });
ok(fs.readFileSync(path.join(s.directory, "plugins-notes.txt"), "utf8") === "written remotely", "a file written in the dashboard is on the host");
const props = await c.call("GET", `/api/servers/${s.id}/properties`);
ok(props.values["server-port"] === String(mcPort), "server.properties carries the port");
const unsupported = await c.call("GET", `/api/servers/${s.id}/plugins`).then(() => null, (e) => e.status);
ok(unsupported === 501, "plugins answer 501 for a remote server");

// 5. A backup while running (the agent flushes the world), then restore.
await c.call("POST", `/api/servers/${s.id}/backups`, { note: "remote real test" });
const backup = await until("backup", async () => (await c.call("GET", `/api/backups?serverId=${s.id}`)).find((b) => b.status === "completed"), 180_000);
ok(backup.size > 0 && fs.readdirSync("/var/lib/craftpanel/backups/" + s.id).length === 1, `backup of ${(backup.size / 1048576).toFixed(1)} MB lives on the host`);
ok((await c.call("POST", `/api/backups/${backup.id}/verify`)).ok === true, "the backup verifies");
await c.stop(s.id);
fs.writeFileSync(path.join(s.directory, "plugins-notes.txt"), "damaged");
await c.call("POST", `/api/backups/${backup.id}/restore`);
ok(fs.readFileSync(path.join(s.directory, "plugins-notes.txt"), "utf8") === "written remotely", "the restore brought the file back");
await c.start(s.id);
const restarted = await c.server(s.id);
ok(restarted.status === "running", "the server starts again after the restore");

// 6. The dashboard restarting does not touch the server; the agent restarting does not either.
sh("systemctl restart craftpanel-agent");
await until("agent back", async () => (await c.call("GET", "/api/hosts")).find((h) => h.id === hostId && h.status === "online"), 60_000);
const after = await c.server(s.id);
ok(after.status === "running" && after.pid === restarted.pid, `the server kept running through an agent restart (pid ${restarted.pid} → ${after.pid})`);

// 7. Offline host: honest state, nothing queued.
sh("systemctl stop craftpanel-agent");
await until("host offline", async () => (await c.call("GET", "/api/hosts")).find((h) => h.id === hostId && h.status === "offline"), 30_000);
ok((await c.server(s.id)).status === "unknown", "with the agent gone the server's state is unknown");
const refused = await c.call("POST", `/api/servers/${s.id}/stop`).then(() => null, (e) => e.status);
ok(refused === 503, `stopping is refused while the host is offline (${refused})`);
sh("systemctl start craftpanel-agent");
await until("host online again", async () => (await c.call("GET", "/api/hosts")).find((h) => h.id === hostId && h.status === "online"), 60_000);
ok((await c.server(s.id)).status === "running", "the server is shown as running again after the agent reconnects");

// 8. Clean up.
await c.stop(s.id);
await c.call("DELETE", `/api/servers/${s.id}?deleteFiles=true`);
ok(!fs.existsSync(s.directory), "deleting the server removed its directory on the host");
const uninstall = spawnSync("bash", ["/opt/craftpanel/update.sh", "--uninstall"], { encoding: "utf8" });
ok(uninstall.status === 0 && !fs.existsSync("/etc/systemd/system/craftpanel-agent.service"), "uninstall removed the agent");
