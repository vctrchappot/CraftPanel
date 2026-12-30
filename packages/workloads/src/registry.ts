import crypto from "node:crypto";
import { parseImage, pinnedImage, type ImageInfo } from "@craftpanel/shared";
import { WorkloadError } from "./errors";
import type { ResolvedImage } from "./provider";

export interface RegistryLogin { username: string; password: string }

const INDEX = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const MANIFEST = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
const MAX = 4 * 1024 * 1024;

interface Manifest { mediaType?: string; manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[]; config?: { digest: string }; layers?: { size: number }[] }
interface ImageConfig { config?: { User?: string; ExposedPorts?: Record<string, unknown>; Volumes?: Record<string, unknown>; Env?: string[] } }

const sha256 = (b: Buffer) => `sha256:${crypto.createHash("sha256").update(b).digest("hex")}`;
const noImage = (image: string, hint = "Check the name and the tag. Private images need a sign-in under Settings → Applications.") => new WorkloadError("invalid", `${image} was not found, or it is private`, { hint });

/**
 * Asks registries about images, without downloading any: platforms want them pinned, and this computer may have no
 * Docker that could look a tag up. Only HTTPS, only reading.
 */
export class RegistryClient {
  constructor(private fetcher: typeof fetch = fetch) {}

  private async read(res: Response): Promise<Buffer> {
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const d of res.body ?? []) { size += d.length; if (size > MAX) throw new WorkloadError("unavailable", "The registry's answer is too large"); parts.push(d); }
    return Buffer.concat(parts);
  }

  private async request(url: string, headers: Record<string, string>, redirect: "manual" | "error" | "follow"): Promise<Response> {
    try { return await this.fetcher(url, { headers, redirect, signal: AbortSignal.timeout(20_000) }); }
    catch (err) { throw new WorkloadError("unavailable", `The registry ${new URL(url).host} can't be reached`, { cause: err }); }
  }

  /** Follows the registry's own directions to a token (Docker Registry HTTP API V2, token authentication). */
  private async token(challenge: string, repository: string, login: RegistryLogin | null): Promise<string | null> {
    const basic = login && `Basic ${Buffer.from(`${login.username}:${login.password}`).toString("base64")}`;
    if (/^basic/i.test(challenge)) return basic;
    const field = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(challenge)?.[1];
    const realm = field("realm");
    if (!/^bearer/i.test(challenge) || !realm?.startsWith("https://")) return null;
    const url = new URL(realm);
    const service = field("service");
    if (service) url.searchParams.set("service", service);
    url.searchParams.set("scope", `repository:${repository}:pull`);
    const res = await this.request(url.href, basic ? { authorization: basic } : {}, "error");
    if (!res.ok) return null;
    const body = JSON.parse((await this.read(res)).toString("utf8")) as { token?: string; access_token?: string };
    const token = body.token ?? body.access_token;
    return token ? `Bearer ${token}` : null;
  }

  async inspect(image: string, login: RegistryLogin | null): Promise<ImageInfo & ResolvedImage> {
    const { registry, repository, tag, digest: wanted } = parseImage(image);
    const base = `https://${registry === "docker.io" ? "registry-1.docker.io" : registry}/v2/${repository}`;
    let auth: string | null = null;
    const get = async (path: string, accept: string[]) => {
      const headers = () => ({ accept: accept.join(", "), ...(auth ? { authorization: auth } : {}) });
      let res = await this.request(`${base}${path}`, headers(), "manual");
      if (res.status === 401 && !auth) {
        auth = await this.token(res.headers.get("www-authenticate") ?? "", repository, login);
        if (!auth) throw noImage(image);
        res = await this.request(`${base}${path}`, headers(), "manual");
      }
      // Blobs usually live elsewhere. That place gets no credential.
      const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (to) {
        const next = new URL(to, `${base}${path}`);
        if (next.protocol !== "https:") throw new WorkloadError("unavailable", "The registry redirects to an unencrypted address");
        res = await this.request(next.href, {}, "follow");
      }
      if (res.status === 429) throw new WorkloadError("rate_limited", `The registry ${registry} asks to wait`, { hint: "Try again later, or add a sign-in for it under Settings → Applications." });
      if ([401, 403, 404].includes(res.status)) throw noImage(image);
      if (!res.ok) throw new WorkloadError("unavailable", `The registry ${registry} answered with status ${res.status}`);
      return this.read(res);
    };
    const verified = async (path: string, digest: string | null, accept: string[]) => {
      const data = await get(path, accept);
      if (digest && sha256(data) !== digest) throw new WorkloadError("failed", `The registry's answer for ${image} doesn't match its checksum`);
      return data;
    };
    const top = await verified(`/manifests/${wanted ?? tag}`, wanted, [...INDEX, ...MANIFEST]);
    const digest = sha256(top);
    try {
      let manifest = JSON.parse(top.toString("utf8")) as Manifest;
      if (manifest.manifests) {
        const linux = manifest.manifests.filter((m) => m.platform?.os === "linux");
        const one = linux.find((m) => m.platform?.architecture === "amd64") ?? linux.find((m) => m.platform?.architecture === "arm64") ?? linux[0];
        if (!one) throw noImage(image, "It has no version for Linux.");
        manifest = JSON.parse((await verified(`/manifests/${one.digest}`, one.digest, MANIFEST)).toString("utf8")) as Manifest;
      }
      if (!manifest.config) throw noImage(image, "It isn't a container image.");
      const { config = {} } = JSON.parse((await verified(`/blobs/${manifest.config.digest}`, manifest.config.digest, ["*/*"])).toString("utf8")) as ImageConfig;
      return {
        image, digest, pinned: pinnedImage(image, digest), user: config.User || null,
        ports: Object.keys(config.ExposedPorts ?? {}).flatMap((p) => { const m = /^(\d{1,5})(?:\/(tcp|udp))?$/.exec(p); return m ? [{ container: Number(m[1]), protocol: (m[2] ?? "tcp") as "tcp" | "udp" }] : []; }),
        volumes: Object.keys(config.Volumes ?? {}),
        env: Object.fromEntries((config.Env ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])),
        size: (manifest.layers ?? []).reduce((n, l) => n + l.size, 0),
      };
    } catch (err) {
      if (err instanceof WorkloadError) throw err;
      throw new WorkloadError("unavailable", `The registry's answer for ${image} can't be read`, { cause: err });
    }
  }
}
