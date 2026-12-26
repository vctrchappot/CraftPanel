/** Minecraft's server list ping, as the game's multiplayer screen does it: does a server answer at this address? */
import dns from "node:dns/promises";
import net from "node:net";

export interface PingResult {
  /** e.g. "Paper 1.21.4". */
  version: string;
  /** From the question to the answer, through whatever is in between. */
  latencyMs: number;
}

const MAX_ANSWER = 512 * 1024;

function varint(n: number): Buffer {
  const out: number[] = [];
  do {
    out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
    n >>>= 7;
  } while (n);
  return Buffer.from(out);
}
/** The number at `at` and where it ends; null while bytes are missing. */
function readVarint(b: Buffer, at: number): { value: number; next: number } | null {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const byte = b[at + i];
    if (byte === undefined) return null;
    value |= (byte & 0x7f) << (7 * i);
    if (!(byte & 0x80)) return { value, next: at + i + 1 };
  }
  throw new Error("not a Minecraft server");
}
const packet = (id: number, data = Buffer.alloc(0)) => {
  const body = Buffer.concat([varint(id), data]);
  return Buffer.concat([varint(body.length), body]);
};

/** Splits "host", "host:port" and "[ipv6]:port". */
export function splitAddress(address: string): { host: string; port: number | null } {
  const m = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/.exec(address);
  return m ? { host: m[1] ?? m[2]!, port: m[3] ? Number(m[3]) : null } : { host: address, port: null };
}

/** Rejects when no Minecraft server answers. */
export async function pingMinecraft(address: string, opts: { timeoutMs?: number } = {}): Promise<PingResult> {
  const typed = splitAddress(address);
  let to = { host: typed.host, port: typed.port ?? 25565 };
  // Without a port the game looks for an SRV record first; playit.gg's addresses rely on it.
  if (typed.port === null && !net.isIP(typed.host)) {
    const srv = (await dns.resolveSrv(`_minecraft._tcp.${typed.host}`).catch(() => []))[0];
    if (srv) to = { host: srv.name, port: srv.port };
  }
  const name = Buffer.from(typed.host);
  return new Promise((resolve, reject) => {
    const s = net.connect(to);
    let buf = Buffer.alloc(0);
    let asked = 0;
    const timer = setTimeout(() => s.destroy(new Error("no answer in time")), opts.timeoutMs ?? 8000);
    s.once("error", reject);
    s.once("close", () => {
      clearTimeout(timer);
      reject(new Error("closed without an answer"));
    });
    s.once("connect", () => {
      asked = performance.now();
      s.write(Buffer.concat([packet(0, Buffer.concat([varint(767), varint(name.length), name, Buffer.from([to.port >> 8, to.port & 255]), varint(1)])), packet(0)]));
    });
    s.on("data", (d: Buffer) => {
      try {
        buf = Buffer.concat([buf, d]);
        if (buf.length > MAX_ANSWER) throw new Error("not a Minecraft server");
        const length = readVarint(buf, 0);
        if (!length || buf.length < length.next + length.value) return;
        const id = readVarint(buf, length.next);
        const text = id && readVarint(buf, id.next);
        if (!text || id.value !== 0) throw new Error("not a Minecraft server");
        const status = JSON.parse(buf.toString("utf8", text.next, text.next + text.value)) as { version?: { name?: unknown } } | null;
        if (!status?.version) throw new Error("not a Minecraft server");
        resolve({ version: String(status.version.name ?? "").slice(0, 100), latencyMs: Math.round(performance.now() - asked) });
        s.destroy();
      } catch (err) {
        s.destroy(err as Error);
      }
    });
  });
}
