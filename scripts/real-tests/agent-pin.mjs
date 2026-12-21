// Live TLS check for remote agents: a dashboard with a self-signed certificate is refused without a pin and with a wrong
// pin, and accepted with the certificate's real SPKI SHA-256 (the openssl command from the user docs) for both pairing
// and the agent's WebSocket. Needs openssl; uses its own ports and temporary data directories.
//   node scripts/real-tests/agent-pin.mjs [port]            (after pnpm build; works on Linux, in WSL or Git Bash)
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { client } from "./client.mjs";

const port = Number(process.argv[2] ?? 19701);
const repo = path.resolve(import.meta.dirname, "../..");
const dist = path.join(repo, "apps/api/dist");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cp-agent-pin-"));
const ok = (cond, msg) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${msg}`);
  if (!cond) process.exitCode = 1;
};
const until = async (fn, ms = 30_000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
};

// A self-signed certificate and the pin the docs tell the user to compute.
const key = path.join(tmp, "key.pem");
const cert = path.join(tmp, "cert.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-days", "2"], { stdio: "ignore" });
const pubkey = execFileSync("openssl", ["x509", "-in", cert, "-pubkey", "-noout"]);
const der = execFileSync("openssl", ["pkey", "-pubin", "-outform", "der"], { input: pubkey });
const pin = execFileSync("openssl", ["dgst", "-sha256", "-hex"], { input: der, encoding: "utf8" }).trim().split(/\s+/).pop();
console.log(`certificate SPKI pin ${pin}`);

const panelData = path.join(tmp, "panel");
fs.mkdirSync(panelData);
const api = spawn(process.execPath, [path.join(dist, "index.js")], {
  env: { ...process.env, CRAFTPANEL_PORT: String(port), CRAFTPANEL_HOST: "127.0.0.1", CRAFTPANEL_DATA_DIR: panelData, CRAFTPANEL_UPDATE_CHECK: "false", CRAFTPANEL_TLS_CERT: cert, CRAFTPANEL_TLS_KEY: key },
  stdio: ["ignore", fs.openSync(path.join(tmp, "api.log"), "w"), fs.openSync(path.join(tmp, "api.err"), "w")],
});
let agent = null;
const cleanup = () => {
  agent?.kill();
  api.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
};
process.on("exit", cleanup);

// This script's own client talks to its own throwaway instance; the check below is about the agent.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const base = `https://127.0.0.1:${port}`;
ok(await until(async () => fetch(`${base}/api/health`).then((r) => r.ok, () => false), 60_000), "the HTTPS dashboard is up");

const c = client(base);
await c.signIn();
const pair = (dir, token, extra = []) =>
  spawnSync(process.execPath, [path.join(dist, "agent.js"), "pair", "--url", base, "--token", token, "--data-dir", dir, ...extra], { encoding: "utf8", env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "1" } });
const token = async (name) => (await c.call("POST", "/api/hosts", { name })).pairingToken;

const t1 = await token("no pin");
const none = pair(path.join(tmp, "a1"), t1);
ok(none.status !== 0, `a self-signed dashboard is refused without a pin (${(none.stderr || none.stdout).trim().split("\n").pop()})`);
const wrong = pair(path.join(tmp, "a2"), t1, ["--pin", "0".repeat(64)]);
ok(wrong.status !== 0, `a wrong pin is refused (${(wrong.stderr || wrong.stdout).trim().split("\n").pop()})`);

// The refused attempts did not use up the token.
const good = pair(path.join(tmp, "a3"), t1, ["--pin", pin]);
ok(good.status === 0 && /Paired as host/.test(good.stdout), `the right pin pairs (${good.stdout.trim().split("\n")[0]})`);
const hostId = /host (\S+)/.exec(good.stdout)?.[1];

// The agent's WebSocket is pinned as well: it connects, and the dashboard lists the host online.
agent = spawn(process.execPath, [path.join(dist, "agent.js"), "run", "--data-dir", path.join(tmp, "a3")], { env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "1" }, stdio: ["ignore", fs.openSync(path.join(tmp, "agent.log"), "w"), fs.openSync(path.join(tmp, "agent.log"), "a")] });
const online = await until(async () => (await c.call("GET", "/api/hosts")).some((h) => h.id === hostId && h.status === "online"));
ok(online, "the pinned agent connects over wss and the host is online");
if (!online) console.log(fs.readFileSync(path.join(tmp, "agent.log"), "utf8").trim().split("\n").slice(-8).join("\n"));
agent.kill();
ok(await until(async () => (await c.call("GET", "/api/hosts")).some((h) => h.id === hostId && h.status === "offline")), "stopping the agent shows the host offline");

process.exit(process.exitCode ?? 0);
