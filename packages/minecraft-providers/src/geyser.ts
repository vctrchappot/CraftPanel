import crypto from "node:crypto";
import { childOf, safePath, type FileRef } from "@craftpanel/backup";
import { download, fetchJson } from "./download";

/** Modrinth ids of what lets Bedrock players join a Java server. */
export const GEYSER = "wKkoqHrH";
export const FLOODGATE_MOD = "bWrNNfkb";
export const VIAVERSION = "P1OZGk5p";
/** Geyser's port (TCP and UDP) when nothing else is chosen. */
export const BEDROCK_PORT = 19132;
/** The first build that speaks NetherNet, the only protocol Bedrock Edition connects with since 26.60. */
export const GEYSER_NETHERNET_BUILD = 1237;

/** The build number in Geyser's version names, e.g. 1357 in "2.13.0-b1357". */
export const geyserBuild = (version: string): number | null => Number(/-b(\d+)/.exec(version)?.[1]) || null;

/**
 * Floodgate for Paper and Velocity comes from GeyserMC's own download service; Modrinth only has the mods. Replaces
 * an older copy under the same name.
 */
export async function installFloodgatePlugin(plugins: FileRef, platform: "spigot" | "velocity"): Promise<{ file: string; version: string }> {
  const base = "https://download.geysermc.org/v2/projects/floodgate/versions/latest/builds/latest";
  const build = await fetchJson<{ version: string; build: number; downloads: Record<string, { name: string; sha256: string }> }>(base);
  const d = build.downloads[platform];
  if (!d || !/^[a-f0-9]{64}$/.test(d.sha256)) throw new Error("GeyserMC lists no Floodgate download for this software");
  const file = `floodgate-${platform}.jar`;
  const pluginsDir = safePath(plugins);
  await pluginsDir.dir.mkdir(pluginsDir.rel);
  const stage = childOf(pluginsDir, `.${file}.${crypto.randomUUID()}.staging`);
  try {
    // The build number instead of "latest", so the checksum belongs to the same file.
    await download({ url: `https://download.geysermc.org/v2/projects/floodgate/versions/${encodeURIComponent(build.version)}/builds/${Number(build.build)}/downloads/${platform}`, destination: stage, checksum: { algorithm: "sha256", value: d.sha256 }, maxBytes: 64 * 1024 * 1024 });
    await pluginsDir.dir.move(stage.rel, childOf(pluginsDir, file).rel, { replace: true });
  } finally {
    await pluginsDir.dir.rm(stage.rel, { force: true });
  }
  return { file, version: `${build.version} (build ${build.build})` };
}
