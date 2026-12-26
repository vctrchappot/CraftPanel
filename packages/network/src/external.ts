/**
 * Independent status services that ask for a server from the internet, where players are.
 *
 * Every installation asks from its own address, so installations never share a rate limit. Per service the checker
 * spaces its requests, keeps an answer for as long as the service itself would repeat it, joins simultaneous checks of
 * one address and stays away for as long as a service says when it refuses.
 */
export type ExternalServiceId = "mcstatus" | "mcsrvstat";

export interface ExternalAnswer {
  online: boolean;
  /** When the service asked the server; it may be repeating an earlier answer. */
  checkedAt: number;
  /** From when on it asks again. */
  expiresAt: number;
  version: string | null;
  motd: string | null;
  players: { online: number; max: number } | null;
}

interface Service {
  name: string;
  api: (address: string) => string;
  page: (address: string) => string;
  /** Throws when the answer isn't one. */
  read: (d: any, now: number) => ExternalAnswer;
}

const text = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const players = (p: any) => {
  const online = count(p?.online), max = count(p?.max);
  return online === null || max === null ? null : { online, max };
};
/** A time the service gave, kept within reason so that a wrong clock can't block checks or make them endless. */
const time = (v: unknown, fallback: number, min: number, max: number) => Math.min(max, Math.max(min, typeof v === "number" && Number.isFinite(v) ? v : fallback));

function answer(d: any, now: number, asked: unknown, expires: unknown, ttl: number, version: unknown, motd: unknown): ExternalAnswer {
  if (typeof d?.online !== "boolean") throw new Error("not a status");
  return {
    online: d.online,
    checkedAt: time(asked, now, now - 15 * 60_000, now),
    expiresAt: time(expires, now + ttl, now + 5_000, now + ttl),
    version: text(version),
    motd: text(motd, 400),
    players: players(d.players),
  };
}

export const EXTERNAL_SERVICES: Record<ExternalServiceId, Service> = {
  // Keeps answers for a minute; 5 requests a second per client.
  mcstatus: {
    name: "mcstatus.io",
    api: (a) => `https://api.mcstatus.io/v2/status/java/${encodeURIComponent(a)}`,
    page: (a) => `https://mcstatus.io/status/java/${encodeURIComponent(a)}`,
    read: (d, now) => answer(d, now, d?.retrieved_at, d?.expires_at, 60_000, d?.version?.name_clean, d?.motd?.clean),
  },
  // Keeps answers for five minutes; wants a descriptive User-Agent.
  mcsrvstat: {
    name: "mcsrvstat.us",
    api: (a) => `https://api.mcsrvstat.us/3/${encodeURIComponent(a)}`,
    page: (a) => `https://mcsrvstat.us/java/${encodeURIComponent(a)}`,
    read: (d, now) => answer(d, now, d?.debug?.cachetime * 1000, d?.debug?.cacheexpire * 1000, 5 * 60_000, d?.version, Array.isArray(d?.motd?.clean) ? d.motd.clean.join("\n") : null),
  },
};

const SPACING_MS = 300;
const TIMEOUT_MS = 15_000;
const MAX_ANSWER = 1024 * 1024;
const MAX_KEPT = 500;

export class ExternalChecker {
  private kept = new Map<string, { until: number; answer: Promise<ExternalAnswer> }>();
  private next: Partial<Record<ExternalServiceId, number>> = {};
  private refused: Partial<Record<ExternalServiceId, number>> = {};

  constructor(private opts: { userAgent: string; fetch?: typeof fetch; spacingMs?: number; now?: () => number }) {}

  private now = () => (this.opts.now ?? Date.now)();

  /** Rejects when the service can't be asked or gives no usable answer. */
  ask(id: ExternalServiceId, address: string): Promise<ExternalAnswer> {
    const key = `${id} ${address.toLowerCase()}`;
    const known = this.kept.get(key);
    if (known && known.until > this.now()) return known.answer;
    if ((this.refused[id] ?? 0) > this.now()) return Promise.reject(new Error("the service asked for a pause"));
    for (const [k, v] of this.kept) if (v.until <= this.now() || this.kept.size >= MAX_KEPT) this.kept.delete(k);
    const entry = { until: Infinity, answer: this.request(id, address) };
    this.kept.set(key, entry);
    entry.answer.then(
      (a) => (entry.until = a.expiresAt),
      () => this.kept.get(key) === entry && this.kept.delete(key),
    );
    return entry.answer;
  }

  private async request(id: ExternalServiceId, address: string): Promise<ExternalAnswer> {
    const at = Math.max(this.now(), this.next[id] ?? 0);
    this.next[id] = at + (this.opts.spacingMs ?? SPACING_MS);
    if (at > this.now()) await new Promise((r) => setTimeout(r, at - this.now()));
    const service = EXTERNAL_SERVICES[id];
    const res = await (this.opts.fetch ?? fetch)(service.api(address), {
      headers: { accept: "application/json", "user-agent": this.opts.userAgent },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 429 || res.status === 403 || res.status === 503) {
      const seconds = Number(res.headers.get("retry-after"));
      this.refused[id] = this.now() + Math.min(3600, Math.max(60, Number.isFinite(seconds) ? seconds : 0, res.status === 403 ? 900 : 0)) * 1000;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`HTTP ${res.status}`);
    }
    if (Number(res.headers.get("content-length")) > MAX_ANSWER) throw new Error("answer too large");
    return service.read(await res.json(), this.now());
  }
}
