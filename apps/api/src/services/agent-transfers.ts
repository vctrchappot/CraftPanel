import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { hashPairingToken, safeHexEqual } from "@craftpanel/server-runtime";
import { AppError } from "@craftpanel/shared";

export const TRANSFER_HEADER = "x-craftpanel-transfer-token";
export const DEFAULT_TRANSFER_TTL_MS = 5 * 60 * 1000;

export type TransferDirection = "upload" | "download";

export interface CreateTransferOptions {
  hostId: string;
  direction: TransferDirection;
  filePath: string;
  maxBytes: number;
  expectedSha256?: string | null;
  ttlMs?: number;
}

export interface TransferTicket {
  id: string;
  token: string;
  direction: TransferDirection;
  expiresAt: number;
  urlPath: string;
}

interface TransferRecord {
  id: string;
  hostId: string;
  direction: TransferDirection;
  filePath: string;
  maxBytes: number;
  expectedSha256: string | null;
  tokenHash: string;
  expiresAt: number;
  consumed: boolean;
}

/**
 * Manages short-lived, single-use HTTP streaming transfers between the Control
 * API and authenticated remote agents (`/api/agent/transfers/:id`).
 *
 * Keeps large backup/world/modpack payloads off the JSON WebSocket control
 * channel and streams directly to/from disk without buffering in memory.
 */
export class AgentTransferService {
  private tickets = new Map<string, TransferRecord>();

  constructor(private now: () => number = Date.now) {}

  create(opts: CreateTransferOptions): TransferTicket {
    this.prune();
    if (!Number.isFinite(opts.maxBytes) || opts.maxBytes < 1) {
      throw new AppError(400, "invalid_transfer", "Transfer byte limit must be positive");
    }
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString("base64url");
    const expiresAt = this.now() + (opts.ttlMs ?? DEFAULT_TRANSFER_TTL_MS);
    this.tickets.set(id, {
      id,
      hostId: opts.hostId,
      direction: opts.direction,
      filePath: path.resolve(opts.filePath),
      maxBytes: opts.maxBytes,
      expectedSha256: opts.expectedSha256 ? opts.expectedSha256.toLowerCase() : null,
      tokenHash: hashPairingToken(token),
      expiresAt,
      consumed: false,
    });
    return {
      id,
      token,
      direction: opts.direction,
      expiresAt,
      urlPath: `/api/agent/transfers/${id}`,
    };
  }

  /** Atomically validates and consumes a transfer ticket before streaming begins. */
  consume(id: string, token: unknown, direction: TransferDirection): TransferRecord {
    this.prune();
    const record = this.tickets.get(id);
    if (!record) throw new AppError(404, "transfer_not_found", "Transfer ticket not found or expired");
    if (typeof token !== "string" || !safeHexEqual(record.tokenHash, hashPairingToken(token))) {
      throw new AppError(401, "invalid_transfer_token", "Invalid transfer token");
    }
    if (record.direction !== direction) {
      throw new AppError(403, "wrong_transfer_direction", `Transfer ticket is for ${record.direction}, not ${direction}`);
    }
    if (record.consumed) {
      throw new AppError(410, "transfer_consumed", "Transfer ticket was already used");
    }
    if (record.expiresAt < this.now()) {
      this.tickets.delete(id);
      throw new AppError(410, "transfer_expired", "Transfer ticket expired");
    }
    record.consumed = true;
    this.tickets.delete(id);
    return record;
  }

  /** Streams an incoming agent upload to disk, enforcing byte cap and optional SHA-256. */
  async receiveUpload(record: TransferRecord, body: Readable): Promise<{ size: number; sha256: string }> {
    await fsp.mkdir(path.dirname(record.filePath), { recursive: true });
    const tmp = `${record.filePath}.${record.id.slice(0, 8)}.partial`;
    const ws = fs.createWriteStream(tmp);
    const hash = crypto.createHash("sha256");
    let size = 0;
    try {
      for await (const chunk of body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += buf.length;
        if (size > record.maxBytes) {
          throw new AppError(413, "transfer_too_large", `Upload exceeded limit of ${record.maxBytes} bytes`);
        }
        hash.update(buf);
        if (!ws.write(buf)) {
          await new Promise<void>((resolve, reject) => {
            ws.once("drain", resolve);
            ws.once("error", reject);
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        ws.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
      const sha256 = hash.digest("hex");
      if (record.expectedSha256 && !safeHexEqual(sha256, record.expectedSha256)) {
        throw new AppError(422, "checksum_mismatch", "Uploaded file SHA-256 did not match expected checksum");
      }
      await fsp.rename(tmp, record.filePath);
      return { size, sha256 };
    } catch (err) {
      ws.destroy();
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** Opens a read stream for an outbound download transfer to an agent. */
  async openDownload(record: TransferRecord): Promise<{ stream: fs.ReadStream; size: number; sha256: string | null }> {
    const st = await fsp.stat(record.filePath).catch(() => {
      throw new AppError(404, "not_found", "Transfer source file not found");
    });
    if (!st.isFile()) throw new AppError(400, "invalid_transfer", "Transfer source is not a file");
    if (st.size > record.maxBytes) throw new AppError(413, "transfer_too_large", "File exceeds transfer limit");
    return {
      stream: fs.createReadStream(record.filePath),
      size: st.size,
      sha256: record.expectedSha256,
    };
  }

  prune(now = this.now()): void {
    for (const [id, r] of this.tickets) {
      if (r.expiresAt < now || r.consumed) this.tickets.delete(id);
    }
  }
}
