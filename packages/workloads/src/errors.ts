/**
 * What went wrong at a workload platform, in words every provider can be translated to. The API and the dashboard only
 * know these, never a provider's own codes.
 */
export type WorkloadErrorKind =
  /** Not reachable, timed out or answered nonsense: the state is unknown, trying again may help. */
  | "unavailable"
  /** The credential is wrong, expired or revoked. */
  | "unauthenticated"
  /** The credential is fine but may not do this. */
  | "denied"
  | "not_found"
  /** Somebody or something else changed it. */
  | "conflict"
  /** Another change is under way. */
  | "busy"
  /** The platform refuses the request itself. */
  | "invalid"
  | "quota"
  | "rate_limited"
  /** This platform, version or node can't do it. */
  | "unsupported"
  /** It was accepted, and then didn't work. */
  | "failed";

const RETRYABLE: ReadonlySet<WorkloadErrorKind> = new Set(["unavailable", "busy", "rate_limited"]);

export class WorkloadError extends Error {
  readonly hint: string | undefined;
  /** How long the platform asks to wait. */
  readonly retryAfterMs: number | undefined;
  /** The platform's own id of the request, to find it in its log. */
  readonly requestId: string | undefined;

  constructor(readonly kind: WorkloadErrorKind, message: string, o: { hint?: string; retryAfterMs?: number; requestId?: string; cause?: unknown } = {}) {
    super(message, o.cause === undefined ? undefined : { cause: o.cause });
    this.name = "WorkloadError";
    this.hint = o.hint;
    this.retryAfterMs = o.retryAfterMs;
    this.requestId = o.requestId;
  }

  /** Whether the same request may succeed later without anybody changing something. */
  get retryable(): boolean { return RETRYABLE.has(this.kind); }
}
