/**
 * Tunnels over the system's OpenSSH client: `ssh -R` asks the other side to listen on a public port and send every
 * connection back to a server on this machine.
 */
import crypto from "node:crypto";

export interface SshTarget {
  host: string;
  port: number;
}

interface SshOptions {
  knownHostsFile: string;
  /** Path of the private key; without one no key is offered. */
  keyFile?: string;
  port?: number;
  /** ssh's own progress messages, needed where the server prints nothing. */
  verbose?: boolean;
}

/** An IPv6 address needs brackets wherever a port follows it. */
export const hostPort = (host: string, port: number) => `${host.includes(":") ? `[${host}]` : host}:${port}`;

/** Options that make ssh run unattended and ignore the user's own configuration, keys and agent. */
export function sshBase(o: SshOptions): string[] {
  // Inside an option value ssh splits at spaces and expands %; Windows accepts forward slashes.
  const file = (p: string) => `"${p.replace(/\\/g, "/").replace(/%/g, "%%")}"`;
  const options = [
    "BatchMode=yes",
    ...(o.keyFile
      ? [`IdentityFile=${o.keyFile.startsWith("{file:") ? o.keyFile : file(o.keyFile)}`, "IdentitiesOnly=yes", "IdentityAgent=none", "PreferredAuthentications=publickey"]
      : ["PubkeyAuthentication=no"]),
    // The first contact stores the server's key; a different one later is refused.
    "StrictHostKeyChecking=accept-new",
    `UserKnownHostsFile=${file(o.knownHostsFile)}`,
    "ExitOnForwardFailure=yes",
    "ConnectTimeout=15",
    "ServerAliveInterval=20",
    "ServerAliveCountMax=3",
  ];
  return ["-F", "none", ...(o.verbose ? ["-v"] : []), "-p", String(o.port ?? 22), ...options.flatMap((x) => ["-o", x])];
}

/** The last thing ssh said that explains a failure, without its chatter. */
export function sshReason(lines: string[]): string | null {
  const chatter = /^(debug\d:|Warning: Permanently added|Allocated port|OpenSSH_|Authenticated to|Transferred:|Bytes per second|Connection to .* closed|\*+$|$)/;
  // "ssh: connect to host …" and "user@host: Permission denied (publickey)." read better without the prefix.
  return lines.map((l) => l.trim()).filter((l) => !chatter.test(l)).at(-1)?.replace(/^(ssh|[^\s:]+@[^\s:]+): /, "").slice(0, 200) ?? null;
}

// ---- keys --------------------------------------------------------------------

export interface SshKey {
  /** OpenSSH private key file. */
  privateKey: string;
  /** Line for authorized_keys. */
  publicKey: string;
}

/** A new ed25519 key pair in OpenSSH's own format, which every version of ssh reads. */
export function createSshKey(comment = "craftpanel"): SshKey {
  const pair = crypto.generateKeyPairSync("ed25519");
  const jwk = pair.privateKey.export({ format: "jwk" });
  const pub = Buffer.from(jwk.x!, "base64url");
  const seed = Buffer.from(jwk.d!, "base64url");
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const str = (v: string | Buffer) => { const b = Buffer.from(v as string); return Buffer.concat([u32(b.length), b]); };
  const publicBlob = Buffer.concat([str("ssh-ed25519"), str(pub)]);
  const check = crypto.randomBytes(4);
  let secret = Buffer.concat([check, check, publicBlob, str(Buffer.concat([seed, pub])), str(comment)]);
  // Padded to the block size with 1, 2, 3 …
  secret = Buffer.concat([secret, Buffer.from(Array.from({ length: (8 - (secret.length % 8)) % 8 }, (_, i) => i + 1))]);
  const file = Buffer.concat([Buffer.from("openssh-key-v1\0"), str("none"), str("none"), str(""), u32(1), str(publicBlob), str(secret)]);
  return {
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${file.toString("base64").replace(/(.{70})(?=.)/g, "$1\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
    publicKey: `ssh-ed25519 ${publicBlob.toString("base64")} ${comment}`,
  };
}

// ---- Pinggy --------------------------------------------------------------------

/** Pinggy's free service closes a tunnel after 60 minutes and hands out a new address every time. */
export const PINGGY_LIFETIME_MS = 60 * 60_000;

/** Pinggy (pinggy.io): a public TCP address without an account. */
export function pinggySshArgs(target: SshTarget, o: { knownHostsFile: string; proxyProtocol?: boolean }): string[] {
  return [...sshBase({ ...o, port: 443 }), "-T", "-R", `0:${hostPort(target.host, target.port)}`, "tcp@free.pinggy.io", ...(o.proxyProtocol ? ["x:haproxy:v2"] : [])];
}

// ---- ngrok ---------------------------------------------------------------------

/** ngrok's SSH gateway: the account is recognised by the key stored at dashboard.ngrok.com/ssh-keys. */
export function ngrokSshArgs(target: SshTarget, o: { knownHostsFile: string; keyFile: string; /** A TCP address reserved at ngrok (host:port). */ reserved?: string | null }): string[] {
  return [...sshBase(o), "-T", "-R", `${o.reserved ?? "0"}:${hostPort(target.host, target.port)}`, "v2@connect.ngrok-agent.com", "tcp"];
}

/** The host:port players use, from what Pinggy and ngrok print after connecting. */
export function parseTcpAddress(line: string): string | null {
  return /tcp:\/\/([a-z0-9.-]+:\d{1,5})(?!\d)/i.exec(line)?.[1] ?? null;
}

// ---- own server ------------------------------------------------------------------

export interface VpsConfig {
  host: string;
  sshPort: number;
  user: string;
  /** Name players use instead of the host, e.g. a domain that points to it. */
  address: string;
}

export function vpsSshArgs(target: SshTarget, vps: VpsConfig, publicPort: number, o: { knownHostsFile: string; keyFile: string }): string[] {
  return [...sshBase({ ...o, port: vps.sshPort, verbose: true }), "-N", "-R", `*:${publicPort}:${hostPort(target.host, target.port)}`, "-l", vps.user, "--", vps.host];
}

/** ssh reports a working forward only in its debug output. */
export const VPS_READY = "remote forward success for:";

/**
 * Commands for the relay, run once as root: an account that can do nothing but open the chosen kind of tunnel. The
 * public key is the only variable part.
 */
export function vpsSetupScript(publicKey: string): string {
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+ [a-z-]+$/.test(publicKey)) throw new Error("Invalid key");
  // Always its own user: these lines would lock a person out of an account they log in with.
  const user = "craftpanel-tunnel";
  return `sudo sh -eu <<'EOF'
id ${user} >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/${user} --shell /usr/sbin/nologin ${user}
usermod -p '*' ${user}
install -d -m 700 -o ${user} -g ${user} /var/lib/${user}/.ssh
echo 'restrict,port-forwarding ${publicKey}' > /var/lib/${user}/.ssh/authorized_keys
chown ${user}: /var/lib/${user}/.ssh/authorized_keys
chmod 600 /var/lib/${user}/.ssh/authorized_keys
cat > /etc/ssh/sshd_config.d/${user}.conf <<'CONF'
Match User ${user}
  AllowTcpForwarding remote
  GatewayPorts clientspecified
  PermitTTY no
  X11Forwarding no
  ClientAliveInterval 20
  ClientAliveCountMax 3
Match all
CONF
sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd
EOF`;
}
