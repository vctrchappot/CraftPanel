import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { RegistryClient } from "../src/index";

const sha = (s: string) => `sha256:${crypto.createHash("sha256").update(s).digest("hex")}`;
const config = JSON.stringify({ config: { User: "999", ExposedPorts: { "5432/tcp": {}, "9/udp": {} }, Volumes: { "/data": {} }, Env: ["A=b=c"] } });
const manifest = JSON.stringify({ config: { digest: sha(config) }, layers: [{ size: 5 }, { size: 7 }] });
const index = JSON.stringify({ manifests: [{ digest: sha("arm"), platform: { os: "linux", architecture: "arm64" } }, { digest: sha(manifest), platform: { os: "linux", architecture: "amd64" } }] });

/** A private registry whose blobs live elsewhere. */
function registry(o: { tamper?: boolean; login?: string } = {}) {
  const seen: { url: string; auth: string | null }[] = [];
  const fake = (async (input: string, init: RequestInit) => {
    const auth = (init.headers as Record<string, string>).authorization ?? null;
    seen.push({ url: input, auth });
    const url = new URL(input);
    if (url.host === "auth.example.com") return auth === (o.login ?? null) ? Response.json({ token: "tok" }) : new Response(null, { status: 401 });
    if (url.host === "cdn.example.com") return new Response(o.tamper ? `${config} ` : config);
    if (auth !== "Bearer tok") return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.example.com/token",service="r"' } });
    if (url.pathname.endsWith("/manifests/1")) return new Response(index);
    if (url.pathname.endsWith(`/manifests/${sha(manifest)}`)) return new Response(manifest);
    if (url.pathname.endsWith(`/blobs/${sha(config)}`)) return new Response(null, { status: 307, headers: { location: "https://cdn.example.com/x" } });
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return { client: new RegistryClient(fake), seen };
}

describe("looking up an image", () => {
  it("pins the index and reads the description, without giving the token to the place of the blobs", async () => {
    const basic = `Basic ${Buffer.from("me:pat").toString("base64")}`;
    const { client, seen } = registry({ login: basic });
    expect(await client.inspect("reg.example.com/team/app:1", { username: "me", password: "pat" })).toEqual({
      image: "reg.example.com/team/app:1", digest: sha(index), pinned: `reg.example.com/team/app@${sha(index)}`, user: "999", ports: [{ container: 5432, protocol: "tcp" }, { container: 9, protocol: "udp" }], volumes: ["/data"], env: { A: "b=c" }, size: 12,
    });
    expect(seen.find((s) => s.url.startsWith("https://auth."))).toMatchObject({ auth: basic, url: expect.stringContaining("scope=repository%3Ateam%2Fapp%3Apull") });
    expect(seen.find((s) => s.url.startsWith("https://cdn."))!.auth).toBeNull();
  });
  it("says so when an image is missing or private, and refuses what doesn't match its checksum", async () => {
    await expect(registry().client.inspect("reg.example.com/team/app:2", null)).rejects.toMatchObject({ kind: "invalid", message: expect.stringMatching(/not found/) });
    await expect(registry({ login: "Basic x" }).client.inspect("reg.example.com/team/app:1", null)).rejects.toMatchObject({ kind: "invalid" });
    await expect(registry({ tamper: true }).client.inspect("reg.example.com/team/app:1", null)).rejects.toMatchObject({ message: expect.stringMatching(/checksum/) });
  });
});
