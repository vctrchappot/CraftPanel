import { describe, expect, it } from "vitest";
import { parsePinggyAddress, parsePlayitMessage, pinggySshArgs, PlayitApi, playitAsset } from "../src";

describe("pinggy", () => {
  it("forwards only the given port and ignores the user's SSH setup", () => {
    const args = pinggySshArgs({ host: "127.0.0.1", port: 25570, knownHostsFile: "C:\\Program Data\\100%\\known_hosts" });
    expect(args.slice(-3)).toEqual(["-R", "0:127.0.0.1:25570", "tcp@free.pinggy.io"]);
    expect(args.slice(0, 2)).toEqual(["-F", "none"]);
    expect(args).toContain("PubkeyAuthentication=no");
    expect(args).toContain('UserKnownHostsFile="C:/Program Data/100%%/known_hosts"');
    expect(pinggySshArgs({ host: "fd00::5", port: 1, knownHostsFile: "k" }).at(-2)).toBe("0:[fd00::5]:1");
  });
  it("reads the address only from a complete line", () => {
    const head = "You are not authenticated.\r\nYour tunnel will expire in 60 minutes. Upgrade to Pinggy Pro. https://dashboard.pinggy.io\r\n";
    expect(parsePinggyAddress(head)).toBeNull();
    expect(parsePinggyAddress(head + "tcp://abcde-203-0-113-7.run.pinggy-free.link:397")).toBeNull();
    expect(parsePinggyAddress(head + "tcp://abcde-203-0-113-7.run.pinggy-free.link:39787\r\n")).toBe("abcde-203-0-113-7.run.pinggy-free.link:39787");
  });
});

describe("playit", () => {
  it("has a pinned download for every supported platform", () => {
    for (const [p, a] of [["linux", "x64"], ["linux", "arm64"], ["linux", "arm"], ["win32", "x64"], ["win32", "arm64"], ["darwin", "arm64"]]) {
      const asset = playitAsset(p, a)!;
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(asset.url).toMatch(/^https:\/\/github\.com\/playit-cloud\/playit-agent\/releases\/download\/v[\d.]+\//);
    }
    expect(playitAsset("freebsd", "x64")).toBeNull();
  });
  it("reads the agent's state from snapshots and events", () => {
    // Recorded from playitd 2.1.1.
    expect(parsePlayitMessage('{"message_kind":"response","data":{"ipc_version":3,"request_id":1,"response":{"type":"subscribe","data":{"protocol":{"ipc_version":3,"capabilities":[]},"snapshot":{"status":{"phase":"starting"},"lifecycle":{"state":"starting"},"stats":{}}}}}}')?.state).toBe("starting");
    expect(parsePlayitMessage('{"message_kind":"event","data":{"ipc_version":3,"event":{"type":"lifecycle","data":{"state":"waiting_for_secret"}}}}')?.state).toBe("waiting_for_secret");
    expect(parsePlayitMessage('{"message_kind":"hello","data":{"protocol":{"ipc_version":3,"capabilities":[]}}}')).toBeNull();
    expect(parsePlayitMessage('{"message_kind":"event","data":{"ipc_version":3,"event":{"type":"stats","data":{"bytes_in":0}}}}')).toBeNull();
    expect(parsePlayitMessage("not json")).toBeNull();
    expect(parsePlayitMessage("null")).toBeNull();
    const running = parsePlayitMessage(JSON.stringify({ message_kind: "event", data: { ipc_version: 3, event: { type: "lifecycle", data: { state: "running", data: {
      account_status: "guest",
      tunnels: [{ id: "a", display_address: "x.joinmc.link", destination: "127.0.0.1:25565", is_disabled: false, disabled_reason: null }],
      pending_tunnels: [{ id: "b", status_msg: "allocating" }],
      notices: [{ priority: "High", message: "m", resolve_link: "https://playit.gg/account" }, { priority: "Low", message: "n", resolve_link: "https://playit.gg.evil.example/" }],
    } } } } }));
    expect(running).toEqual({ state: "running", message: null, guest: true, tunnels: [{ id: "a", address: "x.joinmc.link", disabled: null }], pending: [{ id: "b", message: "allocating" }], notices: [{ message: "m", url: "https://playit.gg/account" }, { message: "n", url: null }] });
  });
  it("names playit's own error codes", async () => {
    const answer = (body: unknown, status = 200) => new PlayitApi("k", (async () => new Response(JSON.stringify(body), { status })) as typeof fetch);
    await expect(answer({ status: "fail", data: "RequiresVerifiedAccount" }).createTunnel({ name: "x", localIp: "127.0.0.1", localPort: 1 })).rejects.toMatchObject({ code: "RequiresVerifiedAccount" });
    await expect(answer({ status: "error", data: { type: "auth", message: "InvalidAgentKey" } }, 401).tunnels()).rejects.toMatchObject({ code: "InvalidAgentKey" });
    await expect(answer({ status: "fail", data: { error: "NothingToUpdate" } }).moveTunnel("a", { localIp: "127.0.0.1", localPort: 1 })).rejects.toMatchObject({ code: "NothingToUpdate" });
    await expect(answer({}, 429).tunnels()).rejects.toMatchObject({ code: "rate-limit" });
  });
});
