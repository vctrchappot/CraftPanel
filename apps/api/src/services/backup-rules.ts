/** Top-level entries never archived nor replaced on restore (re-downloadable or transient). */
const EXCLUDED_TOP = new Set(["cache", "libraries", "versions", "logs", "crash-reports", "bundler", ".craftpanel"]);

/** Whether a path inside a server directory stays out of backups and is left alone by a restore. */
export function isBackupExcluded(rel: string): boolean {
  const top = rel.split("/")[0];
  if (EXCLUDED_TOP.has(top)) return true;
  if (!rel.includes("/") && /\.jar$/i.test(rel)) return true;
  if (/(^|\/)session\.lock$/.test(rel)) return true;
  if (/\.(tmp|download|partial)$/.test(rel)) return true;
  return false;
}
