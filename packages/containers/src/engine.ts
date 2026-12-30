import type { Readable } from "node:stream";
import type { ApplicationDefinition, ImageInfo, ServiceState } from "@craftpanel/shared";

/** A failure with a text for people; crosses the socket of the container service unchanged. */
export class EngineError extends Error {
  constructor(readonly code: string, message: string, readonly hint?: string) { super(message); }
}

export interface RegistryAuth { username: string; password: string; host: string }

export interface EngineInfo {
  version: string;
  /** Docker's name for this computer's processor, e.g. arm64. */
  architecture: string;
  /** Memory, CPU and process limits are enforced. */
  limits: boolean;
  hostFolders: string[];
}

export interface DeployRequest {
  definition: ApplicationDefinition;
  /** The pinned image (`repository@sha256:…`) per image name in the definition. */
  images: Record<string, string>;
  /** Generation per volume name; a restore moves a volume to the next one. */
  volumes: Record<string, number>;
  secrets: Record<string, string>;
  /** Start again after a crash or a restart of the computer. */
  autoStart: boolean;
  /** Replace containers even if nothing visible changed (a secret did). */
  recreate: boolean;
}

export interface ApplicationSnapshot { id: string; services: ServiceState[] }

/** Totals since each container started, summed over the services. */
export interface EngineStats { ts: number; containers: string; cpuNanos: number; memoryBytes: number; memoryLimitBytes: number | null; rxBytes: number; txBytes: number }

export interface EngineLogLine { ts: number; service: string; stream: "stdout" | "stderr"; text: string }

export type Progress = (stage: string, percent?: number | null) => void;

/**
 * What CraftPanel does with containers. `DockerEngine` talks to Docker; `EngineClient` forwards the same calls to the
 * container service, the only process of an installation with access to Docker.
 */
export interface ContainerEngine {
  info(): Promise<EngineInfo>;
  /** Every application this installation has containers for. */
  list(): Promise<ApplicationSnapshot[]>;
  /** Calls back when a container of an application changed; resolves or rejects when the connection ends. */
  watch(onChange: (id: string) => void, signal: AbortSignal): Promise<void>;
  /** Asks the registry what a tag means now. */
  resolve(image: string, auth: RegistryAuth | null): Promise<{ digest: string }>;
  pull(image: string, auth: RegistryAuth | null, onProgress: Progress): Promise<ImageInfo>;
  removeImage(image: string): Promise<void>;
  deploy(id: string, request: DeployRequest, onProgress: Progress): Promise<void>;
  start(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  restart(id: string): Promise<void>;
  /** Removes containers and networks; volumes stay. */
  remove(id: string): Promise<void>;
  /** Tar archive of a volume; the first entry is the folder `data/` with its owner and mode. */
  exportVolume(id: string, volume: string, generation: number, image: string): Promise<Readable>;
  /** Fills a volume that must not exist yet. */
  importVolume(id: string, volume: string, generation: number, image: string, tar: Readable): Promise<void>;
  /** Deletes the application's volumes except the given Docker names. */
  removeVolumes(id: string, keep: string[]): Promise<void>;
  /** The newest `tail` lines per service, then new ones until aborted. */
  followLogs(id: string, tail: number, onLine: (line: EngineLogLine) => void, signal: AbortSignal): Promise<void>;
  stats(id: string): Promise<EngineStats | null>;
}

export const APPLICATION_ID = /^[a-f0-9]{12}$/;
export function assertId(id: string) {
  if (!APPLICATION_ID.test(id)) throw new EngineError("bad_request", "Invalid application id");
}

export const LABEL = {
  application: "site.vctr.craftpanel.application",
  instance: "site.vctr.craftpanel.instance",
  volume: "site.vctr.craftpanel.volume",
  helper: "site.vctr.craftpanel.helper",
} as const;

export const projectName = (id: string) => `craftpanel-${id}`;
export const volumeName = (id: string, volume: string, generation: number) => `craftpanel-${id}-${volume}-${generation}`;
