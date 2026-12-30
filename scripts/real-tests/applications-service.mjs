// Applications on an installed Linux service (root, systemd, Docker with Compose): who may reach Docker, that updates,
// failed updates and the dashboard's restarts leave applications running, and that switching the section off and
// uninstalling stop them without touching their data.
// node scripts/real-tests/installer-fixtures.mjs test-results/applications craftpanel-ops-app
// sudo node scripts/real-tests/applications-service.mjs test-results/applications craftpanel-ops-app 19711 [CHECKS]
// CHECKS: names for applications.mjs, comma separated (default: all; "none" for only what is in this file).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { client } from "./client.mjs";
import { applicationScenario } from "./applications.mjs";

const exec = promisify(execFile);
const run = async (file, ...args) => (await exec(file, args, { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
const [fixturesArg, instance, portArg, checks] = process.argv.slice(2);
if (process.platform !== "linux" || process.getuid() !== 0 || !/^craftpanel-ops-[a-z0-9-]+$/.test(instance ?? ""))
  throw new Error("Use Linux/root: applications-service.mjs FIXTURES craftpanel-ops-NAME PORT [CHECKS]");
const fixtures = path.resolve(fixturesArg), port = Number(portArg), data = `/var/lib/${instance}`, base = `http://127.0.0.1:${port}`;
const service = `${instance}-containers`, socket = `/run/${service}/control.sock`;
const archive = (version) => path.join(fixtures, `craftpanel-v${version}.tar.gz`);
const install = (...args) => run("bash", path.join(fixtures, "install.sh"), ...args);
const pass = (text) => console.log(`PASS ${text}`);
await assert.rejects(fs.access(data), { code: "ENOENT" });

const c = client(base);
const eventually = async (what, fn, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    try { return await fn(); } catch (err) { if (Date.now() > end) throw new Error(`${what}: ${err.message}`, { cause: err }); }
    await c.sleep(250);
  }
};
const ready = () => eventually("The dashboard answers", async () => assert((await fetch(`${base}/api/ready`)).ok));
const property = (unit, name) => run("systemctl", "show", unit, "-p", name, "--value");
const containers = async (...more) => (await run("docker", "ps", "-q", "--no-trunc", "--filter", `label=site.vctr.craftpanel.instance=${instance}`, ...more)).split("\n").filter(Boolean);
const CONNECT = `const s=require("net").connect(process.argv[1]);s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1))`;
/** Whether a process with this account and these groups gets an answer from a Unix socket. */
const reaches = async (user, group, file, groups = []) => {
  try { await exec("setpriv", [`--reuid=${user}`, `--regid=${group}`, groups.length ? `--groups=${groups.join(",")}` : "--clear-groups", "--", process.execPath, "-e", CONNECT, file], { cwd: "/", timeout: 10_000 }); return true; } catch { return false; }
};

try {
  // Without the option nothing of it exists, and the API says how to get it.
  await install("--archive", archive("99.0.0"), "--port", String(port));
  await ready();
  assert.equal(await property(service, "LoadState"), "not-found");
  const setupToken = (await fs.readFile(path.join(data, "setup-token.txt"), "utf8")).trim();
  const setup = await fetch(`${base}/api/auth/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "apps-owner", password: "throwaway-apps-test-1", setupToken }) });
  assert(setup.ok, `setup failed: ${setup.status}`);
  await c.signIn("apps-owner", "throwaway-apps-test-1");
  const { engine } = await c.call("PUT", "/api/applications/state", { enabled: true });
  assert.equal(engine.connected, false);
  assert.match(engine.hint ?? "", /--with-applications/);
  pass("a normal installation has no container service");

  const before = await property(`${instance}-runtime`, "MainPID");
  await install("--archive", archive("99.0.0"), "--with-applications");
  await ready();
  assert.equal(await property(`${instance}-runtime`, "MainPID"), before, "the Minecraft runtime was restarted");
  await eventually("The container service runs", async () => assert.equal(await property(service, "ActiveState"), "active"));
  pass("--with-applications adds it and leaves the Minecraft runtime alone");

  // Who gets where.
  const id = (user, what = "-u") => run("id", what, user);
  const docker = (await run("getent", "group", "docker")).split(":")[2], [uid, gid] = [await id(instance), await id(instance, "-g")];
  const groups = (await id(instance, "-G")).split(" ");
  assert(!groups.includes(docker), "the dashboard's account is in the group docker");
  assert.equal(await reaches(uid, gid, "/var/run/docker.sock", groups), false, "the dashboard's account reaches Docker");
  assert.equal(await reaches(uid, gid, socket, groups), true, "the dashboard's account can't reach the container service");
  assert.equal(await reaches(await id("nobody"), await id("nobody", "-g"), socket), false, "everybody reaches the container service");
  const game = `${instance}-game-00`;
  assert.equal(await reaches(await id(game), await id(game, "-g"), socket), false, "a Minecraft server reaches the container service");
  assert.equal((await fs.stat(`/etc/${instance}/containers.env`)).mode & 0o777, 0o600);
  const pid = await property(service, "MainPID");
  const inside = async (...command) => exec("nsenter", ["-t", pid, "-m", "-n", "setpriv", `--reuid=${await id(service)}`, `--regid=${gid}`, `--groups=${docker}`, "--", ...command]).then(() => true, () => false);
  assert.equal(await inside("ls", data), false, "the container service sees CraftPanel's data");
  assert.equal(await inside(process.execPath, "-e", CONNECT, "/var/run/docker.sock"), true);
  assert.equal((await exec("nsenter", ["-t", pid, "-n", "ls", "/sys/class/net"]).then(() => run("nsenter", "-t", pid, "-n", "cat", "/proc/net/dev"))).split("\n").slice(2).filter((l) => !/^\s*lo:/.test(l) && !/^\s*(tunl|sit|ip6|gre|erspan)/.test(l)).length, 0, "the container service has a network");
  assert.match(await fs.readFile(`/proc/${pid}/status`, "utf8"), /CapEff:\s+0+\n/);
  pass("only the container service reaches Docker, and it reaches nothing else");

  if (checks !== "none") await applicationScenario(c, { only: checks?.split(",") });

  await c.call("PUT", "/api/applications/state", { enabled: true });
  const app = await c.call("POST", "/api/applications", { name: "Stays", source: "image", definition: { services: [{ name: "web", image: "nginx:1.29-alpine", volumes: [{ name: "data", path: "/data" }] }] } });
  const running = () => eventually("The application runs", async () => assert.equal((await c.call("GET", `/api/applications/${app.id}`)).status, "running"), 180_000);
  await running();
  const kept = await containers();
  assert.equal(kept.length, 1);
  const same = async (what) => { await ready(); await running(); assert.deepEqual(await containers(), kept, `${what} replaced the application's container`); assert.equal(await property(service, "ActiveState"), "active"); };

  await exec("systemctl", ["restart", instance, service]);
  await same("A restart");
  // Remembered: this update doesn't name the option.
  await install("--archive", archive("99.0.0"));
  await same("An update");
  await assert.rejects(install("--archive", archive("99.0.2"))); // its dashboard can't start
  await same("An undone update");
  pass("restarts, updates and undone updates leave applications running");

  await install("--archive", archive("99.0.0"), "--without-applications");
  await ready();
  assert.equal(await property(service, "LoadState"), "not-found");
  assert.equal((await containers()).length, 0, "applications still run");
  assert.deepEqual(await containers("-a"), kept, "the container is gone");
  await install("--archive", archive("99.0.0"), "--with-applications");
  await ready();
  await c.call("POST", `/api/applications/${app.id}/start`);
  await running();
  pass("--without-applications stops them, --with-applications brings them back");

  await run("bash", `/opt/${instance}/update.sh`, "--uninstall");
  assert.equal((await containers()).length, 0, "applications still run after uninstalling");
  assert((await run("docker", "volume", "ls", "-q", "--filter", `label=site.vctr.craftpanel.instance=${instance}`)).length > 0, "the data is gone");
  await assert.rejects(exec("id", [service]), "the service's account is left over");
  pass("uninstalling stops applications and keeps their data");
  console.log("PASS applications on an installed service");
} catch (err) {
  console.error(await run("journalctl", "--no-pager", "-n", "40", "-u", instance, "-u", service).catch(() => ""));
  console.error(err.stdout ?? "", err.stderr ?? "");
  throw err;
} finally {
  // Only what this run created: the instance name was checked above, and its data directory didn't exist before.
  await run("bash", `/opt/${instance}/update.sh`, "--uninstall").catch(() => undefined);
  const label = `label=site.vctr.craftpanel.instance=${instance}`;
  for (const [list, remove] of [[["ps", "-aq"], ["rm", "-f"]], [["volume", "ls", "-q"], ["volume", "rm"]], [["network", "ls", "-q"], ["network", "rm"]]]) {
    const ids = (await run("docker", ...list, "--filter", label).catch(() => "")).split("\n").filter(Boolean);
    if (ids.length) await run("docker", ...remove, ...ids).catch((e) => console.error(e.message));
  }
  for (const dir of [data, `/etc/${instance}`, `/var/log/${instance}`, `/opt/${instance}`]) await fs.rm(dir, { recursive: true, force: true });
  const accounts = (await run("getent", "passwd")).split("\n").map((l) => l.split(":")[0]).filter((n) => n === instance || n === service || n.startsWith(`${instance}-game-`));
  for (const a of accounts) await run("userdel", a).catch(() => undefined);
}
