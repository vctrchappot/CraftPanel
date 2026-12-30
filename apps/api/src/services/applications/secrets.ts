import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

export const APPLICATIONS_KEY = "applications.key";

/**
 * Encrypts the applications' values and registry sign-ins in the database (AES-256-GCM). The key is a file of its own,
 * so a copy of the database alone, such as an unencrypted CraftPanel backup, doesn't reveal them. Each value is bound
 * to its place (`context`), so entries can't be swapped.
 */
export class SecretBox {
  private key: Promise<Buffer> | null = null;
  readonly file: string;

  constructor(private root: string) { this.file = path.join(root, APPLICATIONS_KEY); }

  private load(): Promise<Buffer> {
    const loaded = (this.key ??= (async () => {
      // A restored CraftPanel backup brings the key its values were encrypted with.
      const imported = path.join(this.root, "import", APPLICATIONS_KEY);
      if (await fsp.access(imported).then(() => true, () => false)) await fsp.rename(imported, this.file);
      let text = await fsp.readFile(this.file, "utf8").catch((err: NodeJS.ErrnoException) => { if (err.code === "ENOENT") return null; throw err; });
      if (text === null) await fsp.writeFile(this.file, (text = crypto.randomBytes(32).toString("hex")) + "\n", { mode: 0o600, flag: "wx" });
      const key = Buffer.from(text.trim(), "hex");
      if (key.length !== 32) throw new Error(`${this.file} is damaged; restore it from a backup`);
      return key;
    })());
    loaded.catch(() => { this.key = null; });
    return loaded;
  }

  /** After a restored backup brought another key. */
  reset() { this.key = null; }

  async seal(value: string, context: string): Promise<string> {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", await this.load(), iv);
    cipher.setAAD(Buffer.from(context));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return `v1.${Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64")}`;
  }

  /** The value, or null when it was encrypted with another key. */
  async open(sealed: string, context: string): Promise<string | null> {
    const key = await this.load();
    try {
      const raw = Buffer.from(sealed.replace(/^v1\./, ""), "base64");
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    } catch { return null; }
  }
}
