import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchWithRetry, RETRY_DELAYS_MS } from "../src/download";

describe("fetchWithRetry", () => {
  const replies: number[] = [];
  let hits = 0;
  let base = "";
  const server = http.createServer((_req, res) => {
    hits++;
    res.statusCode = replies.shift() ?? 200;
    if (res.statusCode === 302) res.setHeader("location", "http://localhost.invalid/elsewhere");
    res.end("ok");
  });
  const saved = [...RETRY_DELAYS_MS];

  beforeAll(async () => {
    RETRY_DELAYS_MS.splice(0, RETRY_DELAYS_MS.length, 5, 5);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    RETRY_DELAYS_MS.splice(0, RETRY_DELAYS_MS.length, ...saved);
    server.close();
  });
  // The real check allows only https to known hosts; this server is neither.
  const local = (url: string) => {
    if (!url.startsWith("http://127.0.0.1:")) throw new Error(`not allowed: ${url}`);
  };
  const run = async (codes: number[]) => {
    replies.splice(0, replies.length, ...codes);
    hits = 0;
    const res = await fetchWithRetry(base, {}, local);
    return { status: res.status, hits };
  };

  it("retries transient server errors and rate limits", async () => {
    expect(await run([504, 429])).toEqual({ status: 200, hits: 3 });
  });
  it("gives up after three attempts and returns the last response", async () => {
    expect(await run([502, 503, 500, 200])).toEqual({ status: 500, hits: 3 });
  });
  it("does not retry client errors", async () => {
    expect(await run([404])).toEqual({ status: 404, hits: 1 });
  });
  it("retries connection errors but not aborts", async () => {
    await expect(fetchWithRetry("http://127.0.0.1:1", {}, local)).rejects.toThrow();
    const ctrl = new AbortController();
    ctrl.abort();
    hits = 0;
    await expect(fetchWithRetry(base, { signal: ctrl.signal }, local)).rejects.toThrow();
    expect(hits).toBe(0);
  });
  it("checks a redirect's target before asking it", async () => {
    await expect(run([302])).rejects.toThrow(/not allowed: http:\/\/localhost\.invalid/);
  });
  it("asks only https on known hosts", async () => {
    await expect(fetchWithRetry(base, {})).rejects.toThrow(/non-HTTPS/);
    await expect(fetchWithRetry("https://example.com/x.jar", {})).rejects.toThrow(/untrusted host/);
  });
});
