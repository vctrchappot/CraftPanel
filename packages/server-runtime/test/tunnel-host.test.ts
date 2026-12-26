import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeClient, RuntimeService, TunnelHost, type TunnelLine } from "../src/index";

process.env.CRAFTPANEL_ISOLATION = "off";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });
async function dataDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cp-tun-"));
  cleanup.push(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}
/** Runs the "program" as a Node script, wherever it was asked for. */
const nodeSpawn = ((_file: string, args: string[], opts: object) => spawn(process.execPath, ["-e", args[0]!, ...args.slice(1)], opts)) as unknown as typeof spawn;
const host = (dir: string) => {
  const h = new TunnelHost(dir, { spawn: nodeSpawn });
  cleanup.push(() => h.shutdown());
  return h;
};
const FOREVER = "setInterval(()=>{},1000);";

describe("tunnel processes", () => {
  it("keeps the important lines however much follows and reports the end once", async () => {
    const h = host(await dataDir());
    const exits = vi.fn();
    h.on("exit", exits);
    await h.open("pinggy:a", "k", { program: "ssh", args: ["console.log('tcp://x:1');for(let i=0;i<200;i++)console.log('noise',i);console.error('bye');process.exitCode=3"], keep: ["tcp://"] });
    await vi.waitFor(() => expect(exits).toHaveBeenCalledTimes(1));
    const t = h.list()[0]!;
    expect(t).toMatchObject({ id: "pinggy:a", key: "k", running: false, exit: { code: 3, error: null } });
    expect(t.lines.length).toBeLessThanOrEqual(45);
    expect(t.lines[0]).toEqual({ text: "tcp://x:1", err: false });
    expect(t.lines).toContainEqual({ text: "bye", err: true });
  });

  it("hands keys over in private files that go away with the tunnel", async () => {
    const dir = await dataDir();
    const h = host(dir);
    await h.open("vps:a", "k", { program: "ssh", args: ["console.log(process.argv[1]);" + FOREVER, "{file:key}"], files: { key: "secret" } });
    const file = await vi.waitFor(() => { const l = h.list()[0]!.lines[0]; expect(l).toBeTruthy(); return l!.text; });
    expect(await fs.readFile(file, "utf8")).toBe("secret");
    if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await expect(h.open("vps:a", "k", { program: "ssh", args: [FOREVER] })).rejects.toThrow(/already open/);
    await h.close("vps:a");
    await expect(fs.stat(file)).rejects.toThrow();
    expect(h.list()).toEqual([]);
  });

  it("starts nothing but ssh and programs in the tunnels folder", async () => {
    const dir = await dataDir();
    const h = host(dir);
    for (const program of [process.execPath, "bash", path.join(dir, "tunnels", "..", "x")]) await expect(h.open("vps:a", "k", { program, args: [] })).rejects.toThrow();
    if (process.platform !== "win32") {
      await fs.symlink(process.execPath, path.join(dir, "tunnels", "link"));
      await expect(h.open("vps:a", "k", { program: path.join(dir, "tunnels", "link"), args: [] })).rejects.toThrow(/not a tunnel program/);
    }
    for (const id of ["", "../x", "a:b/c", "A"]) await expect(h.open(id, "k", { program: "ssh", args: [] })).rejects.toThrow(/Invalid/);
    await expect(h.open("vps:a", "k", { program: "ssh", args: [], files: { "../x": "" } })).rejects.toThrow(/Invalid/);
  });

  it("OpenSSH accepts the key file", async (t) => {
    const dir = await dataDir();
    const tool = (args: string[]) => execFileSync("ssh-keygen", args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    try { tool(["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", path.join(dir, "id")]); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return t.skip();
      throw err;
    }
    const h = host(dir);
    await h.open("vps:a", "k", { program: "ssh", args: ["console.log(process.argv[1]);" + FOREVER, "{file:key}"], files: { key: await fs.readFile(path.join(dir, "id"), "utf8") } });
    const file = await vi.waitFor(() => { const l = h.list()[0]!.lines[0]; expect(l).toBeTruthy(); return l!.text; });
    // Reading the private key makes the same permission check as a connection.
    expect(tool(["-y", "-f", file]).trim().split(" ")[1]).toBe((await fs.readFile(path.join(dir, "id.pub"), "utf8")).split(" ")[1]);
  });

  it("stay open while the dashboard is away and are picked up again", async () => {
    const dir = await dataDir();
    const runtime = new RuntimeService(dir);
    (runtime.tunnels as unknown as { opts: { spawn: typeof spawn } }).opts.spawn = nodeSpawn;
    await runtime.listen();
    cleanup.push(() => runtime.close(2000));
    const connect = async () => {
      const c = new RuntimeClient(dir, () => undefined);
      await c.connect();
      cleanup.push(() => c.disconnect());
      return c;
    };
    const first = await connect();
    const seen: TunnelLine[] = [];
    first.tunnelRunner!.on("line", (_id, l) => seen.push(l));
    await first.tunnelRunner!.open("playit", "v1", { program: "ssh", args: ["process.stdin.on('data',(d)=>console.log('in',String(d)));" + FOREVER], input: "hello\n" });
    await vi.waitFor(() => expect(seen).toContainEqual({ text: "in hello", err: false }));
    await first.disconnect();
    expect(runtime.tunnels.list()[0]!.running).toBe(true);

    const second = await connect();
    expect(second.tunnelRunner!.list()).toMatchObject([{ id: "playit", key: "v1", running: true, lines: [{ text: "in hello" }] }]);
    await expect(second.tunnelRunner!.open("vps:x", "k", { program: "/bin/sh", args: [] })).rejects.toThrow();
    expect(second.tunnelRunner!.list()).toHaveLength(1);
    await second.tunnelRunner!.close("playit");
    expect(runtime.tunnels.list()).toEqual([]);
  });
});
