import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import fastifyWebsocket from "@fastify/websocket";
import Fastify from "fastify";
import { openAgentClientSocket } from "../src/services/pinned-ws";

// Throwaway self-signed ECDSA certificate (CN=localhost, test-only, never used by the product).
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const cert = fs.readFileSync(path.join(dir, "pinned-ws-cert.pem"));
const key = fs.readFileSync(path.join(dir, "pinned-ws-key.pem"));
const spkiPin = crypto
  .createHash("sha256")
  .update(new crypto.X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }))
  .digest("hex");

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

async function startServer() {
  const app = Fastify({ https: { key, cert } });
  await app.register(fastifyWebsocket);
  const received: string[] = [];
  app.get("/", { websocket: true }, (socket) => {
    socket.on("message", (data) => {
      received.push(String(data));
      socket.send(`echo:${String(data)}`);
    });
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  closers.push(() => void app.close());
  const { port } = app.server.address() as AddressInfo;
  return { url: `wss://127.0.0.1:${port}/`, received };
}

function waitFor(socket: ReturnType<typeof openAgentClientSocket>, event: "open" | "message" | "close") {
  return new Promise<unknown>((resolve, reject) => {
    socket.once("error", reject);
    socket.once(event as "open", ((...args: unknown[]) => resolve(args[0])) as never);
  });
}

describe("pinned agent WebSocket client", () => {
  it("completes the RFC 6455 handshake and exchanges frames when the SPKI pin matches", async () => {
    const { url, received } = await startServer();
    const socket = openAgentClientSocket(url, { pinSha256: spkiPin });
    closers.push(() => socket.close());
    await waitFor(socket, "open");
    expect(socket.open).toBe(true);
    const reply = waitFor(socket, "message");
    socket.send("hello");
    expect(await reply).toBe("echo:hello");
    expect(received).toEqual(["hello"]);
  });

  it("refuses a certificate whose SPKI does not match the pin", async () => {
    const { url } = await startServer();
    const socket = openAgentClientSocket(url, { pinSha256: "ab".repeat(32) });
    closers.push(() => socket.close());
    await expect(waitFor(socket, "open")).rejects.toThrow(/pin mismatch/i);
  });
});
