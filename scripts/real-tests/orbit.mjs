// Applications on a real Orbit: a private image, UDP and TCP, a kept volume, a secret, approvals, backup and restore,
// an update, going back, an update that breaks and spoils its data, outages of CraftPanel and of Orbit, removal.
//   scripts/real-tests/run.sh 19720 "$TMPDIR/cp-orbit" orbit.mjs
// Only against a throwaway Orbit: the scenario signs in as its administrator to approve what CraftPanel proposes.
//   ORBIT_URL, ORBIT_CREDENTIAL   address and credential of a service account with every scope
//   ORBIT_ADMIN, ORBIT_PASSWORD   the administrator who approves
//   ORBIT_STOP, ORBIT_START       commands that switch Orbit's control plane off and on (split at spaces)
//   REGISTRY, REGISTRY_USER, REGISTRY_TOKEN   private registry with acme/notes:{one,two,broken} (orbit-image/), which may
//                                 be written with skopeo; NODE_EXTRA_CA_CERTS if it has its own authority
import assert from "node:assert/strict";
import dgram from "node:dgram";
import fs from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { BLUEPRINTS, fromBlueprint } from "../../packages/shared/src/blueprints.ts";
import { client } from "./client.mjs";

const env = process.env;
const base = process.argv[2];
const c = client(base);
const { call, sleep } = c;
const secret = "never-in-the-database-42";
const started = Date.now();
// Orbit remembers what it approved; a new name asks again.
const run = started.toString(36);
const step = (text) => console.log(`${String(Math.round((Date.now() - started) / 1000)).padStart(4)} s  ${text}`);

async function eventually(what, fn, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    try { return await fn(); } catch (err) { if (Date.now() > end) throw new Error(`${what}: ${err.message}`, { cause: err }); }
    await sleep(500);
  }
}

// ---- Orbit's administrator --------------------------------------------------------------------------------
let cookie = "";
async function admin(method, url, body) {
  const r = await fetch(`${env.ORBIT_URL}/api/v1${url}`, { method, headers: { origin: env.ORBIT_URL, "content-type": "application/json", cookie }, body: body && JSON.stringify(body) });
  const set = r.headers.getSetCookie();
  if (set.length) cookie = set.map((x) => x.split(";")[0]).join("; ");
  const text = await r.text();
  if (!r.ok) throw new Error(`Orbit ${method} ${url}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
const proposals = async () => (await admin("GET", "/service-accounts")).blueprints.filter((b) => b.status === "pending");
async function decide(decision, note = "") {
  const open = await eventually("a proposal", async () => { const p = await proposals(); assert.ok(p.length, "nothing is proposed"); return p; });
  for (const b of open) await admin("POST", `/service-blueprints/${b.id}/decision`, { decision, note, allow_root: true, password: env.ORBIT_PASSWORD });
  return open;
}

// ---- the application, asked where the platform says that it is ---------------------------------------------------
const stop = (why) => { console.error(`FAILED: ${why}`); process.exit(1); };
const detail = (id) => call("GET", `/api/applications/${id}`);
const becomes = (id, status, ms = 120_000) => eventually(`status ${status}`, async () => { const d = await detail(id); if (d.status === "failed" && status !== "failed" && !d.pending) stop(d.lastError ?? d.statusDetail);
  assert.equal(d.status, status, `is ${d.status}: ${d.statusDetail ?? ""} ${d.lastError ?? ""}`); assert.equal(d.pending, null); return d; }, ms);
const idle = (id) => eventually("no work", async () => assert.ok(!(await call("GET", `/api/jobs?limit=20&applicationId=${id}`)).some((j) => j.state === "running")), 400_000);
const endpoint = (d, protocol) => { const e = d.endpoints.find((x) => x.protocol === protocol); assert.ok(e?.open && e.host, `no open ${protocol} endpoint: ${JSON.stringify(d.endpoints)}`); return e; };
const http = async (e, body) => { const r = await fetch(`http://${e.host}:${e.port}/`, { ...(body === undefined ? {} : { method: "PUT", body }), signal: AbortSignal.timeout(5000), headers: { connection: "close" } }); assert.ok(r.ok); return r.text(); };
const udp = (e, text) => new Promise((resolve, reject) => {
  const s = dgram.createSocket("udp4");
  const t = setTimeout(() => { s.close(); reject(new Error("no answer over UDP")); }, 3000);
  s.once("message", (m) => { clearTimeout(t); s.close(); resolve(m.toString()); });
  s.once("error", (err) => { clearTimeout(t); s.close(); reject(err); });
  s.send(text, e.port, e.host);
});

const push = (from, to) => execFileSync("skopeo", ["copy", "-q", "--src-creds", `${env.REGISTRY_USER}:${env.REGISTRY_TOKEN}`, `docker://${env.REGISTRY}/acme/notes:${from}`, "--dest-creds", `${env.REGISTRY_USER}:${env.REGISTRY_TOKEN}`, `docker://${env.REGISTRY}/acme/notes:${to}`]);
const orbit = (command) => { const [file, ...args] = command.split(" "); execFileSync(file, args, { stdio: "inherit" }); };

push("one", "stable");
await admin("POST", "/auth/login", { email: env.ORBIT_ADMIN, password: env.ORBIT_PASSWORD });
await c.signIn();
await call("PUT", "/api/applications/state", { enabled: true });
await call("POST", "/api/application-hosts", { kind: "orbit", name: "Orbit", url: env.ORBIT_URL, credential: env.ORBIT_CREDENTIAL });
const state = await eventually("a connection", async () => { const s = await call("GET", "/api/applications/state"); assert.ok(s.hosts[0]?.connected, s.hosts[0]?.problem); return s; });
const host = state.hosts[0].id;
const nodes = await call("GET", `/api/application-hosts/${host}/nodes`);
assert.ok(nodes.some((n) => n.online && !n.problem), JSON.stringify(nodes));
step(`connected without Docker here (engine: ${state.engine.connected ? "there" : "absent"}); nodes: ${nodes.map((n) => n.name).join(", ")}`);

// ---- a private image ----------------------------------------------------------------------------------------------
const image = `${env.REGISTRY}/acme/notes:stable`;
await assert.rejects(call("POST", "/api/applications/image", { image, host }), /40\d/);
await call("POST", "/api/applications/registries", { host: env.REGISTRY, username: env.REGISTRY_USER, token: env.REGISTRY_TOKEN });
const info = await call("POST", "/api/applications/image", { image, host });
assert.deepEqual(info.ports.map((p) => `${p.container}/${p.protocol}`).sort(), ["8080/tcp", "9000/udp"]);
assert.deepEqual(info.volumes, ["/data"]);
const definition = { services: [{
  name: "notes", image, env: { TOKEN: "${TOKEN}" }, memoryMb: 64, volumes: [{ name: "data", path: "/data" }],
  ports: [{ container: 8080, host: 18080, exposure: "local", label: "Notes" }, { container: 9000, host: 19000, protocol: "udp", exposure: "local", label: "Game" }],
}] };
const { id } = await call("POST", "/api/applications", { name: `Notes ${run}`, source: "image", host, definition, secrets: { TOKEN: secret } });
assert.equal((await detail(id)).status, "waiting");
await sleep(3000);
assert.equal((await detail(id)).status, "waiting", "nothing may start before it is approved");
await decide("approved");
let app = await becomes(id, "running");
await idle(id);
const tcp = () => endpoint(app, "tcp"), game = () => endpoint(app, "udp");
assert.equal(await eventually("UDP", () => udp(game(), "hello")), "one:hello");
assert.equal(await eventually("TCP", () => http(tcp())), `one||secret of ${secret.length} characters`);
step(`private image runs on ${app.host.node}; UDP answers at ${game().host}:${game().port}`);

const db = new DatabaseSync(path.join(env.CP_DATA, "craftpanel.db"), { readOnly: true });
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM application_secrets").get().n, 0);
db.close();
for (const f of fs.readdirSync(env.CP_DATA).filter((x) => x.startsWith("craftpanel.db"))) for (const word of [secret, env.ORBIT_CREDENTIAL]) assert.ok(!fs.readFileSync(path.join(env.CP_DATA, f)).includes(word), `${f} contains a secret in plain text`);
step("the secret is gone from CraftPanel, the credential is encrypted");

// ---- data, backup, restore -----------------------------------------------------------------------------------------
await http(tcp(), "first");
await call("POST", `/api/applications/${id}/backups`);
const [backup] = await eventually("a backup", async () => { const l = await call("GET", `/api/applications/${id}/backups`); assert.ok(l.length); return l; });
await idle(id); app = await becomes(id, "running");
await eventually("TCP after the backup", () => http(tcp(), "second"));
await call("POST", `/api/applications/${id}/backups/${backup.id}/restore`);
await idle(id); app = await becomes(id, "running");
assert.match(await eventually("TCP after the restore", () => http(tcp())), /^one\|first\|/);
step("backup and restore bring the earlier data back");

// ---- a change: declined, then approved ---------------------------------------------------------------------------------
definition.services[0].memoryMb = 96;
await call("PUT", `/api/applications/${id}`, { definition });
await decide("rejected", "not today");
await eventually("the refusal", async () => assert.match((await detail(id)).lastError ?? "", /declined this: not today/));
assert.equal(await udp(game(), "x"), "one:x");
definition.services[0].memoryMb = 80;
await call("PUT", `/api/applications/${id}`, { definition });
await decide("approved");
await eventually("the change", async () => assert.equal((await detail(id)).definition.services[0].memoryMb, 80), 120_000);
await idle(id); app = await becomes(id, "running");
assert.match(await eventually("TCP after the change", () => http(tcp())), /^one\|first\|/);
step("a declined change changes nothing, an approved one keeps the data and the secret");

// ---- update, going back, an update that breaks -----------------------------------------------------------------------------
const update = async (tag) => {
  push(tag, "stable");
  assert.equal((await call("POST", `/api/applications/${id}/updates/check`)).updateAvailable, true);
  await call("POST", `/api/applications/${id}/update`);
  await sleep(1000);
  if ((await detail(id)).pending?.approval) await decide("approved");
  await sleep(3000);
  await idle(id);
  app = await becomes(id, "running", 400_000);
};
await update("two");
assert.equal(await eventually("UDP after the update", () => udp(game(), "x")), "two:x");
assert.match(await http(tcp()), /^two\|first\|/);
assert.equal(app.updateAvailable, false);
step("updated to the new image of the same tag, data kept");
const versions = await call("GET", `/api/applications/${id}/versions`);
assert.ok(versions.length);
await call("POST", `/api/applications/${id}/rollback`, { version: versions[0].id });
await idle(id); app = await becomes(id, "running", 400_000);
assert.equal(await eventually("UDP after going back", () => udp(game(), "x")), "one:x");
step("went back to the version before");
await update("broken");
assert.equal(await eventually("UDP after the broken update", () => udp(game(), "x")), "one:x");
assert.match(await http(tcp()), /^one\|first\|/);
assert.match(app.lastError ?? "", /can't start.*previous version runs again/);
step(`a broken update that spoils its data is undone: ${app.lastError}`);

// ---- outages --------------------------------------------------------------------------------------------------------------
process.kill(Number(env.CP_API_PID));
await eventually("CraftPanel off", () => fetch(`${base}/api/ready`).then(() => assert.fail("still on"), () => undefined));
assert.equal(await udp(game(), "alone"), "one:alone");
assert.match(await http(tcp()), /^one\|first\|/);
const again = spawn(process.execPath, [path.join(env.CP_DIST, "index.js")], { env: { ...env, CRAFTPANEL_PORT: new URL(base).port, CRAFTPANEL_HOST: "127.0.0.1", CRAFTPANEL_DATA_DIR: env.CP_DATA, CRAFTPANEL_UPDATE_CHECK: "false" }, stdio: "ignore" });
process.on("exit", () => again.kill());
await eventually("CraftPanel on", () => c.signIn());
app = await becomes(id, "running");
step("runs on while CraftPanel is off, and is found again");
orbit(env.ORBIT_STOP);
await eventually("the outage", async () => assert.equal((await detail(id)).status, "unknown"));
assert.equal(await udp(game(), "alone"), "one:alone");
await assert.rejects(call("POST", `/api/applications/${id}/restart`), /503/);
orbit(env.ORBIT_START);
app = await becomes(id, "running");
const events = await call("GET", `/api/activity?limit=50&applicationId=${id}`);
assert.ok(!events.some((e) => e.kind === "application.failed"), "an outage is no crash");
step("Orbit's control plane off and on: runs on, no false alarm");

// ---- lifecycle and logs ----------------------------------------------------------------------------------------------------
await call("POST", `/api/applications/${id}/stop`);
await becomes(id, "stopped");
await assert.rejects(udp(game(), "x"));
await call("POST", `/api/applications/${id}/start`);
app = await becomes(id, "running");
assert.equal(await eventually("UDP after the start", () => udp(game(), "x")), "one:x");
const metrics = await eventually("readings", async () => { const m = await call("GET", `/api/applications/${id}/metrics?range=1h`); assert.ok(m.samples.length); return m; }, 150_000);
const lines = await new Promise((resolve, reject) => {
  const ws = new WebSocket(`${base.replace("http", "ws")}/api/ws`, { headers: { cookie: c.session().cookie, "x-csrf-token": c.session().csrf, origin: base } });
  const t = setTimeout(() => { ws.close(); reject(new Error("no log lines")); }, 20_000);
  ws.onopen = () => ws.send(JSON.stringify({ type: "application-subscribe", applicationId: id }));
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.type === "error") reject(new Error(d.message)); if (d.type === "application-logs" && d.lines.length) { clearTimeout(t); ws.close(); resolve(d.lines); } };
  ws.onerror = () => reject(new Error("the live channel failed"));
});
assert.ok(lines.some((l) => /ready, version one/.test(l.text)), JSON.stringify(lines));
step(`stop, start, ${metrics.samples.length} readings, live log`);

// ---- a template ---------------------------------------------------------------------------------------------------------------
const b = BLUEPRINTS.find((x) => x.id === "mariadb");
const filled = fromBlueprint(b, { DB_PASSWORD: "player-password-1", DB_ROOT_PASSWORD: "root-password-1" }, true);
for (const f of b.fields) if (f.type === "secret") filled.secrets[f.key] ||= "generated-password-1";
const maria = await call("POST", "/api/applications", { name: `MariaDB ${run}`, source: "blueprint", blueprint: "mariadb", host, definition: filled.definition, secrets: filled.secrets });
await decide("approved");
const m = await becomes(maria.id, "running", 240_000);
await idle(maria.id);
const { default: net } = await import("node:net");
const greeting = await eventually("MariaDB's greeting", () => new Promise((resolve, reject) => { const e = endpoint(m, "tcp"); const s = net.connect(e.port, e.host); s.setTimeout(3000, () => s.destroy(new Error("silent"))); s.once("data", (d) => { s.destroy(); resolve(d.toString("latin1")); }); s.once("error", reject); }));
assert.match(greeting, /MariaDB/);
assert.equal(m.connection[0].value, `${endpoint(m, "tcp").host}:${endpoint(m, "tcp").port}`);
step(`the MariaDB template answers at ${m.connection[0].value}`);

// ---- removal --------------------------------------------------------------------------------------------------------------------
for (const x of [id, maria.id]) await call("DELETE", `/api/applications/${x}`);
assert.deepEqual(await call("GET", "/api/applications"), []);
const left = await fetch(`${env.ORBIT_URL}/api/service/v1/workloads`, { headers: { authorization: `Bearer ${env.ORBIT_CREDENTIAL}` } }).then((r) => r.json());
assert.deepEqual(left.workloads, []);
await call("DELETE", `/api/application-hosts/${host}`);
step("removed with their data; nothing is left on Orbit");
again.kill();
console.log("OK");
