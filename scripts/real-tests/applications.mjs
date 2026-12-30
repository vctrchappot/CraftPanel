// Hosted applications with real images against a real Docker Engine: every template is created, answers on its own
// protocol with the generated password and keeps its data; a new image under the same tag is found and installed,
// and one that doesn't work is undone together with the data it touched.
//   CRAFTPANEL_DOCKER_SOCKET=/var/run/docker.sock scripts/real-tests/run.sh 19710 "$TMPDIR/cp-apps" applications.mjs
// Needs Node 24 (reads the templates' TypeScript) and the docker CLI (CRAFTPANEL_DOCKER_CLI or "docker").
// applications-service.mjs runs the same checks against an installed Linux service.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { BLUEPRINTS, fromBlueprint } from "../../packages/shared/src/blueprints.ts";
import { client } from "./client.mjs";

const run = promisify(execFile);
const cli = process.env.CRAFTPANEL_DOCKER_CLI ?? "docker";
const socket = process.env.CRAFTPANEL_DOCKER_SOCKET ?? "/var/run/docker.sock";
const docker = async (...args) => (await run(cli, args, { env: { ...process.env, DOCKER_HOST: `unix://${socket}` }, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Tries again for a while: an application may need a moment after its container has started. */
async function eventually(what, fn, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    try { return await fn(); } catch (err) { if (Date.now() > end) throw new Error(`${what}: ${err.message}`, { cause: err }); }
    await sleep(500);
  }
}

/** A TCP connection whose answers can be awaited piece by piece. */
async function connect(port) {
  const s = net.connect({ host: "127.0.0.1", port });
  s.setTimeout(5000, () => s.destroy(new Error("no answer")));
  await new Promise((resolve, reject) => { s.once("connect", resolve); s.once("error", reject); });
  let buffer = Buffer.alloc(0), wake = () => {}, failure = null;
  s.on("data", (d) => { buffer = Buffer.concat([buffer, d]); wake(); });
  s.on("error", (e) => { failure = e; wake(); });
  s.on("close", () => { failure ??= new Error("connection closed"); wake(); });
  return {
    send: (d) => s.write(d),
    end: () => s.destroy(),
    /** `take` returns the number of bytes it wants, or 0 for "not yet". */
    async read(take) {
      for (;;) {
        const n = take(buffer);
        if (n > 0 && buffer.length >= n) { const out = buffer.subarray(0, n); buffer = buffer.subarray(n); return out; }
        if (failure) throw failure;
        await new Promise((r) => { wake = r; });
      }
    },
  };
}

/** Speaks each template's protocol; `secrets` are the values CraftPanel was given. */
const probes = {
  async mariadb(port) {
    const c = await connect(port);
    try { assert.match((await c.read((b) => (b.length > 4 ? b.readUIntLE(0, 3) + 4 : 0))).toString("latin1"), /MariaDB/); } finally { c.end(); }
  },
  async postgres(port, secrets) {
    const c = await connect(port);
    const message = async () => { const m = await c.read((b) => (b.length > 4 ? b.readUInt32BE(1) + 1 : 0)); return { type: String.fromCharCode(m[0]), body: m.subarray(5) }; };
    const packet = (type, body) => { const head = Buffer.alloc(5); head.write(type); head.writeUInt32BE(body.length + 4, 1); return Buffer.concat([head, body]); };
    const hmac = (key, text) => crypto.createHmac("sha256", key).update(text).digest();
    try {
      const params = Buffer.from("user\0minecraft\0database\0minecraft\0\0");
      const start = Buffer.alloc(8); start.writeUInt32BE(params.length + 8, 0); start.writeUInt32BE(196608, 4);
      c.send(Buffer.concat([start, params]));
      let m = await message();
      assert.equal(m.body.readUInt32BE(0), 10, "SCRAM expected");
      const nonce = crypto.randomBytes(18).toString("base64"), first = `n=,r=${nonce}`;
      const length = Buffer.alloc(4); length.writeUInt32BE(first.length + 3);
      c.send(packet("p", Buffer.concat([Buffer.from("SCRAM-SHA-256\0"), length, Buffer.from(`n,,${first}`)])));
      m = await message();
      const challenge = m.body.subarray(4).toString();
      const [, r, s, i] = /^r=([^,]+),s=([^,]+),i=(\d+)/.exec(challenge);
      const salted = crypto.pbkdf2Sync(secrets.DB_PASSWORD, Buffer.from(s, "base64"), Number(i), 32, "sha256");
      const key = hmac(salted, "Client Key"), final = `c=biws,r=${r}`;
      const signature = hmac(crypto.createHash("sha256").update(key).digest(), `${first},${challenge},${final}`);
      c.send(packet("p", Buffer.from(`${final},p=${Buffer.from(key.map((x, n) => x ^ signature[n])).toString("base64")}`)));
      m = await message();
      assert.equal(m.type, "R", `sign-in refused: ${m.body}`);
    } finally { c.end(); }
  },
  async redis(port, secrets, command = ["PING"], expected = "+PONG") {
    const c = await connect(port);
    const say = async (args) => { c.send(`*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join("")}`); return (await c.read((b) => b.indexOf("\n") + 1)).toString().trim(); };
    try {
      assert.match(await say(["PING"]), /NOAUTH/, "open without a password");
      assert.equal(await say(["AUTH", secrets.REDIS_PASSWORD]), "+OK");
      assert.equal(await say(command), expected);
    } finally { c.end(); }
  },
  async "uptime-kuma"(port) {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000) });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /Uptime Kuma/);
  },
  async luanti(port) {
    const s = dgram.createSocket("udp4");
    try {
      const answer = new Promise((resolve, reject) => { s.once("message", resolve); s.once("error", reject); setTimeout(() => reject(new Error("no answer")), 2000); });
      s.send(Buffer.from("4f45740300000003ffdc0100", "hex"), port, "127.0.0.1"); // a client asking for a peer id
      assert.equal((await answer).subarray(0, 4).toString("hex"), "4f457403");
    } finally { s.close(); }
  },
};

export async function applicationScenario(c, { only, log = console.log } = {}) {
  const pass = (text) => log(`PASS ${text}`);
  const detail = (id) => c.call("GET", `/api/applications/${id}`);
  const until = (id, what, ok, ms = 600_000) => eventually(what, async () => {
    const d = await detail(id);
    if (!ok(d)) throw new Error(`is ${d.status} (${d.statusDetail ?? "no detail"})`);
    return d;
  }, ms);
  const port = async (protocol = "tcp") => (await c.call("GET", `/api/applications/port?port=${20000 + crypto.randomInt(9000)}&protocol=${protocol}`)).port;
  const remove = (id) => c.call("DELETE", `/api/applications/${id}?backup=0`);

  await c.call("PUT", "/api/applications/state", { enabled: true });
  const state = await c.call("GET", "/api/applications/state");
  assert(state.enabled, "the section is off");

  const template = async (b) => {
    const p = await port(b.fields.find((f) => f.key === "port").protocol);
    const answers = Object.fromEntries(b.fields.filter((f) => f.type === "secret").map((f) => [f.key, crypto.randomBytes(16).toString("base64url")]));
    const { definition, secrets } = fromBlueprint(b, { ...answers, port: String(p) });
    const app = await c.call("POST", "/api/applications", { name: `Test ${b.name}`, source: "blueprint", blueprint: b.id, definition, secrets });
    const started = Date.now();
    try {
      await until(app.id, `${b.name} runs`, (d) => { if (d.status === "failed") throw new Error(d.statusDetail); return d.status === "running"; });
      await eventually(`${b.name} answers`, () => probes[b.id](p, secrets));
      if (b.id === "redis") {
        await probes.redis(p, secrets, ["SET", "probe", "kept"], "+OK");
        await c.call("POST", `/api/applications/${app.id}/restart`);
        await until(app.id, "Redis runs again", (d) => d.status === "running");
        await eventually("Redis kept its data", () => probes.redis(p, secrets, ["STRLEN", "probe"], ":4"));
      }
      assert(!JSON.stringify(await detail(app.id)).includes(Object.values(secrets)[0] ?? "\0"), "a secret is in the answer");
      pass(`${b.name} runs and answers on ${p} (${Math.round((Date.now() - started) / 1000)} s with the download)`);
    } finally { await remove(app.id); }
  };

  /** A registry of its own, so that the same tag can get a new and then a broken image. */
  const updates = async () => {
    const registryPort = await port(), name = `craftpanel-test-registry-${process.pid}`, image = `localhost:${registryPort}/probe:1`;
    const publish = async (from) => { await docker("tag", from, image); await docker("push", "-q", image); await docker("rmi", image); };
    await docker("run", "-d", "--rm", "--name", name, "-p", `127.0.0.1:${registryPort}:5000`, "registry:2");
    let id;
    try {
      for (const i of ["redis:7-alpine", "redis:8-alpine", "busybox:1.37"]) await docker("pull", "-q", i);
      await eventually("The registry takes images", () => publish("redis:7-alpine"));
      const p = await port(), secrets = { REDIS_PASSWORD: "throwaway-update-test" };
      const { definition } = fromBlueprint(BLUEPRINTS.find((b) => b.id === "redis"), { port: String(p) });
      definition.services[0].image = image;
      id = (await c.call("POST", "/api/applications", { name: "Test update", source: "image", definition, secrets })).id;
      await until(id, "The first version runs", (d) => d.status === "running");
      await eventually("The first version stores data", () => probes.redis(p, secrets, ["SET", "probe", "kept"], "+OK"));
      const version = async () => (await docker("exec", await docker("ps", "-q", "--filter", `label=site.vctr.craftpanel.application=${id}`), "redis-server", "--version")).match(/v=(\d+)/)[1];
      assert.equal(await version(), "7");

      await publish("redis:8-alpine");
      assert((await c.call("POST", `/api/applications/${id}/updates/check`)).updateAvailable, "the new image was not noticed");
      await c.call("POST", `/api/applications/${id}/update`);
      await until(id, "The update is done", (d) => d.status === "running" && !d.updateAvailable);
      assert.equal(await version(), "8");
      await eventually("The update kept the data", () => probes.redis(p, secrets, ["STRLEN", "probe"], ":4"));
      pass("a new image under the same tag is found and installed; the data stays");

      await publish("busybox:1.37"); // has a shell, but no redis-server
      assert((await c.call("POST", `/api/applications/${id}/updates/check`)).updateAvailable);
      await c.call("POST", `/api/applications/${id}/update`);
      await eventually("The broken update is recorded as failed", async () => {
        const revisions = await c.call("GET", `/api/applications/${id}/revisions`);
        assert(revisions.some((r) => r.reason === "update" && r.state === "failed"), JSON.stringify(revisions.slice(0, 2)));
      }, 300_000);
      await until(id, "The old version runs again", (d) => d.status === "running");
      assert.equal(await version(), "8");
      await eventually("The undone update kept the data", () => probes.redis(p, secrets, ["STRLEN", "probe"], ":4"));
      const backups = await c.call("GET", `/api/applications/${id}/backups`);
      assert(backups.length >= 2, "no backup before the updates");
      pass("an image that doesn't work is undone; version, data and backups are there");
    } finally {
      if (id) await remove(id).catch((e) => log(`could not remove the test application: ${e.message}`));
      await docker("rm", "-f", name).catch(() => undefined);
    }
  };

  const wanted = BLUEPRINTS.filter((b) => !only || only.includes(b.id));
  // Everything starts at once, as after a reboot; every failure is reported, not only the first.
  const results = await Promise.allSettled([...wanted.map(template), ...(!only || only.includes("updates") ? [updates()] : [])]);
  const failed = results.filter((r) => r.status === "rejected");
  for (const f of failed) log(`FAIL ${f.reason.stack}`);
  assert.equal(failed.length, 0, `${failed.length} checks failed`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const c = client(process.argv[2]);
  await c.signIn();
  await applicationScenario(c, { only: process.argv[3]?.split(",") });
  console.log("PASS applications");
}
