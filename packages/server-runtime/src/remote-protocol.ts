import crypto from "node:crypto";
import type { HostMetrics } from "@craftpanel/shared";
import type { HostInfo } from "./host";
import type { IsolationStatus } from "./isolation";
import type { LimitSupport } from "./limiter";
import type { RuntimeSnapshot } from "./protocol";

/** Increment for incompatible agent wire changes, independently of dashboard releases. */
export const AGENT_PROTOCOL = 1;
export const AGENT_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const AGENT_COMMAND_TTL_MS = 10_000;
export const AGENT_HEARTBEAT_MS = 10_000;
export const PAIRING_TOKEN_TTL_MS = 15 * 60 * 1000;

export type AgentCapability = "runtime" | "fs" | "install" | "backups" | "sleep" | "telemetry";

export interface AgentKeypair {
  publicKeyPem: string;
  privateKeyPem: string;
  fingerprint: string;
}

/** Generate a fresh Ed25519 identity keypair for a remote agent. */
export function generateAgentKeypair(): AgentKeypair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    publicKeyPem,
    privateKeyPem,
    fingerprint: publicKeyFingerprint(publicKeyPem),
  };
}

/** SHA-256 hex fingerprint of an Ed25519 SPKI public key. */
export function publicKeyFingerprint(publicKeyPem: string): string {
  const key = crypto.createPublicKey(publicKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Agent key must be Ed25519");
  const der = key.export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(der).digest("hex");
}

export function isValidEd25519PublicKey(publicKeyPem: string): boolean {
  try {
    const key = crypto.createPublicKey(publicKeyPem);
    return key.asymmetricKeyType === "ed25519";
  } catch {
    return false;
  }
}

export function hashPairingToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function safeHexEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Domain-separated payload signed by the agent during WebSocket handshake. */
export function agentChallengePayload(protocol: number, hostId: string, nonce: string, panelEpoch: string): Buffer {
  return Buffer.from(`craftpanel-agent-auth-v1\n${protocol}\n${hostId}\n${nonce}\n${panelEpoch}`, "utf8");
}

export function signAgentChallenge(
  privateKeyPem: string,
  protocol: number,
  hostId: string,
  nonce: string,
  panelEpoch: string,
): string {
  const payload = agentChallengePayload(protocol, hostId, nonce, panelEpoch);
  return crypto.sign(null, payload, privateKeyPem).toString("base64url");
}

export function verifyAgentChallenge(
  publicKeyPem: string,
  signatureBase64Url: string,
  protocol: number,
  hostId: string,
  nonce: string,
  panelEpoch: string,
): boolean {
  try {
    const key = crypto.createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== "ed25519") return false;
    const sig = Buffer.from(signatureBase64Url, "base64url");
    if (sig.length !== 64) return false;
    const payload = agentChallengePayload(protocol, hostId, nonce, panelEpoch);
    return crypto.verify(null, payload, key, sig);
  } catch {
    return false;
  }
}

// ---- Wire messages -----------------------------------------------------------

export interface AgentChallengeMessage {
  type: "challenge";
  protocol: number;
  panelEpoch: string;
  nonce: string;
  serverTime: number;
}

export interface AgentHelloMessage {
  type: "hello";
  protocol: number;
  hostId: string;
  signature: string;
  agentVersion?: string;
  runtimeProtocol?: number;
  runtimeBuild?: string;
  runtimeConnected?: boolean;
  hostInfo?: HostInfo;
  isolation?: IsolationStatus;
  limits?: LimitSupport;
  capabilities?: AgentCapability[];
}

export interface AgentReadyMessage {
  type: "ready";
  protocol: number;
  panelEpoch: string;
  session: string;
  maxFrameBytes: number;
  heartbeatMs: number;
}

export interface AgentCallMessage {
  type: "call";
  session: string;
  seq: number;
  deadline: number;
  method: string;
  id?: string;
  [key: string]: unknown;
}

export interface AgentReplyMessage {
  type: "reply";
  session: string;
  seq: number;
  result?: unknown;
  error?: string;
  errorCode?: string;
  status?: number;
}

export interface AgentSnapshotMessage {
  type: "snapshot";
  session: string;
  snapshot: RuntimeSnapshot;
}

export interface AgentEventMessage {
  type: "event";
  session: string;
  event: "status" | "lines" | "players" | "metrics" | "signal" | "exit";
  args: unknown[];
  snapshot: RuntimeSnapshot;
}

export interface AgentHostMetricsMessage {
  type: "host.metrics";
  session: string;
  metrics: HostMetrics;
}

export interface AgentSleepWakeMessage {
  type: "sleep.wake";
  session: string;
  serverId: string;
  remote: string;
}

export interface AgentJobProgressMessage {
  type: "job.progress";
  session: string;
  jobId: string;
  kind: string;
  serverId: string | null;
  title: string;
  actor: string | null;
  state: "running" | "succeeded" | "failed" | "interrupted";
  stage: string | null;
  percent: number | null;
  error: string | null;
  hint: string | null;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export type PanelToAgentMessage = AgentChallengeMessage | AgentReadyMessage | AgentCallMessage;
export type AgentToPanelMessage =
  | AgentHelloMessage
  | AgentReplyMessage
  | AgentSnapshotMessage
  | AgentEventMessage
  | AgentHostMetricsMessage
  | AgentSleepWakeMessage
  | AgentJobProgressMessage;
