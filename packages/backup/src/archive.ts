import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import yauzl from "yauzl";
import { PathError } from "./safe-path";
import { SafeDir, safePath, type FileRef } from "./safe-fs";

export interface ZipProgress {
  bytesProcessed: number;
  totalBytes: number;
  currentFile?: string;
}

export interface CreateZipOptions {
  /** Directory whose contents are archived; links are left out and never followed. */
  sourceDir: string | SafeDir;
  /** Destination .zip file (written to a temporary file first, then renamed). */
  destination: string;
  /** Return true to skip a relative path (POSIX separators). */
  exclude?: (relPath: string, isDirectory: boolean) => boolean;
  /** Prefix inside the archive. */
  prefix?: string;
  onProgress?: (p: ZipProgress) => void;
  signal?: AbortSignal;
}

/** Create a zip archive and return its SHA-256 and size. */
export async function createZip(opts: CreateZipOptions): Promise<{ sha256: string; size: number; files: number }> {
  const source = typeof opts.sourceDir === "string" ? new SafeDir(opts.sourceDir) : opts.sourceDir;
  const entries = await source.walk("", opts.exclude);
  const totalBytes = entries.reduce((n, e) => n + e.size, 0);
  const prefix = opts.prefix ? opts.prefix.replace(/\/+$/, "") + "/" : "";
  const zip = new yazl.ZipFile();
  // yazl does not listen for errors on lazy streams; an unreadable file must fail the archive, not the process.
  let failure: Error | null = null;
  const fail = (err: Error) => {
    failure ??= err;
    (zip.outputStream as unknown as NodeJS.ReadableStream & { destroy(e: Error): void }).destroy(err);
  };
  zip.on("error", fail);
  // The first files are read before the pipeline below listens.
  zip.outputStream.on("error", () => undefined);
  let processed = 0;
  let lastEmit = 0;
  const emit = (file?: string, force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 250) return;
    lastEmit = now;
    opts.onProgress?.({ bytesProcessed: processed, totalBytes, currentFile: file });
  };

  for (const e of entries) {
    if (e.dir) {
      zip.addEmptyDirectory(prefix + e.rel, { mtime: e.mtime });
      continue;
    }
    // Region files are already compressed; storing them is much faster.
    const compress = !/\.(mca|mcc|zip|jar|png|gz|ogg)$/i.test(e.rel);
    zip.addReadStreamLazy(prefix + e.rel, { mtime: e.mtime, size: e.size, compress }, (cb) => {
      if (opts.signal?.aborted) return cb(new Error("Backup cancelled"), undefined as never);
      const counter = new Transform({
        transform(chunk: Buffer, _enc, done) {
          processed += chunk.length;
          emit(e.rel);
          done(null, chunk);
        },
      });
      counter.on("error", fail);
      // Opened only now, long after the folder was listed: the file may have been swapped for a link since.
      source.open(e.rel).then(({ handle }) => {
        const rs = handle.createReadStream();
        rs.on("error", (err) => counter.destroy(err));
        counter.on("close", () => rs.destroy());
        cb(null, rs.pipe(counter));
      }, fail);
    });
  }
  zip.end();

  await fsp.mkdir(path.dirname(opts.destination), { recursive: true });
  const tmp = `${opts.destination}.partial`;
  const hash = crypto.createHash("sha256");
  let size = 0;
  const hasher = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      size += chunk.length;
      done(null, chunk);
    },
  });
  try {
    await pipeline(zip.outputStream as unknown as NodeJS.ReadableStream, hasher, fs.createWriteStream(tmp), { signal: opts.signal });
    await fsp.rename(tmp, opts.destination);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw failure ?? err;
  }
  emit(undefined, true);
  return { sha256: hash.digest("hex"), size, files: entries.filter((e) => !e.dir).length };
}

export async function sha256File(file: FileRef): Promise<string> {
  const at = safePath(file);
  return at.dir.hashFile(at.rel, "sha256");
}

export interface ZipEntryInfo {
  name: string;
  size: number;
  compressedSize: number;
  directory: boolean;
}

export interface ExtractLimits {
  maxEntries: number;
  maxTotalBytes: number;
}

const DEFAULT_LIMITS: ExtractLimits = { maxEntries: 200_000, maxTotalBytes: 64 * 1024 ** 3 };

function isSymlinkEntry(entry: yauzl.Entry): boolean {
  const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
  return (mode & 0o170000) === 0o120000;
}

function checkEntryName(name: string): void {
  const err = yauzl.validateFileName(name);
  if (err) throw new PathError(`Unsafe archive entry "${name}": ${err}`);
  if (name.split("/").some((seg) => seg === "..")) throw new PathError(`Unsafe archive entry "${name}"`);
}

async function forEachEntry(file: FileRef, fn: (entry: yauzl.Entry, zip: yauzl.ZipFile) => Promise<void>): Promise<void> {
  const at = safePath(file);
  const { handle } = await at.dir.open(at.rel);
  try {
    // Never closed through yauzl: that would close the descriptor the handle owns.
    const zip = await yauzl.fromFdPromise(handle.fd, { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: false, decodeStrings: true } as yauzl.Options);
    await new Promise<void>((resolve, reject) => {
      zip.on("error", reject);
      zip.on("end", () => resolve());
      zip.on("entry", (entry: yauzl.Entry) => {
        fn(entry, zip).then(() => zip.readEntry(), reject);
      });
      zip.readEntry();
    });
  } finally {
    await handle.close();
  }
}

/** Read a single (small) entry from an archive; returns null if absent. */
export async function readZipEntry(file: FileRef, name: string, maxBytes = 1024 * 1024): Promise<Buffer | null> {
  let found: Buffer | null = null;
  await forEachEntry(file, async (entry, zip) => {
    if (found || entry.fileName !== name) return;
    if (entry.uncompressedSize > maxBytes) throw new Error(`${name} is too large`);
    const rs = await zip.openReadStreamPromise(entry);
    const chunks: Buffer[] = [];
    for await (const c of rs) chunks.push(c as Buffer);
    found = Buffer.concat(chunks);
  });
  return found;
}

export async function listZip(file: FileRef): Promise<ZipEntryInfo[]> {
  const out: ZipEntryInfo[] = [];
  await forEachEntry(file, async (e) => {
    out.push({ name: e.fileName, size: e.uncompressedSize, compressedSize: e.compressedSize, directory: e.fileName.endsWith("/") });
  });
  return out;
}

/**
 * Verify an archive: optional SHA-256 match plus decompression of every
 * entry with CRC-32 comparison.
 */
export async function verifyZip(file: FileRef, expectedSha256?: string | null): Promise<{ ok: boolean; entries: number; error?: string }> {
  try {
    if (expectedSha256) {
      const actual = await sha256File(file);
      if (actual !== expectedSha256) return { ok: false, entries: 0, error: "Checksum mismatch: the backup file was modified or corrupted" };
    }
    let entries = 0;
    await forEachEntry(file, async (entry, zip) => {
      entries++;
      if (entry.fileName.endsWith("/")) return;
      const rs = await zip.openReadStreamPromise(entry);
      let crc = 0;
      for await (const chunk of rs) crc = zlib.crc32(chunk as Buffer, crc);
      if (crc >>> 0 !== entry.crc32 >>> 0) throw new Error(`CRC mismatch in ${entry.fileName}`);
    });
    return { ok: true, entries };
  } catch (err) {
    return { ok: false, entries: 0, error: (err as Error).message };
  }
}

export interface ExtractOptions {
  file: FileRef;
  destination: string | SafeDir;
  /** Only extract entries under this prefix (the prefix is stripped). */
  stripPrefix?: string;
  /** Only extract entries this accepts (given the full entry name); the size limits still count the whole archive. */
  filter?: (name: string) => boolean;
  limits?: Partial<ExtractLimits>;
  onProgress?: (p: ZipProgress) => void;
}

/**
 * Extract an archive safely: rejects absolute paths, `..` segments, symlink
 * entries, and enforces entry-count and total-size limits (zip bombs).
 */
export async function extractZip(opts: ExtractOptions): Promise<{ files: number; bytes: number }> {
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const entries = await listZip(opts.file);
  if (entries.length > limits.maxEntries) throw new Error(`Archive has too many entries (${entries.length})`);
  const totalBytes = entries.reduce((n, e) => n + e.size, 0);
  if (totalBytes > limits.maxTotalBytes) throw new Error("Archive is too large to extract");

  if (typeof opts.destination === "string") await fsp.mkdir(opts.destination, { recursive: true });
  const dest = typeof opts.destination === "string" ? new SafeDir(opts.destination) : opts.destination;
  let files = 0;
  let bytes = 0;
  const prefix = opts.stripPrefix ? opts.stripPrefix.replace(/\/+$/, "") + "/" : "";

  await forEachEntry(opts.file, async (entry, zip) => {
    if (opts.filter && !opts.filter(entry.fileName)) return;
    checkEntryName(entry.fileName);
    if (isSymlinkEntry(entry)) throw new PathError(`Archive contains a symbolic link (${entry.fileName}); refusing to extract`);
    let name = entry.fileName;
    if (prefix) {
      if (!name.startsWith(prefix)) return;
      name = name.slice(prefix.length);
      if (!name) return;
    }
    if (name.endsWith("/")) return dest.mkdir(name);
    const rs = await zip.openReadStreamPromise(entry);
    let written = 0;
    const guard = new Transform({
      transform(chunk: Buffer, _enc, done) {
        written += chunk.length;
        bytes += chunk.length;
        if (written > entry.uncompressedSize || bytes > limits.maxTotalBytes) return done(new Error("Archive entry exceeds its declared size"));
        opts.onProgress?.({ bytesProcessed: bytes, totalBytes, currentFile: name });
        done(null, chunk);
      },
    });
    // Each file is written next to its place under a new name: nothing that already lies there is written through.
    const out = await dest.write(name);
    try {
      await pipeline(rs, guard, out.stream);
      await out.finalize({ mtime: entry.getLastModDate() });
    } catch (err) {
      await out.abort();
      throw err;
    }
    files++;
  });
  return { files, bytes };
}
