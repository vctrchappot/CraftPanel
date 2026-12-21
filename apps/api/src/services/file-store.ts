import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import type { FileEntry } from "@craftpanel/shared";
import { AppError } from "@craftpanel/shared";
import type { AgentTransferService } from "./agent-transfers";
import type { RemoteHostClient } from "./host-hub";

/**
 * The file operations the dashboard performs inside a server directory. A local
 * `ServerSandbox` satisfies it directly; remote servers use {@link RemoteFileStore},
 * which executes everything inside the agent's own `ServerSandbox` (by server id,
 * never by path) and moves large payloads over signed single-use HTTP transfers.
 */
export interface FileStore {
  list(rel: string): Promise<FileEntry[]>;
  readText(rel: string): Promise<string>;
  readTextIfExists(rel: string): Promise<string | null>;
  writeText(rel: string, content: string): Promise<void>;
  openRead(rel: string): Promise<{ stream: Readable; size: number; name: string }>;
  writeStream(rel: string): Promise<{ stream: Writable; finalize: () => Promise<void>; abort: () => Promise<void> }>;
  mkdir(rel: string): Promise<void>;
  remove(rel: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  exists(rel: string): Promise<boolean>;
}

/** Largest single file the dashboard moves to or from a remote host (matches the 2 GiB upload limit). */
const MAX_TRANSFER_BYTES = 2 * 1024 ** 3;

export class RemoteFileStore implements FileStore {
  private fs: ReturnType<RemoteHostClient["remoteFs"]>;

  constructor(
    private host: RemoteHostClient,
    private serverId: string,
    private transfers: AgentTransferService,
    private tmpDir: string,
  ) {
    this.fs = host.remoteFs(serverId);
  }

  list(rel: string) {
    return this.fs.list(rel);
  }
  stat(rel: string) {
    return this.fs.stat(rel);
  }
  readText(rel: string) {
    return this.fs.readText(rel);
  }
  readTextIfExists(rel: string) {
    return this.fs.readTextIfExists(rel);
  }
  async writeText(rel: string, content: string) {
    await this.fs.writeText(rel, content);
  }
  async mkdir(rel: string) {
    await this.fs.mkdir(rel);
  }
  async remove(rel: string) {
    await this.fs.remove(rel);
  }
  async rename(from: string, to: string) {
    await this.fs.rename(from, to);
  }
  exists(rel: string) {
    return this.fs.exists(rel);
  }

  /** The agent uploads the file to a staging file here; the returned stream deletes it when closed. */
  async openRead(rel: string): Promise<{ stream: Readable; size: number; name: string }> {
    const st = await this.fs.stat(rel);
    if (st.type !== "file") throw new AppError(400, "bad_request", "Not a file");
    if (st.size > MAX_TRANSFER_BYTES) throw new AppError(413, "too_large", "The file is too large to transfer");
    await fsp.mkdir(this.tmpDir, { recursive: true });
    const staging = path.join(this.tmpDir, `remote-read-${crypto.randomUUID()}`);
    const ticket = this.transfers.create({ hostId: this.host.id, direction: "upload", filePath: staging, maxBytes: Math.max(1, st.size) + 1024 });
    try {
      await this.host.runtime.call("fs.pushToPanel", this.serverId, { path: rel, urlPath: ticket.urlPath, token: ticket.token }, 600_000);
    } catch (err) {
      await fsp.rm(staging, { force: true }).catch(() => undefined);
      throw err;
    }
    const stream = fs.createReadStream(staging);
    stream.on("close", () => void fsp.rm(staging, { force: true }));
    return { stream, size: st.size, name: rel.split("/").filter(Boolean).pop() ?? "file" };
  }

  /** Bytes land in a staging file here; `finalize` has the agent pull it into the server directory. */
  async writeStream(rel: string): Promise<{ stream: Writable; finalize: () => Promise<void>; abort: () => Promise<void> }> {
    await fsp.mkdir(this.tmpDir, { recursive: true });
    const staging = path.join(this.tmpDir, `remote-write-${crypto.randomUUID()}`);
    const stream = fs.createWriteStream(staging);
    const cleanup = () => fsp.rm(staging, { force: true }).catch(() => undefined);
    return {
      stream,
      finalize: async () => {
        try {
          if (!stream.writableFinished) await new Promise<void>((resolve, reject) => stream.end((err?: Error | null) => (err ? reject(err) : resolve())));
          const st = await fsp.stat(staging);
          const hash = crypto.createHash("sha256");
          await new Promise<void>((resolve, reject) => fs.createReadStream(staging).on("data", (c) => hash.update(c)).on("end", resolve).on("error", reject));
          const sha256 = hash.digest("hex");
          const ticket = this.transfers.create({ hostId: this.host.id, direction: "download", filePath: staging, maxBytes: st.size + 1024, expectedSha256: sha256 });
          await this.host.runtime.call("fs.pullFromPanel", this.serverId, { path: rel, urlPath: ticket.urlPath, token: ticket.token, expectedSha256: sha256, maxBytes: st.size + 1024 }, 600_000);
        } finally {
          await cleanup();
        }
      },
      abort: async () => {
        stream.destroy();
        await cleanup();
      },
    };
  }
}

/** Features that need the server's files on the dashboard's own disk. */
export function remoteUnsupported(feature: string) {
  return new AppError(
    501,
    "remote_unsupported",
    `${feature} is not available for servers on a remote host yet`,
    "Console, start/stop, files, properties and backups work on remote hosts; plugins, worlds, maps and proxies still need a local server.",
  );
}
