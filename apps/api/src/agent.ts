import { defaultDataDir, RuntimeClient } from "@craftpanel/server-runtime";
import { pairRemoteAgent, readAgentIdentity, RemoteAgentDaemon } from "./services/remote-agent-daemon";

function flag(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx < 0) return undefined;
  const val = process.argv[idx + 1];
  if (!val || val.startsWith("--")) throw new Error(`${name} requires a value`);
  return val;
}

async function main() {
  const cmd = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "run";
  const dataDir = flag("--data-dir") ?? defaultDataDir();

  if (cmd === "pair") {
    const panelUrl = flag("--url");
    const token = flag("--token");
    const pinSha256 = flag("--pin") ?? null;
    if (!panelUrl || !token) {
      console.error("Usage: node agent.js pair --url <https://panel.example> --token <token> [--pin <spki-sha256>] [--data-dir <dir>]");
      process.exitCode = 2;
      return;
    }
    const rt = new RuntimeClient(dataDir);
    await rt.connect().catch(() => undefined);
    const identity = await pairRemoteAgent({
      dataDir,
      panelUrl,
      token,
      pinSha256,
      runtimeProtocol: rt.identity?.protocol,
      runtimeBuild: rt.identity?.build,
    });
    await rt.disconnect().catch(() => undefined);
    console.log(`Paired as host ${identity.hostId}`);
    console.log(`Panel: ${identity.panelUrl}`);
    console.log(`Key fingerprint: ${identity.fingerprint}`);
    return;
  }

  if (cmd === "status") {
    const identity = await readAgentIdentity(dataDir);
    if (!identity) {
      console.log(JSON.stringify({ paired: false, dataDir }));
      return;
    }
    console.log(JSON.stringify({ paired: true, dataDir, hostId: identity.hostId, panelUrl: identity.panelUrl, fingerprint: identity.fingerprint, pinned: !!identity.pinSha256 }));
    return;
  }

  if (cmd !== "run") {
    console.error("Usage: node agent.js [run|pair|status] [--data-dir <dir>]");
    process.exitCode = 2;
    return;
  }

  const identity = await readAgentIdentity(dataDir);
  if (!identity) {
    console.error(`Agent is not paired yet (${dataDir}). Run: node agent.js pair --url <url> --token <token>`);
    process.exitCode = 1;
    return;
  }

  const runtime = new RuntimeClient(dataDir);
  await runtime.connect().catch(() => {
    console.warn("[CraftPanel agent] Local runtime service unavailable; continuing and retrying automatically.");
  });
  const daemon = new RemoteAgentDaemon({
    dataDir,
    panelUrl: identity.panelUrl,
    hostId: identity.hostId,
    privateKeyPem: identity.privateKeyPem,
    pinSha256: identity.pinSha256,
    runtime,
  });
  await daemon.start();

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[CraftPanel agent] ${signal} received; disconnecting (local Minecraft servers remain running)…`);
    await daemon.stop();
    await runtime.disconnect().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  if (process.platform === "win32") process.on("SIGBREAK", () => void shutdown("SIGBREAK"));
}

main().catch((err) => {
  console.error("[CraftPanel agent] Error:", (err as Error).message);
  process.exit(1);
});
