/**
 * playit.gg: the pieces CraftPanel needs of its API (https://api.playit.gg, as used by the open-source agent
 * https://github.com/playit-cloud/playit-agent) and which agent build fits this machine.
 */

const API = "https://api.playit.gg";

export const PLAYIT_AGENT_VERSION = "2.1.1";

export interface PlayitAsset {
  file: string;
  sha256: string;
  /** Path of the daemon inside the archive; null when the download is the program itself. */
  inArchive: string | null;
}

/** Pinned builds of the agent daemon. Update the version and all checksums together. */
const ASSETS: Record<string, PlayitAsset> = {
  "linux-x64": { file: "playit-linux-amd64", sha256: "b7ec3d5894257881b47b0955f67c5e23961338c934e5fdbbabfe44ad9330eb09", inArchive: null },
  "linux-arm64": { file: "playit-linux-aarch64", sha256: "99e3ad83e8c84976be530cd16f08edf952319cb4f3a3e84d2a2117e689c6373f", inArchive: null },
  "linux-arm": { file: "playit-linux-armv7", sha256: "0ecfa2fb75d829ee25a1f75a488fd45bb1d4828cd7b3a99092ea1257235be843", inArchive: null },
  "win32-x64": { file: "playitd-windows-x86_64-signed.exe", sha256: "7b39d362b045b929e93c52a389172bfc0f323c4e0578255854391a9478d0b636", inArchive: null },
  "darwin-x64": { file: "playit-macos-universal.tar.gz", sha256: "14191c18c754abd67c5ab3cfa25215f8a1c0d847c9e6cfdb6ff65cc97d557e01", inArchive: "playit-macos-universal/playitd" },
  "darwin-arm64": { file: "playit-macos-universal.tar.gz", sha256: "14191c18c754abd67c5ab3cfa25215f8a1c0d847c9e6cfdb6ff65cc97d557e01", inArchive: "playit-macos-universal/playitd" },
};

export function playitAsset(platform: string = process.platform, arch: string = process.arch): (PlayitAsset & { url: string }) | null {
  // Windows on ARM runs the x64 build.
  const asset = ASSETS[`${platform}-${platform === "win32" && arch === "arm64" ? "x64" : arch}`];
  return asset ? { ...asset, url: `https://github.com/playit-cloud/playit-agent/releases/download/v${PLAYIT_AGENT_VERSION}/${asset.file}` } : null;
}

export class PlayitError extends Error {
  /** `code`: playit's own error name, e.g. "RequiresVerifiedAccount"; "network" when it couldn't be reached. */
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Bedrock Edition connects over NetherNet: signaling over TCP and the game over UDP, on the same port. */
export type PlayitTunnelType = "minecraft-java" | "nethernet-with-signaling";

export interface PlayitTunnel {
  id: string;
  address: string | null;
  /** Where the agent sends the traffic. */
  localIp: string | null;
  localPort: number | null;
  /** "minecraft-java", another game, or null for plain TCP/UDP. */
  type: string | null;
}

interface RawTunnel {
  id: string;
  display_address?: string;
  tunnel_type?: string | null;
  agent_config?: { fields?: { name: string; value: string }[] };
}

const localConfig = (t: { localIp: string; localPort: number }) => ({
  fields: [
    { name: "local_ip", value: t.localIp },
    { name: "local_port", value: String(t.localPort) },
  ],
});

export class PlayitApi {
  /** This agent's id at playit.gg, known once tunnels() has been asked. */
  private agentId: string | null = null;

  constructor(private secret: string | null = null, private fetchImpl: typeof fetch = fetch) {}

  private async call<T>(path: string, body: object): Promise<T> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(API + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.secret ? { authorization: `Agent-Key ${this.secret}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      text = await res.text();
    } catch {
      throw new PlayitError("network", "playit.gg could not be reached");
    }
    if (res.status === 429) throw new PlayitError("rate-limit", "playit.gg is receiving too many requests");
    let json: { status?: string; data?: unknown };
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      throw new PlayitError("bad-response", `playit.gg gave an unexpected answer (HTTP ${res.status})`);
    }
    if (json.status === "success") return json.data as T;
    const code = errorCode(json.data);
    throw new PlayitError(code, `playit.gg refused the request (${code})`);
  }

  /** Registers a claim code and tells how far the person got with approving it. */
  claimSetup(code: string): Promise<"WaitingForUserVisit" | "WaitingForUser" | "UserAccepted" | "UserRejected"> {
    // Self-managed: the agent key may create and change this agent's own tunnels, and nothing else in the account.
    return this.call("/claim/setup", { code, agent_type: "self-managed", version: `playit ${PLAYIT_AGENT_VERSION}` });
  }

  async claimExchange(code: string): Promise<string> {
    return (await this.call<{ secret_key: string }>("/claim/exchange", { code })).secret_key;
  }

  async tunnels(): Promise<PlayitTunnel[]> {
    const data = await this.call<{ agent_id?: string; tunnels?: RawTunnel[]; pending?: RawTunnel[] }>("/v1/agents/rundata", {});
    this.agentId = data.agent_id ?? null;
    return [...(data.tunnels ?? []), ...(data.pending ?? [])].map((t) => {
      const field = (name: string) => t.agent_config?.fields?.find((f) => f.name === name)?.value ?? null;
      const port = field("local_port");
      return { id: t.id, address: t.display_address || null, localIp: field("local_ip"), localPort: port ? Number(port) : null, type: t.tunnel_type ?? null };
    });
  }

  async createTunnel(t: { name: string; type: PlayitTunnelType; localIp: string; localPort: number }): Promise<string> {
    // As in playit's own Minecraft plugin; its agent's source still lists an older form the service no longer reads.
    const made = await this.call<{ id: string }>("/v1/tunnels/create", {
      name: t.name,
      protocol: { type: "tunnel-type", details: t.type },
      origin: { type: "agent", data: { agent_id: this.agentId, config: localConfig(t) } },
      endpoint: { type: "region", details: { region: "global", port: null } },
      enabled: true,
      firewall_id: null,
    });
    return made.id;
  }

  async moveTunnel(id: string, target: { localIp: string; localPort: number }): Promise<void> {
    await this.call("/v1/tunnels/config", { tunnel_id: id, new_agent_id: null, new_config: localConfig(target) });
  }

  /** Whether the agent puts a PROXY protocol header with the player's address in front of each connection. */
  async setProxyProtocol(id: string, enabled: boolean): Promise<void> {
    await this.call("/tunnels/proxy/set", { tunnel_id: id, proxy_protocol: enabled ? "proxy-protocol-v2" : null });
  }

  async enableTunnel(id: string, enabled: boolean): Promise<void> {
    await this.call("/tunnels/enable", { tunnel_id: id, enabled });
  }

  async deleteTunnel(id: string): Promise<void> {
    await this.call("/tunnels/delete", { tunnel_id: id });
  }
}

/** playit reports failures as a bare name, `{type, message}` or `{error, details}`. */
function errorCode(data: unknown): string {
  if (typeof data === "string") return data;
  if (data && typeof data === "object") {
    const d = data as { type?: unknown; message?: unknown; error?: unknown };
    if (typeof d.message === "string") return d.message;
    if (typeof d.error === "string") return d.error;
    if (typeof d.type === "string") return d.type;
  }
  return "unknown";
}

// ---- agent messages --------------------------------------------------------

/** Sent to `playitd --ipc stdio` once, so it reports every change. */
export const PLAYIT_SUBSCRIBE = JSON.stringify({ ipc_version: 3, request_id: 1, request: { type: "subscribe" } }) + "\n";

export interface PlayitLifecycle {
  /** waiting_for_secret, has_invalid_secret, disabled_over_limit, starting, running, stopping, error */
  state: string;
  message: string | null;
  guest: boolean;
  tunnels: { id: string; address: string; disabled: string | null }[];
  pending: { id: string; message: string }[];
  notices: { message: string; url: string | null }[];
}

/** One line of the agent's output; null for anything that doesn't describe its state. */
export function parsePlayitMessage(line: string): PlayitLifecycle | null {
  let msg: { data?: { event?: { type?: string; data?: unknown }; response?: unknown } };
  try {
    msg = JSON.parse(line) as typeof msg;
  } catch {
    return null;
  }
  const event = msg?.data?.event;
  const response = msg?.data?.response as { data?: { snapshot?: { lifecycle?: unknown } }; snapshot?: { lifecycle?: unknown } } | undefined;
  const raw = (event?.type === "lifecycle" ? event.data : (response?.data?.snapshot ?? response?.snapshot)?.lifecycle) as { state?: unknown; data?: Record<string, unknown> } | undefined;
  if (!raw || typeof raw.state !== "string") return null;
  const d = raw.data ?? {};
  const list = <T>(v: unknown) => (Array.isArray(v) ? (v as T[]) : []);
  return {
    state: raw.state,
    message: typeof d.message === "string" ? d.message : null,
    guest: d.account_status === "guest",
    tunnels: list<{ id: string; display_address: string; is_disabled: boolean; disabled_reason: string | null }>(d.tunnels).map((t) => ({
      id: t.id,
      address: t.display_address,
      disabled: t.is_disabled ? (t.disabled_reason ?? "disabled") : null,
    })),
    pending: list<{ id: string; status_msg: string }>(d.pending_tunnels).map((t) => ({ id: t.id, message: t.status_msg })),
    notices: list<{ message: string; resolve_link: string | null }>(d.notices).map((n) => ({ message: String(n.message), url: playitUrl(n.resolve_link) })),
  };
}

/** Only links to playit.gg itself are passed on to the dashboard. */
function playitUrl(url: string | null | undefined): string | null {
  try {
    const u = new URL(url ?? "");
    return u.protocol === "https:" && (u.hostname === "playit.gg" || u.hostname.endsWith(".playit.gg")) ? u.href : null;
  } catch {
    return null;
  }
}
