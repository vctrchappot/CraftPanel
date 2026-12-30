import { WorkloadError, type WorkloadErrorKind } from "../errors";
import { HttpClient, parseJson, platformUrl, retryAfter, type HttpAnswer } from "../http";
import type { ConnectionSettings } from "../provider";
import { violation } from "../schema";
import { BASE_PATH, OPERATIONS, SCHEMAS, type Answers, type Error as ErrorBody, type OperationId, type Requests } from "./contract.gen";

export interface CallOptions<K extends OperationId> {
  params?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  body?: Requests[K];
  /** `revision` that the change is based on. */
  ifMatch?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const BY_CODE: Record<string, WorkloadErrorKind> = {
  invalid_request: "invalid", confirmation_required: "invalid", unauthorized: "unauthenticated", not_found: "not_found",
  service_api_disabled: "denied", account_disabled: "denied", network_denied: "denied", scope_denied: "denied", access_denied: "denied", blueprint_not_approved: "denied",
  quota_exceeded: "quota", no_capacity: "quota", node_offline: "unavailable", node_error: "unavailable", node_timeout: "unavailable", internal_error: "unavailable", rate_limited: "rate_limited",
  node_not_ready: "unsupported", refused_by_node: "failed",
  already_exists: "conflict", busy: "busy", not_running: "conflict", no_change: "conflict", not_an_update: "conflict", registry_conflict: "conflict", conflict: "conflict", revision_mismatch: "conflict",
};
/** What a code nobody here knows yet means: what its status does. */
const BY_STATUS = (s: number): WorkloadErrorKind => (s === 400 ? "invalid" : s === 401 ? "unauthenticated" : s === 403 ? "denied" : s === 404 ? "not_found" : s === 429 ? "rate_limited" : s >= 500 ? "unavailable" : "conflict");
const HINT: Record<string, string> = {
  service_api_disabled: "An administrator of Orbit turns on the Service API.",
  account_disabled: "An administrator of Orbit has to enable the service account again.",
  network_denied: "An administrator of Orbit has to allow this computer's address for the service account.",
  scope_denied: "An administrator of Orbit has to give the service account this scope.",
  access_denied: "An access rule of Orbit forbids this node.",
  quota_exceeded: "Choose lower limits, remove something, or ask an administrator of Orbit for more.",
  no_capacity: "Choose another node or lower limits.",
  node_offline: "Try again when the node is back online.",
  node_not_ready: "The owner of the node has to set up or allow this there.",
  busy: "Wait until the other change is finished.",
  revision_mismatch: "It was changed in the meantime. Look at it, then try again.",
};

/** An error answer of Orbit; `code` for the adapter's own decisions. */
export class OrbitError extends WorkloadError {
  constructor(readonly code: string, readonly status: number, message: string, retryAfterMs?: number, requestId?: string) {
    super(BY_CODE[code] ?? BY_STATUS(status), message, { ...(HINT[code] ? { hint: HINT[code] } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), ...(requestId ? { requestId } : {}) });
  }
}

/** Speaks the vendored contract: only its operations, requests that follow it, answers that are checked with it. */
export class OrbitClient {
  private readonly http: HttpClient;

  constructor(settings: ConnectionSettings) {
    const url = platformUrl(settings.url);
    // People enter the address of their Orbit; the API has a fixed place there.
    if (!url.pathname.endsWith(BASE_PATH)) url.pathname = `${url.pathname.replace(/\/$/, "")}${BASE_PATH}`;
    this.http = new HttpClient(url.href, { ca: settings.ca, headers: { authorization: `Bearer ${settings.credential}` } });
  }

  async call<K extends OperationId>(id: K, o: CallOptions<K> = {}): Promise<Answers[K]> {
    const op = OPERATIONS[id];
    const path = op.path.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(o.params![name]!));
    const query = new URLSearchParams(Object.entries(o.query ?? {}).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)] as [string, string]])));
    if (op.request) {
      const wrong = violation(o.body, op.request, SCHEMAS, true);
      if (wrong) throw new WorkloadError("invalid", `Orbit can't take this: ${wrong}`);
    }
    const answer = await this.http.send({
      method: op.method, path: `${path}${query.size ? `?${query}` : ""}`, body: o.body,
      ...(o.ifMatch === undefined ? {} : { headers: { "if-match": String(o.ifMatch) } }), ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
    });
    if (answer.status < 200 || answer.status >= 300) throw this.error(answer);
    const schema = op.responses[String(answer.status)];
    if (!schema) return null as Answers[K];
    const body = parseJson(answer);
    const wrong = violation(body, schema, SCHEMAS, false);
    if (wrong) throw new WorkloadError("unavailable", `Orbit's answer doesn't follow its contract: ${wrong}`, { hint: "Update CraftPanel and Orbit." });
    return body as Answers[K];
  }

  private error(a: HttpAnswer): WorkloadError {
    let body: unknown;
    try { body = JSON.parse(a.body.toString("utf8")); } catch { body = null; }
    if (violation(body, SCHEMAS.Error!, SCHEMAS, false)) {
      // Not from Orbit's Service API: an older Orbit, a proxy or something else entirely.
      if (a.status === 404) return new WorkloadError("unsupported", "No Orbit Service API answers at this address", { hint: "Check the address, and that this Orbit is new enough to have the Service API." });
      return new WorkloadError(BY_STATUS(a.status), `The address answered with status ${a.status}`, { hint: "Check that it belongs to Orbit itself, not to a sign-in page in front of it." });
    }
    const { code, message, request_id } = (body as ErrorBody).error;
    return new OrbitError(code, a.status, message.slice(0, 500), retryAfter(a.headers), request_id);
  }
}
