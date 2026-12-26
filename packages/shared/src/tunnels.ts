import { z } from "zod";

/**
 * Reaching a server from the internet without port forwarding. A tunnel only ever carries one server's Minecraft
 * port, never the dashboard.
 *
 * - playit: permanent address through playit.gg; CraftPanel runs its agent and creates the tunnel.
 * - pinggy: a temporary address over SSH, no account, closed after an hour.
 * - manual: an address from a service the person runs themselves (ngrok, frp, a VPS); CraftPanel only shows it.
 */
export type TunnelProviderId = "playit" | "pinggy" | "manual";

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

export interface ServerTunnels {
  playit: TunnelStatus & { account: PlayitAccount; exists: boolean };
  pinggy: TunnelStatus & { expiresAt: number | null };
  manual: { address: string | null };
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

export const tunnelToggleSchema = z.object({ enabled: z.boolean() });

/** host, host:port or [ipv6]:port as typed into Minecraft; "" removes it. */
export const publicAddressSchema = z.object({
  address: z
    .string()
    .trim()
    .max(260)
    // ngrok and Pinggy print tcp://host:port; Minecraft wants it without the scheme.
    .transform((s) => s.replace(/^tcp:\/\//i, "").replace(/\/$/, ""))
    .refine((s) => {
      if (!s) return true;
      const m = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/.exec(s);
      return !!m && (m[1] === undefined || (Number(m[1]) >= 1 && Number(m[1]) <= 65535));
    }, "Enter an address such as play.example.com or 0.tcp.eu.ngrok.io:12345"),
});
