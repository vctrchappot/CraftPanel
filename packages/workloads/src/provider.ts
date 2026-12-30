import type { ApplicationDefinition, ApplicationPort, AppPortProtocol, ServiceState } from "@craftpanel/shared";

/**
 * A platform that runs applications somewhere else and looks after them itself: it offers nodes, keeps the secrets,
 * opens ports, makes backups and undoes failed updates. CraftPanel says what should run and shows what is.
 *
 * This is not `ContainerEngine` (packages/containers): that one is a bare engine on this computer for which CraftPanel
 * does all of the above. A provider never sees a runtime socket, and CraftPanel never repeats a provider's work.
 */

/** What a platform and the credential for it may offer. The dashboard shows only what is there; nothing is assumed. */
export const WORKLOAD_FEATURES = [
  "deploy", "control", "remove", "nodes", "secrets", "logs", "metrics", "backups", "backup-create", "backup-restore", "backup-delete", "update", "rollback", "registries",
  /** Somebody on the platform's side has to agree before something new or changed runs. */
  "approval",
] as const;
export type WorkloadFeature = (typeof WORKLOAD_FEATURES)[number];

export interface QuotaValue { used: number | null; limit: number | null }
export interface PlatformInfo {
  /** Version of the platform and of the API contract that it speaks, for people. */
  version: string;
  apiVersion: string;
  features: ReadonlySet<WorkloadFeature>;
  /** What the credential may use at most; null where there is no limit or it isn't told. */
  quota: { workloads: QuotaValue | null; memoryBytes: QuotaValue | null; cpuPercent: QuotaValue | null };
  /** When the credential stops working, if it does. */
  credentialExpiresAt: number | null;
}

export interface PlatformNode {
  id: string;
  name: string;
  online: boolean;
  architecture: string | null;
  /** Why nothing can be placed there now; null when it can. */
  problem: string | null;
  memoryFreeBytes: number | null;
}

/** An address under which one port of a workload answers. The platform decides it. */
export interface WorkloadEndpoint {
  /** As `endpointName` made it from the definition. */
  name: string;
  protocol: AppPortProtocol;
  host: string | null;
  port: number;
  url: string | null;
  open: boolean;
  message: string | null;
  /** Who reaches it: the platform's own private network, the network around the node, or everybody. */
  scope: "private" | "network" | "public";
}

/** The name an endpoint has at a platform, and by which it is found again. */
export const endpointName = (service: string, p: Pick<ApplicationPort, "label" | "container" | "protocol">) =>
  `${(p.label.replace(/[^\p{L}\p{N} _.-]/gu, "").trim() || service).slice(0, 40)} ${p.container}/${p.protocol}`;

export type WorkloadPhase = "working" | "starting" | "running" | "unhealthy" | "stopping" | "stopped" | "failed" | "unknown";

export interface RemoteWorkload {
  id: string;
  /** What CraftPanel passed as `reference` when it created it. */
  reference: string;
  name: string;
  nodeId: string;
  /** Which proposal runs; null when somebody changed it at the platform. */
  proposalId: string | null;
  /** Changes with every change of the wanted state; sent back so that nobody's change is overwritten unseen. */
  revision: number;
  wanted: "running" | "stopped" | "removed";
  /** The node has taken on this revision. Until then `phase` speaks of what is still to come. */
  confirmed: boolean;
  phase: WorkloadPhase;
  /** What the platform says about the phase. */
  message: string | null;
  services: ServiceState[];
  /** The image of each service that runs. */
  images: Record<string, string>;
  endpoints: WorkloadEndpoint[];
  usage: WorkloadUsage | null;
  update: { running: boolean; last: { succeeded: boolean; message: string | null; at: number } | null };
  backup: { possible: boolean; lastAt: number | null; problem: string | null };
  versions: WorkloadVersion[];
}

export interface WorkloadUsage { cpuPercent: number | null; memoryBytes: number; memoryLimitBytes: number | null; /** Both directions. */ networkPerSecond: number | null }
export interface WorkloadVersion { id: string; until: number; images: Record<string, string> }
export interface WorkloadBackup { id: string; createdAt: number; sizeBytes: number; /** In words. */ reason: string }
export interface UsagePoint { ts: number; cpuAvg: number; cpuMax: number; memoryAvg: number; memoryMax: number; networkPerSecond: number }
export interface UsageHistory { resolutionMs: number; points: UsagePoint[] }
export interface WorkloadLogLine { ts: number; service: string; stream: "stdout" | "stderr"; text: string }

/** An image as its registry describes it. */
export interface ResolvedImage {
  /** With registry and digest. */
  pinned: string;
  user: string | null;
}

export interface WorkloadSpec {
  name: string;
  definition: ApplicationDefinition;
  /** By the definition's image names. */
  images: Record<string, ResolvedImage>;
}

/** Something wanted that the platform has taken note of. Where nobody has to agree, it is approved at once. */
export interface Proposal { id: string; state: "approved" | "waiting" | "refused"; note: string | null }

/** Something in a definition that a platform can't do. */
export interface SpecIssue { message: string; hint?: string }

/**
 * One connection to one platform. Every method rejects with `WorkloadError`. Changes resolve when the platform has
 * accepted them; whether they worked shows in the workload afterwards. All of them may be repeated: an adapter makes
 * sure that this can't act twice.
 */
export interface WorkloadProvider {
  discover(signal?: AbortSignal): Promise<PlatformInfo>;
  /** Everything of this credential, never anybody else's. */
  list(signal?: AbortSignal): Promise<RemoteWorkload[]>;
  /** null when it doesn't exist (any more). */
  get(id: string, signal?: AbortSignal): Promise<RemoteWorkload | null>;
  nodes(signal?: AbortSignal): Promise<PlatformNode[]>;

  /** What of a definition can't run there. Needs no connection. */
  check(definition: ApplicationDefinition): SpecIssue[];
  propose(spec: WorkloadSpec): Promise<Proposal>;
  proposal(id: string): Promise<Proposal | null>;
  /** Takes back what isn't used. */
  withdraw(id: string): Promise<void>;
  /** The node that fits best, for things that have to be there before the workload is. */
  bestNode(proposalId: string): Promise<string>;

  /** `secrets` by the definition's names; the platform keeps them, CraftPanel doesn't. */
  create(o: { reference: string; name: string; proposalId: string; nodeId: string | null; secrets: Record<string, string> }): Promise<RemoteWorkload>;
  /** Replaces what runs and keeps the data. Secrets that are left out keep their value. */
  configure(w: RemoteWorkload, o: { proposalId: string; secrets: Record<string, string> }): Promise<RemoteWorkload>;
  setSecrets(w: RemoteWorkload, secrets: Record<string, string>): Promise<RemoteWorkload>;
  /** Moves to other versions of the same images; the platform undoes it when they don't work. */
  update(w: RemoteWorkload, proposalId: string): Promise<RemoteWorkload>;
  rollback(w: RemoteWorkload, versionId: string): Promise<RemoteWorkload>;
  control(w: RemoteWorkload, action: "start" | "stop" | "restart"): Promise<RemoteWorkload>;
  /** With all its data. */
  remove(w: RemoteWorkload): Promise<void>;

  followLogs(id: string, services: string[], on: (line: WorkloadLogLine) => void, signal: AbortSignal): Promise<void>;
  history(id: string, range: "1h" | "24h" | "7d"): Promise<UsageHistory>;

  backups(id: string): Promise<WorkloadBackup[]>;
  createBackup(id: string): Promise<void>;
  restoreBackup(id: string, backupId: string): Promise<void>;
  deleteBackup(id: string, backupId: string): Promise<void>;

  /** A sign-in for a private registry, on the node that downloads from there. */
  saveRegistry(nodeId: string, login: { host: string; username: string; password: string }): Promise<void>;
}

/** Where a platform is and how to sign in. `ca` is the certificate of its own authority, trusted instead of the usual ones. */
export interface ConnectionSettings { url: string; credential: string; ca: string | null }

/** A kind of platform CraftPanel can connect to. */
export interface ProviderType {
  kind: string;
  name: string;
  connect(settings: ConnectionSettings): WorkloadProvider;
}
