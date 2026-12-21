import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { PeerCertificate, TLSSocket } from "node:tls";
import { safeHexEqual } from "@craftpanel/server-runtime";

/** Normalized SHA-256 hex digest of an SPKI public key pin, or null when unset. */
export function normalizePin(pin: string | null | undefined): string | null {
  if (!pin) return null;
  const clean = pin.trim().toLowerCase().replace(/^sha256[:/]/, "").replaceAll(":", "");
  if (!/^[a-f0-9]{64}$/.test(clean)) throw new Error("SPKI pin must be a 64-character SHA-256 hex string");
  return clean;
}

/** SHA-256 of the certificate's SubjectPublicKeyInfo (what `openssl x509 -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256` prints). */
export function certSpkiSha256(cert: PeerCertificate): string | null {
  // Node's own `pubkey` field is the bare key for some key types, so the SPKI is taken from the certificate itself.
  if (!cert || !cert.raw || cert.raw.length === 0) return null;
  try {
    const spki = new crypto.X509Certificate(cert.raw).publicKey.export({ type: "spki", format: "der" });
    return crypto.createHash("sha256").update(spki).digest("hex");
  } catch {
    return null;
  }
}

function verifyPinnedSocket(socket: TLSSocket, pin: string): void {
  const actual = certSpkiSha256(socket.getPeerCertificate(false));
  if (!actual || !safeHexEqual(actual, pin)) {
    const err = new Error(`TLS certificate SPKI pin mismatch (expected ${pin.slice(0, 12)}…, got ${actual ? `${actual.slice(0, 12)}…` : "none"})`);
    socket.destroy(err);
    throw err;
  }
}

export function isLoopbackUrl(url: URL): boolean {
  const h = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "::1" || h === "localhost";
}

/**
 * Performs a JSON POST over HTTP(S), enforcing TLS for non-loopback hosts and
 * verifying the exact server SPKI SHA-256 pin on the TLS socket when configured.
 */
export async function pinnedJsonPost(
  urlStr: string,
  body: unknown,
  opts: { pinSha256?: string | null; timeoutMs?: number } = {},
): Promise<{ status: number; data: unknown }> {
  const url = new URL(urlStr);
  const pin = normalizePin(opts.pinSha256);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackUrl(url))) {
    throw new Error("Remote panel URL must use https:// (plain http:// is only allowed for loopback)");
  }
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const mod = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    let failed = false;
    const req = mod.request(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": payload.length },
        timeout: opts.timeoutMs ?? 15_000,
        ...(url.protocol === "https:" && pin ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (c: Buffer) => {
          total += c.length;
          if (total > 1024 * 1024) {
            req.destroy(new Error("Response too large"));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          if (failed) return;
          const text = Buffer.concat(chunks).toString("utf8");
          let data: unknown = null;
          try { data = text ? JSON.parse(text) : null; } catch { data = text; }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    if (url.protocol === "https:" && pin) {
      req.on("socket", (sock) => {
        const tls = sock as TLSSocket;
        const check = () => {
          try { verifyPinnedSocket(tls, pin); } catch (err) { failed = true; reject(err); }
        };
        if (tls.authorized || tls.getPeerCertificate(false)?.raw?.length) check();
        else tls.once("secureConnect", check);
      });
    }
    req.on("timeout", () => req.destroy(new Error("Request timed out")));
    req.on("error", (err) => { if (!failed) { failed = true; reject(err); } });
    req.end(payload);
  });
}

function attachPinCheck(req: http.ClientRequest, url: URL, pin: string | null, onFail: (err: Error) => void) {
  if (url.protocol !== "https:" || !pin) return;
  req.on("socket", (sock) => {
    const tls = sock as TLSSocket;
    const check = () => {
      try { verifyPinnedSocket(tls, pin); } catch (err) { onFail(err as Error); }
    };
    if (tls.authorized || tls.getPeerCertificate(false)?.raw?.length) check();
    else tls.once("secureConnect", check);
  });
}

/** Streams a local file to a signed panel transfer endpoint with optional SPKI pinning. */
export async function pinnedStreamUpload(
  urlStr: string,
  filePath: string,
  transferToken: string,
  opts: { pinSha256?: string | null; timeoutMs?: number } = {},
): Promise<{ size: number; sha256: string }> {
  const url = new URL(urlStr);
  const pin = normalizePin(opts.pinSha256);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackUrl(url))) {
    throw new Error("Transfer URL must use https:// (plain http:// is only allowed for loopback)");
  }
  const st = await fsp.stat(filePath);
  const mod = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    let failed = false;
    const fail = (err: Error) => { if (!failed) { failed = true; reject(err); } };
    const req = mod.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": st.size,
          "X-CraftPanel-Transfer-Token": transferToken,
        },
        timeout: opts.timeoutMs ?? 600_000,
        ...(url.protocol === "https:" && pin ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          if (failed) return;
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
            try { resolve(JSON.parse(text) as { size: number; sha256: string }); }
            catch (err) { fail(err as Error); }
          } else {
            let msg = `HTTP ${res.statusCode}`;
            try { msg = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? msg; } catch { /* ignore */ }
            fail(new Error(`Upload failed: ${msg}`));
          }
        });
      },
    );
    attachPinCheck(req, url, pin, fail);
    req.on("timeout", () => req.destroy(new Error("Upload timed out")));
    req.on("error", fail);
    const rs = fs.createReadStream(filePath);
    rs.on("error", (err) => { req.destroy(err); fail(err); });
    rs.pipe(req);
  });
}

/** Streams a signed panel transfer endpoint directly to a local file with SHA-256 verification. */
export async function pinnedStreamDownload(
  urlStr: string,
  destination: string,
  transferToken: string,
  opts: { pinSha256?: string | null; expectedSha256?: string | null; maxBytes?: number; timeoutMs?: number } = {},
): Promise<{ size: number; sha256: string }> {
  const url = new URL(urlStr);
  const pin = normalizePin(opts.pinSha256);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackUrl(url))) {
    throw new Error("Transfer URL must use https:// (plain http:// is only allowed for loopback)");
  }
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  const tmp = `${destination}.partial`;
  const mod = url.protocol === "https:" ? https : http;
  try {
    const result = await new Promise<{ size: number; sha256: string }>((resolve, reject) => {
      let failed = false;
      const fail = (err: Error) => { if (!failed) { failed = true; reject(err); } };
      const req = mod.request(
        url,
        {
          method: "GET",
          headers: { "X-CraftPanel-Transfer-Token": transferToken },
          timeout: opts.timeoutMs ?? 600_000,
          ...(url.protocol === "https:" && pin ? { rejectUnauthorized: false } : {}),
        },
        async (res) => {
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            const chunks: Buffer[] = [];
            for await (const c of res) chunks.push(c as Buffer);
            fail(new Error(`Download failed: HTTP ${res.statusCode} ${Buffer.concat(chunks).toString("utf8").slice(0, 200)}`));
            return;
          }
          const hash = crypto.createHash("sha256");
          let size = 0;
          const ws = fs.createWriteStream(tmp);
          try {
            await pipeline(res, async function* (source) {
              for await (const chunk of source) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
                size += buf.length;
                if (opts.maxBytes && size > opts.maxBytes) throw new Error(`Download exceeded ${opts.maxBytes} bytes`);
                hash.update(buf);
                yield buf;
              }
            }, ws);
            const sha256 = hash.digest("hex");
            const expected = opts.expectedSha256?.toLowerCase();
            if (expected && !safeHexEqual(sha256, expected)) {
              throw new Error("Downloaded file SHA-256 mismatch");
            }
            resolve({ size, sha256 });
          } catch (err) {
            ws.destroy();
            fail(err as Error);
          }
        },
      );
      attachPinCheck(req, url, pin, fail);
      req.on("timeout", () => req.destroy(new Error("Download timed out")));
      req.on("error", fail);
      req.end();
    });
    await fsp.rename(tmp, destination);
    return result;
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export interface AgentClientSocket extends EventEmitter<{
  open: [];
  message: [text: string];
  close: [code: number, reason: string];
  error: [err: Error];
}> {
  readonly open: boolean;
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

/**
 * Opens an outbound WebSocket (`wss://`, or `ws://` for loopback only).
 * Uses Node's built-in `WebSocket` normally, and a minimal RFC 6455 client over
 * `node:https` Upgrade when `pinSha256` is configured so certificate pinning
 * happens on the exact socket before any frame is sent.
 */
export function openAgentClientSocket(urlStr: string, opts: { pinSha256?: string | null; maxFrameBytes?: number } = {}): AgentClientSocket {
  const url = new URL(urlStr);
  const pin = normalizePin(opts.pinSha256);
  const maxBytes = opts.maxFrameBytes ?? 4 * 1024 * 1024;
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && isLoopbackUrl(url))) {
    throw new Error("Remote panel WebSocket URL must use wss:// (plain ws:// is only allowed for loopback)");
  }
  if (!pin || url.protocol !== "wss:") return new NativeWsWrapper(urlStr);
  return new PinnedWsClient(url, pin, maxBytes);
}

class NativeWsWrapper
  extends EventEmitter<{ open: []; message: [text: string]; close: [code: number, reason: string]; error: [err: Error] }>
  implements AgentClientSocket
{
  private ws: WebSocket;
  constructor(url: string) {
    super();
    this.ws = new WebSocket(url);
    this.ws.addEventListener("open", () => this.emit("open"));
    this.ws.addEventListener("message", (ev) => this.emit("message", String(ev.data)));
    this.ws.addEventListener("close", (ev) => this.emit("close", ev.code, ev.reason));
    this.ws.addEventListener("error", () => this.emit("error", new Error("WebSocket error")));
  }
  get open() { return this.ws.readyState === WebSocket.OPEN; }
  send(text: string) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(text); }
  close(code?: number, reason?: string) {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) this.ws.close(code, reason);
  }
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i]! ^ mask[i & 3]!;
  return Buffer.concat([header, mask, masked]);
}

class PinnedWsClient
  extends EventEmitter<{ open: []; message: [text: string]; close: [code: number, reason: string]; error: [err: Error] }>
  implements AgentClientSocket
{
  private sock: Duplex | null = null;
  private isOpen = false;
  private closed = false;
  private buf = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private req: http.ClientRequest;

  constructor(url: URL, pin: string, private maxBytes: number) {
    super();
    const key = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    this.req = https.request({
      hostname: url.hostname,
      port: url.port ? Number(url.port) : 443,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      rejectUnauthorized: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });
    this.req.on("socket", (sock) => {
      const tls = sock as TLSSocket;
      const check = () => {
        try { verifyPinnedSocket(tls, pin); } catch (err) { this.fail(err as Error); }
      };
      if (tls.getPeerCertificate(false)?.raw?.length) check();
      else tls.once("secureConnect", check);
    });
    this.req.on("upgrade", (res, socket, head) => {
      if (this.closed) { socket.destroy(); return; }
      if (res.headers["sec-websocket-accept"] !== expectedAccept) {
        socket.destroy();
        this.fail(new Error(`Invalid WebSocket upgrade response (HTTP ${res.statusCode}, accept ${String(res.headers["sec-websocket-accept"] ?? "missing")}, expected ${expectedAccept})`));
        return;
      }
      this.sock = socket;
      this.isOpen = true;
      socket.on("data", (chunk: Buffer) => this.onData(chunk));
      socket.on("error", (err) => this.emit("error", err));
      socket.on("close", () => this.finishClose(1006, ""));
      this.emit("open");
      if (head.length) this.onData(head);
    });
    this.req.on("response", (res) => {
      this.fail(new Error(`WebSocket upgrade rejected (HTTP ${res.statusCode})`));
    });
    this.req.on("error", (err) => this.fail(err));
    this.req.end();
  }

  get open() { return this.isOpen && !this.closed; }

  send(text: string) {
    if (!this.open || !this.sock) return;
    this.sock.write(encodeWsFrame(0x1, Buffer.from(text, "utf8")));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    if (this.sock) {
      const rb = Buffer.from(reason, "utf8").subarray(0, 120);
      const body = Buffer.alloc(2 + rb.length);
      body.writeUInt16BE(code, 0);
      rb.copy(body, 2);
      try { this.sock.end(encodeWsFrame(0x8, body)); } catch { this.sock.destroy(); }
    } else {
      this.req.destroy();
    }
    this.emit("close", code, reason);
  }

  private fail(err: Error) {
    if (this.closed) return;
    this.emit("error", err);
    this.finishClose(1006, err.message);
  }

  private finishClose(code: number, reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    this.emit("close", code, reason);
  }

  private onData(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0]!;
      const b1 = this.buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxBytes)) { this.close(1009, "Frame too large"); return; }
        len = Number(big);
        offset = 10;
      }
      if (len > this.maxBytes) { this.close(1009, "Frame too large"); return; }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + len) return;
      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const m = this.buf.subarray(offset, offset + 4);
        const out = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) out[i] = payload[i]! ^ m[i & 3]!;
        payload = out;
      }
      this.buf = this.buf.subarray(offset + maskLen + len);
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        this.finishClose(code, reason);
        this.sock?.destroy();
        return;
      }
      if (opcode === 0x9) {
        this.sock?.write(encodeWsFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        this.fragments.push(payload);
        const total = this.fragments.reduce((n, b) => n + b.length, 0);
        if (total > this.maxBytes) { this.close(1009, "Frame too large"); return; }
        if (fin) {
          const text = Buffer.concat(this.fragments).toString("utf8");
          this.fragments = [];
          this.emit("message", text);
        }
      }
    }
  }
}
