import { z } from "zod";

/**
 * Reaching a server from the internet. Every way carries one server's Minecraft port, never the dashboard.
 *
 * - playit: permanent address through playit.gg; CraftPanel runs its agent and creates the tunnel.
 * - pinggy: a temporary address over SSH, no account, closed after an hour.
 * - ngrok: ngrok's SSH gateway, with an ngrok account.
 * - vps: a relay on the person's own server, over SSH.
 * - upnp: CraftPanel asks the home router to forward the port.
 * - e4mc: a Fabric/NeoForge mod that brings its own address.
 * - minekube: the same for Paper, Purpur and Velocity (Minekube Connect).
 * - manual: an address from something the person runs themselves; CraftPanel only shows it.
 */
export type TunnelProviderId = "playit" | "pinggy" | "ngrok" | "vps" | "upnp" | "e4mc" | "minekube" | "manual";

/** off, being set up, reachable, or not working (with a message). */
export type TunnelState = "off" | "starting" | "online" | "error";

export interface TunnelStatus {
  state: TunnelState;
  address: string | null;
  /** What is happening or what went wrong. */
  message: string | null;
  /** What to do about it. */
  hint: string | null;
}

/** An add-on in the server that brings its own address. */
export type AddonTunnelStatus = TunnelStatus & { installed: boolean };

/** The panel-wide link to a playit.gg account. */
export interface PlayitAccount {
  /** Why this machine can't run the playit agent, or null. */
  unsupported: string | null;
  linked: boolean;
  /** A link waiting to be approved in the browser. The URL is only sent to people who may link an account. */
  claim: { url: string | null; state: "waiting" | "approve" | "failed"; message: string | null; expiresAt: number } | null;
  agent: { state: TunnelState; message: string | null; hint: string | null };
  /** Guest accounts lose their tunnels when the browser session is gone; playit.gg asks to register. */
  guest: boolean;
  notices: { message: string; url: string | null }[];
}

/** The own relay server, set up once for the whole panel. */
export interface VpsSettings {
  host: string;
  sshPort: number;
  user: string;
  /** Name players use instead of the host, or "". */
  address: string;
}

export interface ServerTunnels {
  playit: TunnelStatus & { account: PlayitAccount; exists: boolean };
  pinggy: TunnelStatus & { expiresAt: number | null };
  ngrok: TunnelStatus & { reserved: string | null };
  vps: TunnelStatus & { port: number; config: VpsSettings | null };
  upnp: TunnelStatus;
  /** Tailscale on this computer; null when it isn't installed. */
  tailscale: { state: "running" | "stopped" | "login" | "starting"; ip: string | null; name: string | null; devices: number; online: number; peers: { name: string; online: boolean }[]; loginUrl: string | null; expiresAt: number | null } | null;
  /** null: not a Fabric or NeoForge server. */
  e4mc: AddonTunnelStatus | null;
  /** null: not a Paper, Purpur or Velocity server. */
  minekube: AddonTunnelStatus | null;
  bedrock: {
    /** Why Bedrock players can't join this server, or null. */
    unsupported: string | null;
    enabled: boolean;
    /** Geyser is installed or removed with the next start. */
    restart: boolean;
    port: number | null;
    playit: TunnelStatus & { exists: boolean };
  };
  /** Players' real addresses through playit.gg and Pinggy. */
  realIps: { unsupported: string | null; enabled: boolean; /** Takes effect with the next start. */ restart: boolean };
  manual: { address: string | null };
  /** For ngrok and the own server: CraftPanel's public key and the commands that let it in. */
  ssh: { publicKey: string; vpsSetup: string };
  /** Tunnels run in the runtime service and stay open while the dashboard restarts. */
  persistent: boolean;
  /** Where tunnels send players on this machine, for commands in the guides. */
  target: { host: string; port: number };
  /** Set when the server sits behind a Velocity proxy: the tunnel belongs on the proxy. */
  behindProxy: { id: string; name: string } | null;
  /** Accounts aren't checked with Mojang, so anyone who knows the address can join under any name. */
  offlineMode: boolean;
}

/** An address people outside the home network can use. */
export interface PublicAddress {
  address: string;
  provider: TunnelProviderId;
  label: string;
}

/** What asking a public address for the server gave. */
export interface TunnelTest {
  ok: boolean;
  latencyMs: number | null;
  message: string;
  hint: string | null;
}

export const tunnelTestSchema = z.object({ provider: z.enum(["playit", "pinggy", "ngrok", "vps", "upnp", "e4mc", "minekube", "manual"]) });

/** What status services on the internet say about one of the server's addresses. */
export interface ExternalCheck {
  /** other: a different server answers there; unknown: nobody could say. */
  state: "online" | "offline" | "other" | "unknown";
  /** null: nothing was asked. */
  address: string | null;
  message: string;
  hint: string | null;
  version: string | null;
  motd: string | null;
  players: { online: number; max: number } | null;
  services: {
    name: string;
    /** The same check on the service's own page. */
    url: string;
    result: "online" | "offline" | "unavailable";
    checkedAt: number | null;
    /** Until then the service repeats this answer. */
    nextAt: number | null;
  }[];
}
/** public: the DuckDNS name or public IP address with the server's port. */
export const externalCheckSchema = z.object({ target: z.enum(["public", ...tunnelTestSchema.shape.provider.options]) });
export type ExternalCheckTarget = z.infer<typeof externalCheckSchema>["target"];

export const ngrokToggleSchema = z.object({
  enabled: z.boolean(),
  /** "" for a random address; left out: unchanged. */
  address: z.union([z.literal(""), z.string().trim().toLowerCase().transform((s) => s.replace(/^tcp:\/\//, "")).pipe(z.string().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?:\d{1,5}$/, "Enter the address as ngrok shows it, for example 1.tcp.eu.ngrok.io:12345"))]).optional(),
});
export const tunnelToggleSchema = z.object({ enabled: z.boolean() });
export const vpsToggleSchema = z.object({ enabled: z.boolean(), port: z.number().int().min(1024).max(65535).optional() });

const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const IPV6 = /^[0-9a-fA-F:]*:[0-9a-fA-F:.]*$/;
const host = z.string().trim().max(253).refine((s) => HOST.test(s) || IPV6.test(s), "Enter a host name or an IP address");

export const vpsSettingsSchema = z.object({
  host,
  sshPort: z.number().int().min(1).max(65535).default(22),
  user: z.string().trim().regex(/^[a-z_][a-z0-9_-]{0,31}$/, "Enter a Linux user name").default("craftpanel-tunnel"),
  address: z.union([z.literal(""), host]).default(""),
});

/** host, host:port or [ipv6]:port as typed into Minecraft; "" removes it. */
export const publicAddressSchema = z.object({
  address: z
    .string()
    .trim()
    .max(260)
    // Tunnel programs print tcp://host:port; Minecraft wants it without the scheme.
    .transform((s) => s.replace(/^tcp:\/\//i, "").replace(/\/$/, ""))
    .refine((s) => {
      if (!s) return true;
      const m = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/.exec(s);
      return !!m && (m[1] === undefined || (Number(m[1]) >= 1 && Number(m[1]) <= 65535));
    }, "Enter an address such as play.example.com or 0.tcp.eu.ngrok.io:12345"),
});
