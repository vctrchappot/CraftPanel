/** What `tailscale status --json` says about this computer, reduced to what the Network tab shows. */
export interface TailscaleState {
  /** running, stopped, login (nobody is signed in) or starting. */
  state: "running" | "stopped" | "login" | "starting";
  ip: string | null;
  /** MagicDNS name, without the trailing dot. */
  name: string | null;
  /** Other devices in the network, shared ones included. */
  devices: number;
  online: number;
  /** Some of them by name, those online first. */
  peers: { name: string; online: boolean }[];
  /** Where to sign this computer in, while nobody is. Whoever opens it adds the computer to their network. */
  loginUrl: string | null;
  /** When Tailscale signs this computer out; null when that is switched off for it. */
  expiresAt: number | null;
}

const text = (v: unknown) => (typeof v === "string" ? v : "");

function loginUrl(raw: unknown): string | null {
  try {
    const u = new URL(text(raw));
    return u.protocol === "https:" && u.hostname === "login.tailscale.com" ? u.href : null;
  } catch {
    return null;
  }
}

/** Where the command line client is, in the order to try. */
export function tailscaleCommands(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === "win32") return [`${env.ProgramFiles ?? "C:\\Program Files"}\\Tailscale\\tailscale.exe`];
  if (platform === "darwin") return ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"];
  return ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/usr/sbin/tailscale", "/snap/bin/tailscale"];
}

export function parseTailscaleStatus(json: string): TailscaleState | null {
  let d: { BackendState?: unknown; AuthURL?: unknown; Self?: { DNSName?: unknown; TailscaleIPs?: unknown; KeyExpiry?: unknown } | null; Peer?: Record<string, { Online?: unknown; HostName?: unknown; DNSName?: unknown }> | null; CurrentTailnet?: { MagicDNSEnabled?: unknown } | null };
  try {
    d = JSON.parse(json) as typeof d;
  } catch {
    return null;
  }
  if (!d || typeof d.BackendState !== "string") return null;
  const state = d.BackendState === "Running" ? "running" : d.BackendState === "Stopped" ? "stopped" : d.BackendState === "Starting" || d.BackendState === "NoState" ? "starting" : "login";
  const ips = Array.isArray(d.Self?.TailscaleIPs) ? d.Self.TailscaleIPs.filter((x): x is string => typeof x === "string") : [];
  const peers = Object.values(d.Peer ?? {});
  const name = typeof d.Self?.DNSName === "string" ? d.Self.DNSName.replace(/\.$/, "") : "";
  return {
    state,
    ip: state === "running" ? (ips.find((x) => !x.includes(":")) ?? ips[0] ?? null) : null,
    name: state === "running" && d.CurrentTailnet?.MagicDNSEnabled !== false && name ? name : null,
    devices: peers.length,
    online: peers.filter((p) => p.Online === true).length,
    peers: peers
      .map((p) => ({ name: text(p.DNSName).split(".")[0] || text(p.HostName), online: p.Online === true }))
      .filter((p) => p.name)
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
      .slice(0, 12),
    loginUrl: state === "login" ? loginUrl(d.AuthURL) : null,
    expiresAt: (state === "running" && Date.parse(text(d.Self?.KeyExpiry))) || null,
  };
}
