// A few bytes of the Minecraft protocols, enough to see whether a server answers and what it thinks of a visitor.
import net from "node:net";
import dns from "node:dns/promises";

const varint = (n) => {
  const out = [];
  do {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
    n >>>= 7;
  } while (n);
  return Buffer.from(out);
};
const packet = (id, data = Buffer.alloc(0)) => {
  const body = Buffer.concat([varint(id), data]);
  return Buffer.concat([varint(body.length), body]);
};
const string = (s) => Buffer.concat([varint(Buffer.byteLength(s)), Buffer.from(s)]);
const handshake = (host, port, next, protocol = 769) => packet(0, Buffer.concat([varint(protocol), string(host), Buffer.from([port >> 8, port & 255]), varint(next)]));

/** Minecraft server list ping, like the game's multiplayer screen (including its SRV lookup). */
export async function ping(address) {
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
      s.write(Buffer.concat([handshake(host, Number(p), 1), packet(0)]));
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

/** Starts to log in as `name` and gives up, so the server writes a line with the address it sees (protocol 769: 1.21.4). */
export function knock(address, name) {
  const [host, port] = address.split(":");
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port: Number(port) }, () => {
      s.write(Buffer.concat([handshake(host, Number(port), 2), packet(0, Buffer.concat([string(name), Buffer.alloc(16, 7)]))]));
      setTimeout(() => s.destroy(), 1500);
    });
    s.once("error", reject);
    s.once("close", resolve);
  });
}
