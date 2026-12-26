import path from "node:path";
import { AppError } from "@craftpanel/shared";

/**
 * Files in a server's folder that CraftPanel writes for itself (`.craftpanel…`), and the forwarding secret it hands to
 * a proxy. They are left out of the file manager and out of the assistant's reach. What CraftPanel decides by is in
 * its database, never in these files: the server and its plugins can change them.
 */
export function isManagedFile(rel: string): boolean {
  const top = path.posix.normalize(rel.replace(/\\/g, "/")).replace(/^(\.?\/)+/, "").split("/")[0].toLowerCase();
  return top.startsWith(".craftpanel") || top.startsWith("forwarding.secret");
}

export function guardManaged(rel: string): void {
  if (isManagedFile(rel)) throw new AppError(403, "forbidden", "This file is managed by CraftPanel");
}
