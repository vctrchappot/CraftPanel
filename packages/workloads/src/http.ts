import http from "node:http";
import https from "node:https";
import net from "node:net";
import { WorkloadError } from "./errors";

const isLoopback = (host: string) => host === "localhost" || host === "[::1]" || (net.isIPv4(host) && host.startsWith("127."));

/** The address of a platform, checked: HTTPS unless it is this computer, and nothing in it that belongs elsewhere. */
export function platformUrl(text: string): URL {
  let url: URL;
  try { url = new URL(text.trim()); } catch { throw new WorkloadError("invalid", "This is not a valid address", { hint: "Enter it with https://, for example https://platform.example.com." }); }
  if (url.username || url.password || url.search || url.hash) throw new WorkloadError("invalid", "The address must not contain credentials, ? or #", { hint: "The credential has a field of its own." });
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) throw new WorkloadError("invalid", "The address must start with https://", { hint: "Without encryption, everybody on the way could read the credential. Only this computer itself may use http." });
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url;
}

export interface HttpRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Below the base address, already encoded. */
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface HttpAnswer { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

const MAX_ANSWER = 8 * 1024 * 1024;

/**
 * Requests to one platform. The credential goes only to the configured origin: redirects are not followed. Answers are
 * limited in size and time. Nothing here writes to a log.
 */
export class HttpClient {
  private readonly base: URL;
  private readonly agent: http.Agent;

  constructor(url: string, private readonly o: { ca?: string | null; headers: Record<string, string>; timeoutMs?: number }) {
    this.base = platformUrl(url);
    this.agent = this.base.protocol === "https:" ? new https.Agent({ keepAlive: true, maxSockets: 8, ...(o.ca ? { ca: o.ca } : {}) }) : new http.Agent({ keepAlive: true, maxSockets: 8 });
  }

  close() { this.agent.destroy(); }

  send(r: HttpRequest): Promise<HttpAnswer> {
    return new Promise((resolve, reject) => {
      const secure = this.base.protocol === "https:";
      const data = r.body === undefined ? null : Buffer.from(JSON.stringify(r.body));
      const limit = r.timeoutMs ?? this.o.timeoutMs ?? 15_000;
      const deadline = AbortSignal.timeout(limit);
      const req = (secure ? https : http).request({
        host: this.base.hostname.replace(/^\[|\]$/g, ""), port: this.base.port || (secure ? 443 : 80), method: r.method, agent: this.agent,
        path: `${this.base.pathname === "/" ? "" : this.base.pathname}${r.path}`,
        headers: { accept: "application/json", "user-agent": "CraftPanel", ...this.o.headers, ...r.headers, ...(data ? { "content-type": "application/json", "content-length": data.length } : {}) },
        signal: r.signal ? AbortSignal.any([r.signal, deadline]) : deadline,
      });
      const fail = (err: Error) => reject(r.signal?.aborted ? err : explain(err, deadline.aborted));
      req.on("error", fail);
      req.on("response", (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on("data", (d: Buffer) => {
          size += d.length;
          if (size > MAX_ANSWER) req.destroy(new WorkloadError("unavailable", "The platform's answer is too large"));
          else parts.push(d);
        });
        res.on("error", fail);
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) return reject(new WorkloadError("unavailable", "The platform redirects to another address", { hint: "Enter the address it redirects to. CraftPanel doesn't send the credential on by itself." }));
          resolve({ status, headers: res.headers, body: Buffer.concat(parts) });
        });
      });
      req.end(data ?? undefined);
    });
  }
}

const CERTIFICATE = /^(CERT_|ERR_TLS_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/;

function explain(err: Error & { code?: string }, late: boolean): WorkloadError {
  if (err instanceof WorkloadError) return err;
  if (late) return new WorkloadError("unavailable", "The platform didn't answer in time", { cause: err });
  const code = err.code ?? "";
  if (CERTIFICATE.test(code)) return new WorkloadError("unavailable", "The platform's certificate can't be verified", { hint: "If it uses its own certificate authority, add that certificate to the connection.", cause: err });
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new WorkloadError("unavailable", "The platform's address wasn't found", { hint: "Check the address and this computer's name server.", cause: err });
  if (code === "ECONNREFUSED") return new WorkloadError("unavailable", "Nothing answers at the platform's address", { hint: "Check that it is running and that the port is right.", cause: err });
  return new WorkloadError("unavailable", "The connection to the platform failed", { hint: "Check that this computer can reach it.", cause: err });
}

/** JSON of an answer; anything else is a broken platform or not one at all. */
export function parseJson(a: HttpAnswer): unknown {
  try { return JSON.parse(a.body.toString("utf8")); }
  catch { throw new WorkloadError("unavailable", "The platform's answer can't be read", { hint: "Check that the address belongs to the platform itself, not to a sign-in page in front of it." }); }
}

/** `Retry-After` in milliseconds, from seconds or a date. */
export function retryAfter(headers: http.IncomingHttpHeaders, now = Date.now()): number | undefined {
  const text = headers["retry-after"];
  if (!text) return undefined;
  const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 10 * 60_000) : undefined;
}
