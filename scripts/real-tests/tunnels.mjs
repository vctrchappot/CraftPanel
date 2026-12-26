// Internet tunnels against the real services: a Paper server answers a server list ping through a temporary Pinggy
// address, and playit.gg accepts a claim code. Args: <base> [mcVersion] [mcPort]
//   LINK_PLAYIT=1  prints the playit.gg link, waits for you to approve it and pings through the playit.gg address too.
//   KEEP_OPEN=<file>  keeps the instance running until that file exists (for a look in the browser).
import fs from "node:fs";
import net from "node:net";
import dns from "node:dns/promises";
import assert from "node:assert/strict";
import { client } from "./client.mjs";

const [base, mcVersion = "1.21.4", mcPort = "25691"] = process.argv.slice(2);
const c = client(base);
const port = Number(mcPort);

const varint = (n) => {
  const out = [];
  do {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
    n >>>= 7;
  } while (n);
  return Buffer.from(out);
};
/** Minecraft server list ping, like the game's multiplayer screen (including its SRV lookup). */
async function ping(address) {
  let [host, p] = address.split(":");
  if (!p) {
    const srv = await dns.resolveSrv(`_minecraft._tcp.${host}`).catch(() => []);
    [host, p] = srv[0] ? [srv[0].name, srv[0].port] : [host, 25565];
  }
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port: Number(p) });
    s.setTimeout(10_000, () => s.destroy(new Error("ping timeout")));
    s.once("error", reject);
    let buf = Buffer.alloc(0);
    s.once("connect", () => {
      const name = Buffer.from(host);
      const body = Buffer.concat([varint(0), varint(769), varint(name.length), name, Buffer.from([Number(p) >> 8, Number(p) & 255]), varint(1)]);
      s.write(Buffer.concat([varint(body.length), body, Buffer.from([1, 0])]));
    });
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      const start = buf.indexOf("{");
      try {
        resolve(JSON.parse(buf.subarray(start).toString("utf8")));
        s.destroy();
      } catch {
        /* incomplete */
      }
    });
    s.once("close", () => reject(new Error("closed without an answer")));
  });
}
const tunnels = (id) => c.call("GET", `/api/servers/${id}/tunnels`);
async function until(what, fn, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await c.sleep(1000);
  }
}

await c.signIn();
const s = await c.create({ name: "Tunnel test", software: "paper", mcVersion, port, onlineMode: true });
await c.waitInstalled(s.id);
await c.start(s.id);
console.log("Paper is running");

await c.call("PUT", `/api/servers/${s.id}/tunnels/pinggy`, { enabled: true });
const { address } = await until("Pinggy address", async () => {
  const { pinggy } = await tunnels(s.id);
  assert.notEqual(pinggy.state, "error", pinggy.message);
  return pinggy.state === "online" && pinggy;
});
const seen = await ping(address);
assert.match(seen.version.name, /Paper/);
assert.ok((await c.call("GET", `/api/servers/${s.id}/network`)).addresses.public.some((a) => a.address === address));
console.log(`ok: ${seen.version.name} answers through Pinggy`);

await c.call("POST", "/api/tunnels/playit/link");
const { claim } = (await tunnels(s.id)).playit.account;
assert.equal(claim.state, "waiting");
console.log("ok: playit.gg knows the claim code");
if (process.env.LINK_PLAYIT) {
  console.log(`Open and approve: ${claim.url}`);
  await until("approval", async () => (await tunnels(s.id)).playit.account.linked, 14 * 60_000);
  await c.call("PUT", `/api/servers/${s.id}/tunnels/playit`, { enabled: true });
  const playit = await until("playit.gg address", async () => {
    const t = (await tunnels(s.id)).playit;
    return t.state === "online" && t;
  }, 180_000);
  await until("answer through playit.gg", () => ping(playit.address).catch(() => null), 120_000);
  console.log("ok: the server answers through playit.gg");
  await c.call("DELETE", `/api/servers/${s.id}/tunnels/playit`);
} else if (!process.env.KEEP_OPEN) await c.call("POST", "/api/tunnels/playit/link/cancel");

if (process.env.KEEP_OPEN) {
  console.log(`open: ${base}/server/?id=${s.id}&tab=network`);
  while (!fs.existsSync(process.env.KEEP_OPEN)) await c.sleep(1000);
}
await c.call("PUT", `/api/servers/${s.id}/tunnels/pinggy`, { enabled: false });
await until("closed tunnel", () => ping(address).then(() => false, () => true), 30_000);
console.log("ok: the address is dead after closing the link");
await c.stop(s.id);
console.log("PASS tunnels");
