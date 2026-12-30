import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { ContainerService, demux, DockerEngine, EngineClient, EngineError, type ContainerEngine } from "../src";

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of close.splice(0).reverse()) await c(); });
const dir = async () => {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), "cp-ct-"));
  close.push(() => fsp.rm(d, { recursive: true, force: true }));
  return d;
};

async function pair(engine: Partial<ContainerEngine>) {
  const socket = path.join(await dir(), "s.sock");
  const service = new ContainerService(engine as ContainerEngine, socket);
  await service.listen();
  close.push(() => service.close());
  return { socket, client: new EngineClient(socket), service };
}

// Unix sockets; the container service exists on Linux only.
describe.skipIf(process.platform === "win32")("container service", () => {
  it("passes on results, progress and errors with their hint", async () => {
    const { client, socket } = await pair({
      stats: async () => null,
      pull: async (image, _auth, progress) => { progress("Downloading", 50); return { image } as never; },
      start: async () => { throw new EngineError("port_in_use", "Port 80 is taken", "Choose another"); },
    });
    const seen: unknown[] = [];
    expect(await client.pull("a", null, (...e) => seen.push(e))).toEqual({ image: "a" });
    expect(seen).toEqual([["Downloading", 50]]);
    expect(await client.stats("x")).toBeNull();
    await expect(client.start("x")).rejects.toMatchObject({ code: "port_in_use", message: "Port 80 is taken", hint: "Choose another" });
    expect(fs.statSync(socket).mode & 0o007).toBe(0);
  });

  it("knows only its own calls", async () => {
    const { client } = await pair({});
    for (const name of ["constructor", "__proto__", "exec", "toString"]) await expect((client as any).call(name)).rejects.toMatchObject({ code: "unknown_call" });
  });

  it("stops following when the dashboard leaves", async () => {
    let ended = false;
    const { client } = await pair({ followLogs: async (_id, _tail, on, signal) => { on({ ts: 1, service: "a", stream: "stdout", text: "hi" }); await new Promise<void>((r) => signal.addEventListener("abort", () => r())); ended = true; } });
    const abort = new AbortController();
    const lines: string[] = [];
    const done = client.followLogs("x", 10, (l) => { lines.push(l.text); abort.abort(); }, abort.signal);
    await expect(done).rejects.toThrow();
    await expect.poll(() => ended).toBe(true);
    expect(lines).toEqual(["hi"]);
  });

  it("carries archives and notices a broken one", async () => {
    let stored = "";
    const { client } = await pair({
      exportVolume: async (id) => id === "bad" ? Readable.from((async function* () { yield Buffer.from("half"); await new Promise((r) => setTimeout(r, 50)); throw new Error("gone"); })()) : Readable.from([Buffer.from("tar "), Buffer.from("data")]),
      importVolume: async (_i, _v, _g, _m, tar) => { for await (const d of tar) stored += d; },
    });
    const read = async (id: string) => { let s = ""; for await (const d of await client.exportVolume(id, "v", 1, "i")) s += d; return s; };
    expect(await read("ok")).toBe("tar data");
    await expect(read("bad")).rejects.toThrow();
    await client.importVolume("x", "v", 1, "i", Readable.from([Buffer.from("abc")]));
    expect(stored).toBe("abc");
  });

  it("says what is missing", async () => {
    const d = await dir();
    await expect(new EngineClient(path.join(d, "none")).info()).rejects.toMatchObject({ code: "no_service" });
    await expect(new DockerEngine({ socket: path.join(d, "none"), instance: "t" }).list()).rejects.toMatchObject({ code: "no_docker" });
  });

  it("refuses a Docker that is too old", async () => {
    const socket = path.join(await dir(), "d.sock");
    const server = http.createServer((_req, res) => res.end(JSON.stringify({ Version: "24.0", ApiVersion: "1.43", Os: "linux", Arch: "amd64" }))).listen(socket);
    close.push(() => new Promise((r) => server.close(r)));
    await new Promise((r) => server.once("listening", r));
    await expect(new DockerEngine({ socket, instance: "t" }).info()).rejects.toMatchObject({ code: "too_old" });
  });

  it("shows every log line once, also when stdout and stderr arrive out of order", async () => {
    const socket = path.join(await dir(), "d.sock");
    const at = (n: number) => `2026-01-01T00:00:00.00000000${n}Z`;
    let streams = 0;
    const server = http.createServer((req, res) => {
      if (!req.url!.includes("/logs")) return res.end(JSON.stringify([{ Id: "c1", State: "running", Labels: {} }]));
      // The second stream starts where the first one ended, and Docker repeats the line of that moment.
      if (!streams++) return res.end(Buffer.concat([frame(1, `${at(1)} one\n`), frame(1, `${at(3)} three\n`), frame(2, `${at(2)} two\n`), frame(2, `${at(3)} too\n`)]));
      res.write(Buffer.concat([frame(1, `${at(3)} three\n`), frame(1, `${at(4)} four\n`)]));
    }).listen(socket);
    close.push(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
    await new Promise((r) => server.once("listening", r));
    const lines: string[] = [];
    const stop = new AbortController();
    const following = new DockerEngine({ socket, instance: "t" }).followLogs("abcdefabcdef", 100, (l) => lines.push(l.text), stop.signal);
    await expect.poll(() => lines, { timeout: 10_000 }).toEqual(["one", "three", "two", "too", "four"]);
    stop.abort(); await following;
  });
});

const frame = (kind: number, text: string) => { const b = Buffer.from(text); const h = Buffer.alloc(8); h[0] = kind; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };

it("takes Docker's log stream apart wherever it is cut", async () => {
  const all = Buffer.concat([frame(1, "one\ntw"), frame(2, "err ü\n"), frame(1, "o\nlast")]);
  for (const size of [1, 5, 1000]) {
    const chunks = Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.subarray(i * size, (i + 1) * size));
    const out: string[] = [];
    for await (const l of demux(Readable.from(chunks))) out.push(`${l.stream}:${l.text}`);
    expect(out).toEqual(["stdout:one", "stderr:err ü", "stdout:two", "stdout:last"]);
  }
});
