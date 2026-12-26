import fsp from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import type { FileEntry } from "@craftpanel/shared";
import { PathError, SafeDir, type AtomicWrite, type OpenFile } from "@craftpanel/backup";

const MAX_TEXT_BYTES = 5 * 1024 * 1024;

/**
 * Filesystem access confined to one server directory. The server and its plugins own that directory and can change it
 * at any moment, so every access goes through `SafeDir`: links are refused on the way and at the end, and what was
 * checked is what is used.
 */
export class ServerSandbox extends SafeDir {
  /**
   * `onDenied` asks the runtime to share a file the game account created privately
   * (Java writes temp files as 0600); reads are retried once afterwards.
   */
  constructor(root: string, private onDenied?: (rel: string) => Promise<void>) {
    super(root);
  }

  override async open(rel: string): Promise<OpenFile> {
    try {
      return await super.open(rel);
    } catch (err) {
      if (!this.onDenied || (err as NodeJS.ErrnoException).code !== "EACCES") throw err;
      await this.onDenied(rel);
      return super.open(rel);
    }
  }

  async list(rel: string): Promise<FileEntry[]> {
    const prefix = path.posix.normalize(rel.replace(/\\/g, "/") || ".").replace(/^(\.?\/)+|\/+$|^\.$/g, "");
    const out = (await this.entries(rel)).map((e): FileEntry => ({
      name: e.name,
      path: prefix ? `${prefix}/${e.name}` : e.name,
      type: e.dir ? "directory" : "file",
      size: e.size,
      modifiedAt: e.mtime.getTime(),
    }));
    return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
  }

  async readText(rel: string): Promise<string> {
    const { size } = await this.stat(rel);
    if (size > MAX_TEXT_BYTES) throw new PathError("File is too large to edit in the browser (limit 5 MB). Download it instead.");
    const buf = await this.readFile(rel, MAX_TEXT_BYTES);
    if (buf.subarray(0, 8000).includes(0)) throw new PathError("This looks like a binary file. Download it instead.");
    return buf.toString("utf8");
  }

  async readTextIfExists(rel: string): Promise<string | null> {
    try {
      return await this.readText(rel);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /** Atomic write: temp file then rename. */
  writeText(rel: string, content: string): Promise<void> {
    return this.writeFile(rel, content);
  }

  async openRead(rel: string): Promise<{ stream: Readable; size: number; name: string }> {
    const { handle, size } = await this.open(rel);
    // A log keeps growing while it is sent; the announced size stays what is sent.
    return { stream: handle.createReadStream(size ? { start: 0, end: size - 1 } : undefined), size, name: path.posix.basename(rel.replace(/\\/g, "/")) };
  }

  writeStream(rel: string): Promise<AtomicWrite> {
    return this.write(rel);
  }

  remove(rel: string): Promise<void> {
    return this.rm(rel);
  }

  rename(from: string, to: string): Promise<void> {
    return this.move(from, to);
  }
}

/** Total size in bytes of a directory tree (links not followed). */
export function directorySize(dir: string): Promise<number> {
  return new SafeDir(dir).size().catch(() => 0);
}

/** Free space on the volume containing `dir`, or null if unknown. */
export async function freeDiskSpace(dir: string): Promise<{ free: number; total: number } | null> {
  try {
    const s = await fsp.statfs(dir);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}
