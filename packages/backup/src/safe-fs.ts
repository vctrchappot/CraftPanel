import crypto from "node:crypto";
import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { isInside, PathError, resolveInside } from "./safe-path";

/**
 * File access inside a folder somebody else can change at any moment. A plugin may swap a folder or a file for a link
 * between a check and the use of the same path, so checking a path first and opening it afterwards is not enough.
 *
 * On Linux every folder on the way is opened without following links, and its children are addressed through that open
 * handle (`/proc/self/fd/<n>/<name>`, the equivalent of openat): what was checked is what is used. Windows and macOS
 * have no such path form for Node; there every component is checked and an opened file is compared with what was
 * checked, before a single byte is read or written.
 */

const LINUX = process.platform === "linux";
/** Linux's O_PATH (not in node:fs): a handle for walking that needs only search permission. */
const O_PATH = 0o10000000;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const MAX_DEPTH = 200;
const LINK = "Symbolic links are not accessible through CraftPanel";

let procChecked: Promise<boolean> | null = null;
/** Containers without /proc fall back to the checked paths of the other systems. */
const handlePaths = () => (procChecked ??= LINUX ? fsp.access("/proc/self/fd").then(() => true, () => false) : Promise.resolve(false));

interface HeldDir {
  /** Use as a prefix for children; stays valid (Linux: also pinned) until closed. */
  path: string;
  close(): Promise<void>;
}

export interface OpenFile {
  handle: FileHandle;
  size: number;
  mtimeMs: number;
}

export interface AtomicWrite {
  stream: fs.WriteStream;
  /** Puts the finished file in place. */
  finalize(opts?: { mtime?: Date }): Promise<void>;
  /** Drops it; harmless after finalize. */
  abort(): Promise<void>;
}

export interface TreeEntry {
  /** Relative to the walked folder, `/` separators. */
  rel: string;
  name: string;
  dir: boolean;
  size: number;
  mtime: Date;
}

/** Code of a filesystem error, or undefined. */
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;

export class SafeDir {
  private real: string | null = null;

  constructor(public readonly root: string) {}

  /** The root itself belongs to CraftPanel's side; an administrator may have made it a link. */
  protected async realRoot(): Promise<string> {
    return (this.real ??= await fsp.realpath(this.root));
  }

  protected async segments(rel: string): Promise<string[]> {
    const root = await this.realRoot();
    return path.relative(root, resolveInside(root, rel || ".")).split(path.sep).filter(Boolean);
  }

  /** A folder inside this one as a `SafeDir` of its own; the way to it is walked again for every access. */
  sub(rel: string): SafeDir {
    return new SubDir(this, rel);
  }

  private async openChildDir(parent: string, name: string): Promise<HeldDir> {
    const child = parent === "" ? name : path.join(parent, name);
    if (await handlePaths()) {
      let handle: FileHandle;
      try {
        handle = await fsp.open(child, O_PATH | fs.constants.O_DIRECTORY | NOFOLLOW);
      } catch (err) {
        if (codeOf(err) === "ENOTDIR" || codeOf(err) === "ELOOP") {
          const st = await fsp.lstat(child).catch(() => null);
          if (st?.isSymbolicLink()) throw new PathError(LINK);
        }
        throw err;
      }
      return { path: `/proc/self/fd/${handle.fd}`, close: () => handle.close() };
    }
    const st = await fsp.lstat(child);
    if (st.isSymbolicLink()) throw new PathError(LINK);
    if (!st.isDirectory()) throw Object.assign(new Error(`ENOTDIR: not a directory, ${name}`), { code: "ENOTDIR" });
    return { path: child, close: async () => undefined };
  }

  private async hold(segments: string[], create = false): Promise<HeldDir> {
    if (segments.length > MAX_DEPTH) throw new PathError("Folders are nested too deeply");
    const root = await this.realRoot();
    let current: HeldDir = (await handlePaths()) ? await this.openChildDir("", root) : { path: root, close: async () => undefined };
    for (const name of segments) {
      const parent = current;
      try {
        try {
          current = await this.openChildDir(parent.path, name);
        } catch (err) {
          if (!create || codeOf(err) !== "ENOENT") throw err;
          await fsp.mkdir(path.join(parent.path, name)).catch((e) => {
            if (codeOf(e) !== "EEXIST") throw e;
          });
          current = await this.openChildDir(parent.path, name);
        }
      } finally {
        await parent.close();
      }
    }
    return current;
  }

  /** Runs `fn` with a path for `rel` whose parent folder cannot be exchanged underneath it. */
  private async at<T>(rel: string, fn: (file: string, name: string) => Promise<T>, create = false): Promise<T> {
    const segments = await this.segments(rel);
    const name = segments.pop();
    const dir = await this.hold(segments, create);
    try {
      return await fn(name === undefined ? dir.path : path.join(dir.path, name), name ?? "");
    } finally {
      await dir.close();
    }
  }

  /** Where the handle form is not available: the folder an entry was just created or opened in must still be inside. */
  private async stillInside(file: string): Promise<boolean> {
    if (await handlePaths()) return true;
    return isInside(await this.realRoot(), await fsp.realpath(path.dirname(file)));
  }

  /**
   * Whether an opened file is the one found at this place inside the folder. Looked at several times, because the
   * folder could be exchanged and put back between two looks; without handle paths that can't be ruled out entirely.
   */
  private async stillThere(file: string, opened: fs.BigIntStats): Promise<boolean> {
    for (let i = 0; i < 3; i++) {
      const real = await fsp.realpath(file);
      const st = await fsp.lstat(real, { bigint: true });
      if (!isInside(await this.realRoot(), real) || st.ino !== opened.ino || st.dev !== opened.dev) return false;
    }
    return true;
  }

  private async openPath(file: string): Promise<OpenFile> {
    // Looking first keeps devices and pipes from being opened at all; O_NONBLOCK covers one appearing in between.
    const seen = await fsp.lstat(file, { bigint: true });
    if (seen.isSymbolicLink()) throw new PathError(LINK);
    if (!seen.isFile()) throw new PathError("Not a file");
    const handle = await fsp.open(file, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK).catch((err) => {
      throw codeOf(err) === "ELOOP" ? new PathError(LINK) : err;
    });
    try {
      const st = await handle.stat({ bigint: true });
      if (!st.isFile()) throw new PathError("Not a file");
      if (!(await handlePaths()) && !(await this.stillThere(file, st))) throw new PathError("The file changed while it was being opened");
      return { handle, size: Number(st.size), mtimeMs: Number(st.mtimeMs) };
    } catch (err) {
      await handle.close();
      throw err;
    }
  }

  /** Opens a regular file for reading. The caller closes the handle. */
  async open(rel: string): Promise<OpenFile> {
    return this.at(rel, (file) => this.openPath(file));
  }

  /** Reads a whole file; anything over `maxBytes` is refused instead of filling the memory. */
  async readFile(rel: string, maxBytes: number): Promise<Buffer> {
    const { handle, size } = await this.open(rel);
    try {
      if (size > maxBytes) throw new PathError(`File is too large (limit ${Math.round(maxBytes / 1024 / 1024) || 1} MB)`);
      const out = Buffer.alloc(size);
      let at = 0;
      while (at < size) {
        const { bytesRead } = await handle.read(out, at, size - at, at);
        if (!bytesRead) break;
        at += bytesRead;
      }
      return out.subarray(0, at);
    } finally {
      await handle.close();
    }
  }

  /** `readFile`, or null when there is no such file. */
  async readFileIfExists(rel: string, maxBytes: number): Promise<Buffer | null> {
    try {
      return await this.readFile(rel, maxBytes);
    } catch (err) {
      if (codeOf(err) === "ENOENT") return null;
      throw err;
    }
  }

  async hashFile(rel: string, algorithm: string): Promise<string> {
    const { handle } = await this.open(rel);
    const hash = crypto.createHash(algorithm);
    await pipeline(handle.createReadStream(), hash);
    return hash.digest("hex");
  }

  /** What `rel` is; links are refused. */
  async stat(rel: string): Promise<fs.Stats> {
    return this.at(rel, async (file, name) => {
      const st = name === "" ? await fsp.stat(file) : await fsp.lstat(file);
      if (st.isSymbolicLink()) throw new PathError(LINK);
      return st;
    });
  }

  async exists(rel: string): Promise<boolean> {
    return this.stat(rel).then(() => true, () => false);
  }

  /** Files and folders directly inside `rel` (links and special files are left out). */
  async entries(rel: string): Promise<TreeEntry[]> {
    const dir = await this.hold(await this.segments(rel));
    try {
      return await this.entriesOf(dir.path, "");
    } finally {
      await dir.close();
    }
  }

  /** Names directly inside `rel`, empty when it doesn't exist. */
  async names(rel: string): Promise<string[]> {
    return this.entries(rel).then((list) => list.map((e) => e.name), () => []);
  }

  private async entriesOf(dir: string, prefix: string): Promise<TreeEntry[]> {
    const names = await fsp.readdir(dir);
    const out: TreeEntry[] = [];
    for (let i = 0; i < names.length; i += 64) {
      out.push(...(await Promise.all(names.slice(i, i + 64).map(async (name) => {
        const st = await fsp.lstat(path.join(dir, name)).catch(() => null);
        if (!st || !(st.isFile() || st.isDirectory())) return [];
        return [{ rel: prefix + name, name, dir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, mtime: st.mtime }];
      }))).flat());
    }
    return out;
  }

  /** Every file and folder below `rel`, folders before their contents. `skip` also keeps a folder from being entered. */
  async walk(rel = "", skip?: (rel: string, dir: boolean) => boolean): Promise<TreeEntry[]> {
    const out: TreeEntry[] = [];
    const visit = async (dir: HeldDir, prefix: string, depth: number) => {
      if (depth > MAX_DEPTH) throw new PathError("Folders are nested too deeply");
      for (const e of await this.entriesOf(dir.path, prefix)) {
        if (skip?.(e.rel, e.dir)) continue;
        out.push(e);
        if (!e.dir) continue;
        const child = await this.openChildDir(dir.path, e.name);
        try {
          await visit(child, `${e.rel}/`, depth + 1);
        } finally {
          await child.close();
        }
      }
    };
    const top = await this.hold(await this.segments(rel));
    try {
      await visit(top, "", 0);
    } finally {
      await top.close();
    }
    return out;
  }

  /** Total bytes of the files below `rel`; what disappears or cannot be read meanwhile counts as nothing. */
  async size(rel = ""): Promise<number> {
    const add = async (dir: HeldDir, depth: number): Promise<number> => {
      let total = 0;
      if (depth > MAX_DEPTH) return 0;
      for (const e of await this.entriesOf(dir.path, "").catch(() => [])) {
        total += e.size;
        const child = e.dir ? await this.openChildDir(dir.path, e.name).catch(() => null) : null;
        if (!child) continue;
        try {
          total += await add(child, depth + 1);
        } finally {
          await child.close();
        }
      }
      return total;
    };
    const top = await this.segments(rel).then((s) => this.hold(s)).catch(() => null);
    if (!top) return 0;
    try {
      return await add(top, 0);
    } finally {
      await top.close();
    }
  }

  /**
   * Starts writing `rel`: a new, unpredictably named file next to it, renamed over it by `finalize`. Missing folders
   * are created; a link at `rel` is refused.
   */
  async write(rel: string, opts: { mode?: number } = {}): Promise<AtomicWrite> {
    const segments = await this.segments(rel);
    const name = segments.pop();
    if (name === undefined) throw new PathError("Not a file");
    const dir = await this.hold(segments, true);
    const target = path.join(dir.path, name);
    const tmp = path.join(dir.path, `.craftpanel-${crypto.randomUUID()}.tmp`);
    let handle: FileHandle;
    try {
      const there = await fsp.lstat(target).catch(() => null);
      if (there?.isSymbolicLink()) throw new PathError(LINK);
      if (there?.isDirectory()) throw new PathError("There is a folder with that name");
      handle = await fsp.open(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, opts.mode ?? 0o666);
      if (!(await this.stillInside(tmp).catch(() => false))) {
        await handle.close();
        await fsp.rm(tmp, { force: true });
        throw new PathError("The folder changed while a file was being written");
      }
    } catch (err) {
      await dir.close();
      throw err;
    }
    const stream = handle.createWriteStream({ autoClose: false });
    // A failed write is reported by whoever feeds the stream; without a listener it would end the process.
    stream.on("error", () => undefined);
    let open = true;
    const finish = async (fn: () => Promise<void>) => {
      if (!open) return;
      open = false;
      try {
        await fn();
      } finally {
        await handle.close().catch(() => undefined);
        await dir.close();
      }
    };
    return {
      stream,
      finalize: ({ mtime } = {}) =>
        finish(async () => {
          if (mtime) await handle.utimes(mtime, mtime).catch(() => undefined);
          // The handle only closes once the stream has let go of it.
          stream.destroy();
          await handle.close();
          try {
            await fsp.rename(tmp, target);
          } catch (err) {
            await fsp.rm(tmp, { force: true }).catch(() => undefined);
            throw err;
          }
        }),
      abort: () =>
        finish(async () => {
          stream.destroy();
          await handle.close().catch(() => undefined);
          await fsp.rm(tmp, { force: true });
        }),
    };
  }

  /** Writes a whole file atomically. */
  async writeFile(rel: string, content: string | Uint8Array, opts: { mode?: number } = {}): Promise<void> {
    const w = await this.write(rel, opts);
    try {
      await new Promise<void>((resolve, reject) => {
        w.stream.once("error", reject);
        w.stream.end(content, resolve);
      });
      await w.finalize();
    } catch (err) {
      await w.abort();
      throw err;
    }
  }

  /** Copies a file of CraftPanel's own into the folder. */
  async copyIn(source: string, rel: string): Promise<void> {
    const w = await this.write(rel);
    try {
      await pipeline(fs.createReadStream(source), w.stream);
      await w.finalize();
    } catch (err) {
      await w.abort();
      throw err;
    }
  }

  async mkdir(rel: string): Promise<void> {
    await (await this.hold(await this.segments(rel), true)).close();
  }

  /** Moves an entry within the folder. */
  async move(from: string, to: string, opts: { replace?: boolean } = {}): Promise<void> {
    await this.at(from, async (source, name) => {
      if (!name) throw new PathError("Refusing to move the server root");
      if ((await fsp.lstat(source)).isSymbolicLink()) throw new PathError(LINK);
      await this.at(to, async (target, targetName) => {
        const there = targetName ? await fsp.lstat(target).catch(() => null) : true;
        if (there && !opts.replace) throw new PathError("A file with that name already exists");
        await fsp.rename(source, target);
      }, true);
    });
  }

  /** Deletes a file or a folder with everything in it. A link is deleted itself, never what it points to. */
  async rm(rel: string, opts: { force?: boolean } = {}): Promise<void> {
    try {
      await this.at(rel, async (file, name) => {
        if (!name) throw new PathError("Refusing to delete the server root");
        await this.removeEntry(file, 0);
      });
    } catch (err) {
      if (!opts.force || codeOf(err) !== "ENOENT") throw err;
    }
  }

  /** Empties the folder itself, links included; `keep` names what stays. */
  async clear(keep: (name: string) => boolean): Promise<void> {
    const top = await this.hold(await this.segments(""));
    try {
      for (const name of await fsp.readdir(top.path)) if (!keep(name)) await this.removeEntry(path.join(top.path, name), 0);
    } finally {
      await top.close();
    }
  }

  /** Moves something of CraftPanel's own (on the same volume) into the folder. */
  async adopt(source: string, rel: string): Promise<void> {
    await this.at(rel, (target) => fsp.rename(source, target), true);
  }

  private async removeEntry(file: string, depth: number): Promise<void> {
    const st = await fsp.lstat(file);
    // Node's own recursive removal also deals with Windows' read-only and busy files.
    if (!st.isDirectory() || !(await handlePaths())) return fsp.rm(file, { recursive: true, maxRetries: 3 });
    if (depth > MAX_DEPTH) throw new PathError("Folders are nested too deeply");
    const dir = await this.openChildDir(path.dirname(file), path.basename(file));
    try {
      const names = await fsp.readdir(dir.path);
      for (let i = 0; i < names.length; i += 32)
        await Promise.all(names.slice(i, i + 32).map((n) => this.removeEntry(path.join(dir.path, n), depth + 1).catch((err) => {
          if (codeOf(err) !== "ENOENT") throw err;
        })));
    } finally {
      await dir.close();
    }
    await fsp.rmdir(file);
  }
}

class SubDir extends SafeDir {
  constructor(private parent: SafeDir, private prefix: string) {
    super(parent.root);
  }

  protected override async segments(rel: string): Promise<string[]> {
    return [...(await super.segments(this.prefix)), ...(await super.segments(rel))];
  }

  /** Through the parent, which may know how to get at files the game account wrote privately. */
  override async open(rel: string): Promise<OpenFile> {
    const inside = (await super.segments(rel)).join("/");
    return this.parent.open([this.prefix, inside].filter(Boolean).join("/"));
  }
}

/** A file or folder inside a `SafeDir`. */
export interface SafePath {
  dir: SafeDir;
  rel: string;
}

/** Functions that work on files take a plain path (CraftPanel's own folders) or a place in a server's folder. */
export type FileRef = string | SafePath;

export const safePath = (ref: FileRef): SafePath => (typeof ref === "string" ? { dir: new SafeDir(path.dirname(path.resolve(ref))), rel: path.basename(ref) } : ref);
export const childOf = (ref: SafePath, name: string): SafePath => ({ dir: ref.dir, rel: ref.rel ? `${ref.rel}/${name}` : name });
