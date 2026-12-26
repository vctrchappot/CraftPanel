/**
 * Pinggy (pinggy.io): a public TCP address over an SSH reverse tunnel, without an account. The free service closes
 * the tunnel after 60 minutes and hands out a new address every time.
 */

export const PINGGY_LIFETIME_MS = 60 * 60_000;

/** Arguments for the system's OpenSSH client. No user configuration, keys or agent are used. */
export function pinggySshArgs(opts: { host: string; port: number; knownHostsFile: string }): string[] {
  const host = opts.host.includes(":") ? `[${opts.host}]` : opts.host;
  // Inside an option value ssh splits at spaces and expands %; Windows accepts forward slashes.
  const known = opts.knownHostsFile.replace(/\\/g, "/").replace(/%/g, "%%");
  const options = [
    "BatchMode=yes",
    "PubkeyAuthentication=no",
    "StrictHostKeyChecking=accept-new",
    `UserKnownHostsFile="${known}"`,
    "ExitOnForwardFailure=yes",
    "ConnectTimeout=15",
    "ServerAliveInterval=20",
    "ServerAliveCountMax=3",
  ];
  return ["-F", "none", "-T", "-p", "443", ...options.flatMap((o) => ["-o", o]), "-R", `0:${host}:${opts.port}`, "tcp@free.pinggy.io"];
}

/** The host:port players use, from what Pinggy prints after connecting. */
export function parsePinggyAddress(output: string): string | null {
  // The line has to be complete, or a port could be cut in half.
  return /tcp:\/\/([a-z0-9.-]+:\d{1,5})\s/i.exec(output)?.[1] ?? null;
}
