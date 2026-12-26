import fs from "node:fs/promises";
import fss from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createZip, extractZip, listZip, SafeDir } from "../src/index";

// Links need extra rights on Windows; there the same checks are covered through junctions by the sandbox tests.
const links = process.platform !== "win32";
let base: string, root: string, outside: string, dir: SafeDir;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "cp-safe-"));
  root = path.join(base, "server");
  outside = path.join(base, "panel");
  await fs.mkdir(root);
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.db"), "secret");
  dir = new SafeDir(root);
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

describe("SafeDir", () => {
  it("reads, writes, lists, moves and removes", async () => {
    await dir.writeFile("a/b/c.txt", "hello");
    expect((await dir.readFile("a/b/c.txt", 100)).toString()).toBe("hello");
    expect(await dir.readFileIfExists("nope", 100)).toBeNull();
    await dir.writeFile("empty", "");
    expect((await dir.readFile("empty", 100)).length).toBe(0);
    expect((await dir.walk()).map((e) => e.rel).sort()).toEqual(["a", "a/b", "a/b/c.txt", "empty"]);
    expect(await dir.size()).toBe(5);
    await dir.move("a/b/c.txt", "x/y.txt");
    await expect(dir.move("empty", "x/y.txt")).rejects.toThrow(/already exists/);
    await dir.move("empty", "x/y.txt", { replace: true });
    await dir.rm("x");
    await dir.rm("x", { force: true });
    await expect(dir.rm("x")).rejects.toThrow(/ENOENT/);
    await expect(dir.rm("")).rejects.toThrow(/root/);
    expect(await dir.names("")).toEqual(["a"]);
    expect(await fs.readdir(path.join(root, "a", "b"))).toEqual([]);
  });

  it("refuses paths that leave the folder", async () => {
    for (const p of ["../panel/secret.db", "a/../../panel/secret.db", "C:\\x", "//host/x", "a\0b"]) await expect(dir.readFile(p, 100)).rejects.toThrow();
  });

  it("limits how much it reads", async () => {
    await dir.writeFile("big", Buffer.alloc(2048));
    await expect(dir.readFile("big", 1024)).rejects.toThrow(/too large/);
  });

  it.skipIf(!links)("never follows a link, neither at the end nor on the way", async () => {
    await fs.symlink(outside, path.join(root, "plugins"));
    await fs.symlink(path.join(outside, "secret.db"), path.join(root, "eula.txt"));
    await expect(dir.readFile("eula.txt", 100)).rejects.toThrow(/Symbolic links/);
    await expect(dir.readFile("plugins/secret.db", 100)).rejects.toThrow(/Symbolic links/);
    await expect(dir.writeFile("eula.txt", "x")).rejects.toThrow(/Symbolic links/);
    await expect(dir.writeFile("plugins/new.txt", "x")).rejects.toThrow(/Symbolic links/);
    await expect(dir.mkdir("plugins/new")).rejects.toThrow(/Symbolic links/);
    await expect(dir.rm("plugins/secret.db")).rejects.toThrow(/Symbolic links/);
    await fs.writeFile(path.join(root, "f"), "f");
    await expect(dir.move("f", "plugins/f")).rejects.toThrow(/Symbolic links/);
    expect(await dir.walk()).toHaveLength(1);
    // Removing the link leaves its target alone.
    await dir.rm("plugins");
    expect(await fs.readFile(path.join(outside, "secret.db"), "utf8")).toBe("secret");
    expect(await fs.readdir(outside)).toEqual(["secret.db"]);
  });

  it.skipIf(!links)("removes a tree with links in it without touching their targets", async () => {
    await fs.mkdir(path.join(root, "world", "region"), { recursive: true });
    await fs.symlink(outside, path.join(root, "world", "region", "out"));
    await dir.rm("world");
    expect(await fs.readdir(outside)).toEqual(["secret.db"]);
  });

  it.skipIf(!links)("does not hang on a pipe", async () => {
    execFileSync("mkfifo", [path.join(root, "latest.log")]);
    await expect(dir.readFile("latest.log", 100)).rejects.toThrow(/Not a file/);
    expect(await dir.entries("")).toEqual([]);
  });

  it.skipIf(!links)("holds while the folder is being swapped for a link all the time", async () => {
    await fs.mkdir(path.join(root, "plugins"));
    await fs.writeFile(path.join(root, "plugins", "secret.db"), "harmless");
    let stop = false;
    const swap = (async () => {
      while (!stop) {
        fss.renameSync(path.join(root, "plugins"), path.join(root, "aside"));
        // A write may recreate the folder in the gap.
        fss.rmSync(path.join(root, "plugins"), { recursive: true, force: true });
        try { fss.symlinkSync(outside, path.join(root, "plugins")); } catch { fss.rmSync(path.join(root, "plugins"), { recursive: true, force: true }); fss.renameSync(path.join(root, "aside"), path.join(root, "plugins")); continue; }
        await new Promise(setImmediate);
        fss.unlinkSync(path.join(root, "plugins"));
        fss.renameSync(path.join(root, "aside"), path.join(root, "plugins"));
        await new Promise(setImmediate);
      }
    })();
    const read = new Set<string>();
    for (let i = 0; i < 300; i++) {
      await dir.readFile("plugins/secret.db", 100).then((b) => read.add(b.toString()), () => undefined);
      await dir.writeFile(`plugins/w${i % 5}`, "x").catch(() => undefined);
    }
    stop = true;
    await swap;
    // Only Linux can rule the last few microseconds out; elsewhere a file may land there, never over an existing one.
    if (process.platform === "linux") {
      expect(read.has("secret")).toBe(false);
      expect(await fs.readdir(outside)).toEqual(["secret.db"]);
    }
    expect(await fs.readFile(path.join(outside, "secret.db"), "utf8")).toBe("secret");
  });
});

describe.skipIf(!links)("archives and links", () => {
  it("does not put a file into an archive that was swapped for a link after listing", async () => {
    await fs.writeFile(path.join(root, "a.txt"), "aaaaaa");
    const swapping = new (class extends SafeDir {
      override async walk(...args: Parameters<SafeDir["walk"]>) {
        const out = await super.walk(...args);
        await fs.rm(path.join(root, "a.txt"));
        await fs.symlink(path.join(outside, "secret.db"), path.join(root, "a.txt"));
        return out;
      }
    })(root);
    const destination = path.join(base, "out.zip");
    await expect(createZip({ sourceDir: swapping, destination })).rejects.toThrow(/Symbolic links/);
    await expect(fs.access(destination)).rejects.toThrow();
  });

  it("extracts neither through a link at the file's place nor through one on the way", async () => {
    await dir.writeFile("config/x.db", "from archive");
    const zip = path.join(base, "a.zip");
    await createZip({ sourceDir: root, destination: zip });
    expect((await listZip(zip)).map((e) => e.name)).toContain("config/x.db");
    for (const plant of [() => fs.symlink(outside, path.join(root, "config")), async () => { await fs.mkdir(path.join(root, "config")); await fs.symlink(path.join(outside, "secret.db"), path.join(root, "config", "x.db")); }]) {
      await fs.rm(path.join(root, "config"), { recursive: true, force: true });
      await plant();
      await expect(extractZip({ file: zip, destination: root })).rejects.toThrow(/Symbolic links/);
    }
    expect(await fs.readFile(path.join(outside, "secret.db"), "utf8")).toBe("secret");
    expect(await fs.readdir(outside)).toEqual(["secret.db"]);
  });
});
