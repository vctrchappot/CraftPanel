# Authenticated remote agents and multiple hosts

Design specification for managing Minecraft servers across multiple machines from one CraftPanel dashboard.

**Status:** Phases A–E implemented for Linux hosts (schema, `HostClient`, protocol, Ed25519 pairing, `HostHub`, `RemoteRuntimeAgent`, standalone `apps/api/dist/agent.js`, signed HTTP transfers, remote backups/installs, job tracking, **Settings → Hosts** UI, host picker and Host columns, `install.sh --agent`, user docs). Server lifecycle, console, files, `server.properties`, icon, backups, schedules and rules are routed to the server's host ([Routing](#routing-a-server-to-its-host)); the rest of the server pages still need local files and answer `501 remote_unsupported`. Open: `install.ps1 -Agent` (Windows), a Chromium UI audit, remote players/worlds/plugins/maps/proxy, and a Windows or macOS agent in a real test. See [ROADMAP.md](../ROADMAP.md) and [runtime.md](runtime.md).

## Goals and constraints

- **Zero impact on single-host installs.** Local mode (`hostId = "local"`) stays the default with no new network listener, unchanged local IPC (`RuntimeClient` over Unix socket or Windows named pipe), and unchanged `runtime.js` fingerprint rules.
- **No native add-ons.** Use only Node.js built-ins (`node:crypto`, `node:https`/`node:tls`, `node:net`, `node:fs`, `node:sqlite`) and existing workspace dependencies.
- **Works behind NAT/CGNAT.** Home PCs, Raspberry Pis, and LAN boxes rarely have public ports. Remote agents dial **out** to the Control API over TLS (`wss://<panel>/api/agent/ws`).
- **Keep OS isolation untouched on every host.** Each remote host still runs the existing `RuntimeService` with no TCP listener, per-server OS isolation (Linux game accounts / Windows restricted tokens), and cgroup v2 / job-object limits.
- **Honest failure semantics.** Reuse CraftPanel's existing epoch + session + monotonic sequence + deadline model from [runtime.md](runtime.md). Never silently queue or retry mutations across disconnects.

## Topology

```
Browser ──HTTPS/WS──▶ Control API (dashboard host)
                          │
                          ├── SQLite (hosts, servers, host_metric_buckets, jobs, …)
                          ├── LocalHostClient ──local IPC──▶ Local RuntimeService ──▶ Java
                          │
                          └── Agent Hub (wss://<panel>/api/agent/ws + /api/agent/transfers/:id)
                                  ▲
                                  │ outbound TLS (Ed25519 challenge-response)
                                  │
                              Remote Agent (apps/api/dist/agent.js)
                                  ├── ServerSandbox, JavaManager, Providers, Backups, SleepListener
                                  ├── Host telemetry (detectHost, CPU/RAM/disk every 15 s)
                                  └── RuntimeClient ──local IPC──▶ Remote RuntimeService ──▶ Java
```

Keeping `craftpanel-agent` as a **separate process** in front of the remote host's `RuntimeService` gives three major benefits:

1. **Unchanged runtime fingerprint.** `apps/api/src/runtime.ts` stays minimal and isolated (guarded by `apps/api/test/runtime-bundle.test.ts`). Updating the agent or dashboard never interrupts running Minecraft servers on remote hosts.
2. **Existing isolation stays valid.** On Linux and Windows, the remote `RuntimeService` already owns game accounts, restricted tokens, cgroups, and job objects without touching HTTP, ZIPs, or downloads.
3. **Host-local disk work stays local.** `ServerSandbox`, Modrinth/Hangar/Mojang downloads, Java installation, `server.properties` editing, backup zipping/restoring, and `SleepListener` bind directly where the server's files and port live.

## Pairing, identity, and transport security

### Transport
- Non-loopback agents require **TLS** (`https://` / `wss://`). Plain `http://` / `ws://` is rejected unless connecting to loopback in development/testing.
- For LAN or self-signed setups without a public CA certificate, the pairing token/config may include an optional **SPKI SHA-256 pin** (`certSha256`) so the agent verifies the exact panel certificate without disabling TLS verification.

### One-time pairing flow
Mirrors the `setup-token.txt` pattern already used for first-run owner creation:

1. An owner calls `POST /api/hosts` (name, optional notes) in **Settings → Hosts**.
2. The Control API creates a `hosts` row (`status = "pending"`) and generates a single-use, 15-minute pairing token (only its SHA-256 hash is stored).
3. On the target machine, the operator runs:
   ```bash
   craftpanel-agent pair --url https://panel.example --token <token> [--pin <spki-sha256>]
   ```
   (or via `deploy/install.sh --agent` / `deploy/install.ps1 -Agent`).
4. The agent generates an **Ed25519 keypair** (`node:crypto`) and saves `<dataDir>/agent/identity.json` with mode `0600`.
5. The agent sends `POST /api/agent/pair` containing the pairing token, public key (PEM/DER base64), `agentVersion`, `runtimeProtocol`, and initial `detectHost()` summary.
6. The Control API checks the token hash in constant time, verifies expiry and `pending` state, stores `publicKey` + `keyFingerprint`, clears the pairing token, and marks the host `paired` (`offline` until the socket connects).

### Connection handshake (challenge-response)
Every WebSocket connection to `/api/agent/ws` authenticates without sending a static bearer secret:

1. Server sends `challenge`:
   - `protocol`: `AGENT_PROTOCOL` (independent of dashboard version, initially `1`)
   - `panelEpoch`: random UUID generated per Control API boot
   - `nonce`: 32 random bytes (base64url)
   - `serverTime`: Unix ms
2. Agent signs the domain-separated payload:
   ```
   craftpanel-agent-auth-v1\n<protocol>\n<hostId>\n<nonce>\n<panelEpoch>
   ```
   with its Ed25519 private key and replies with `hello`:
   - `hostId`, `protocol`, `signature`
   - `agentVersion`, `runtimeProtocol`, `runtimeBuild`, `runtimeConnected`
   - `hostInfo` (`arch`, `cpus`, `cpuModel`, `memoryBytes`, `physicalMemoryBytes`, `memoryLimited`, `board`)
   - `isolation`, `limits` (from the remote host's `RuntimeService`)
   - `capabilities` (e.g. `["runtime", "fs", "install", "backups", "sleep", "telemetry"]`)
3. Server looks up `hosts` by `hostId`, rejects `revoked`/`pending`/disabled hosts, verifies the Ed25519 signature against `publicKey`, and replies with `ready`:
   - `session`: random UUID for this connection
   - `panelEpoch`
   - `maxFrameBytes`: `4194304` (4 MiB JSON control frames)
   - `heartbeatMs`: `10000`
4. Immediately after `ready`, the agent sends:
   - full snapshots for every server it manages (same `RuntimeSnapshot` shape as `packages/server-runtime/src/protocol.ts`, including bounded console history up to 2,000 lines / 512 KiB per server),
   - current status of any local jobs (`install`, `backup`, `restore`),
   - latest `HostMetrics` sample.

### Revocation and key rotation
- `POST /api/hosts/:id/revoke` sets `status = "revoked"`, clears the stored public key, and immediately destroys any active agent socket for that host.
- Re-pairing requires generating a new one-time pairing token.
- Rotating keys on a live agent can later be done over an authenticated session (`rotateKey`), committed only after the panel verifies a signature from the new key.

### Wire envelope and backpressure
Reuses the safety rules of `packages/server-runtime/src/protocol.ts`:
- Control messages are bounded JSON frames (`<= 4 MiB`); slow agents or panels are disconnected instead of growing unbounded buffers.
- Every RPC call carries `session`, monotonically increasing `seq` (rejected if out of order), `requestId`, and `deadline` (expired commands are rejected unexecuted).
- Agent → panel streams: `runtime.event`, `runtime.snapshot`, `host.metrics`, `job.progress`, `sleep.wake`.
- Panel → agent RPCs are namespaced by capability (`runtime.*`, `fs.*`, `install.*`, `backup.*`, `network.*`, `sleep.*`, `host.*`).
- Diagnostics follow `runtimeReporter` rules: never log tokens, private keys, console commands, or raw exception messages.

## Moving local host operations behind `HostClient`

Based on the modules in `apps/api/src/` that currently touch the local disk or OS directly (`routes/files.ts`, `routes/servers.ts`, `routes/system.ts`, `services/servers.ts`, `services/backups.ts`, `services/game.ts`, `services/monitoring.ts`, `services/proxy.ts`, `services/rules.ts`, `services/software-switch.ts`, `services/runtime-access.ts`, `services/app-backup.ts`, `services/assistant/tools.ts`):

- **`RuntimeAgent` stays focused on process ownership** (`LocalAgent`, `RuntimeClient`, and a new `RemoteRuntimeAgent` proxying `runtime.*` RPCs over the agent socket).
- **New `HostClient` interface** represents everything bound to one machine:
  | Capability | Local implementation | Remote implementation |
  | --- | --- | --- |
  | `runtime` | `LocalAgent` / `RuntimeClient` | `RemoteRuntimeAgent` over WS |
  | `fs` | `ServerSandbox` on local disk | `fs.*` RPCs executed by `ServerSandbox` on the agent (server-ID scoped, never arbitrary paths) |
  | `install` | `JavaManager`, `ServerProvider`, `modpacks`, `software-switch`, `game` (plugins/mods/worlds), `info-pack`, `server-icon`, `proxy` config | `install.*` / `game.*` RPCs executed on the agent with `job.progress` events |
  | `backups` | `BackupService` on local disk | `backup.*` RPCs executed on the agent (`save-off` → `save-all flush` → zip → `save-on` locally) |
  | `network` | `isPortAvailable`, `lanAddresses`, `SleepListener` | `network.*` / `sleep.*` RPCs executed on the agent |
  | `telemetry` | `detectHost()`, `freeDiskSpace()`, local 15 s sampler | `hostInfo` in handshake + `host.metrics` stream every 15 s |

- **`HostRegistry`** maps `hostId` → `HostClient`. It always contains `"local"` and registers each connected remote host. Services resolve `hosts.forServer(row)` instead of assuming local disk or `ctx.agent`.

### Large file transfers (uploads, downloads, backups, world imports)
Large binary payloads must not flow through JSON WebSocket frames or be buffered in memory:
- Add **short-lived, single-use signed HTTP transfer endpoints** on the Control API:
  - `POST /api/agent/transfers/:id` (agent uploads a backup/export/download stream to the browser response or staging file)
  - `GET /api/agent/transfers/:id` (agent streams a browser-uploaded world zip, modpack `.mrpack`, or uploaded file directly to its sandbox/staging dir)
- Each transfer carries a random capability token, exact direction (`upload` | `download`), `hostId`, `maxBytes`, optional expected `sha256`, and a short TTL (e.g. 5 minutes).
- Control WS stays fast for console lines, commands, and heartbeats even during multi-GB transfers.

## Routing a server to its host

`servers.host_id` decides where everything about a server happens:

- **Runtime.** `ServerService.agent` is a `RoutingRuntimeAgent` (`apps/api/src/services/routing-agent.ts`): every call is routed by server id to the local agent or the connected host's `RemoteRuntimeAgent`, events of all hosts arrive merged, and watches are replayed when a host reconnects. Reads of a disconnected host never throw (status `unknown`, not running); mutations answer `503 host_disconnected`, and `ServerService.requireHost` checks that first.
- **Files.** `ServerService.files(row)` is the file store of a server: the local `ServerSandbox`, or a `RemoteFileStore` (`file-store.ts`) that runs `fs.*` RPCs in the agent's own sandbox by server id and moves file bodies through single-use signed transfers (staging file on the dashboard, SHA-256 checked). `ServerService.sandbox(row)` stays local-only and throws `501 remote_unsupported` for a remote server, so a code path that was never made host-aware fails loudly instead of using a path that exists only on the other machine.
- **Install, start, delete.** Java and the server software are installed by the agent (`install.ensureJava`, `install.server`, progress as `job.progress` into the same task); the start checks (port, memory, disk, jar) run against the host's hardware; the server directory is removed by `fs.destroy` (only with CraftPanel's marker).
- **Backups.** A backup of a remote server is created, verified, restored and deleted on its host; the database row's `storage_key` is `remote:<hostId>:<serverId>/<file>`, which also names where the file is when the server is gone. Downloads pull the archive through a transfer; application backups skip them.
- **Allow-list.** `routes/remote-guard.ts` lists the `/api/servers/:id/…` routes that work for a remote server (lifecycle, console, properties, files, icon, backups, rules) and answers `501 remote_unsupported` for the others; the dashboard hides the matching tabs.
- **Ports and hardware are per host:** the port uniqueness check, free-port probe, memory and disk limits use the server's host.

## Database schema changes

### New table: `hosts`
| Column | Type | Notes |
| --- | --- | --- |
| `id` | `text PK` | `"local"` for the dashboard machine; UUID/slug for remote hosts |
| `name` | `text NOT NULL` | Display name |
| `kind` | `"local" \| "remote"` | |
| `status` | `"pending" \| "online" \| "offline" \| "revoked"` | Effective connection state |
| `public_key` | `text` | Ed25519 public key (null while pending or after revoke) |
| `key_fingerprint` | `text` | SHA-256 fingerprint for UI verification |
| `pairing_token_hash` | `text` | SHA-256 of one-time pairing token (cleared on pair) |
| `pairing_expires_at` | `integer` | Expiry timestamp for pairing token |
| `agent_version` | `text` | Last reported agent version |
| `runtime_protocol` | `integer` | Last reported `RUNTIME_PROTOCOL` |
| `runtime_build` | `text` | Last reported runtime bundle hash |
| `host_info_json` | `text` | Cached `HostInfo` JSON |
| `isolation_json` | `text` | Last reported `IsolationStatus` JSON |
| `limits_json` | `text` | Last reported `LimitSupport` JSON |
| `last_seen_at` | `integer` | |
| `last_error` | `text` | Safe diagnostic reason (no secrets) |
| `enabled` | `boolean NOT NULL DEFAULT true` | |
| `created_at` | `integer NOT NULL` | |
| `updated_at` | `integer NOT NULL` | |

### Existing tables
- **`servers`**: add `host_id text NOT NULL DEFAULT 'local' REFERENCES hosts(id)`.
- **`host_metric_buckets`**: add `host_id text NOT NULL DEFAULT 'local'` to the composite primary key `(host_id, resolution, ts)`. Migration backfills existing rows to `"local"`.
- **`jobs`**: add nullable `host_id text` for filtering and disconnect handling.
- **`rules`**: no schema change needed, but `RuleService` evaluates `host-memory-history` and `host-cpu-history` against the **server's own `host_id`** in `host_metric_buckets` (not always `"local"`).
- **RBAC (`packages/shared/src/roles.ts`)**: host creation, pairing, revocation, and deletion require `app.configure` (owner-only in v1). Server permissions (`server.view`, `server.control`, `server_members`, etc.) continue to apply per server across hosts.

## Failure modes and edge cases

- **Control API restart or update:** remote agents keep their local `RuntimeService` and Minecraft servers running. Agents reconnect with exponential backoff + jitter (1 s → 30 s cap) and replay full snapshots, active jobs, and latest host metrics.
- **Remote host offline:** its `hosts` row flips to `offline`, its servers report status `unknown` (existing disconnected behavior), and mutations fail with `503 host_disconnected` and an actionable hint. Stored `metric_buckets`, `host_metric_buckets`, audit logs, and backup metadata remain readable.
- **Connection lost mid-mutation:** never retried or queued; returns `503 host_disconnected` telling the caller to verify actual state before retrying.
- **Live backup autosave safety:** if the agent loses its panel connection while `save-off` is active on a local server, the agent's local `RuntimeService` (or the agent itself when its transfer fails) sends `save-on` so worlds never remain stuck without autosave.
- **Application backups on a multi-host panel:** v1 keeps the existing scope — Control API DB (including host metadata/public keys and server records) plus local server files. Remote server worlds stay on their own hosts unless backed up there or explicitly pulled (matching the future "pull-based moves" roadmap note).
- **Velocity across hosts:** forwarding across separate machines requires reachable backend addresses instead of `127.0.0.1` and explicit per-server forwarding addresses; treat multi-host Velocity routing as a follow-up after Phase E.
- **Windows / Linux differences:** agent code reuses `RuntimeClient`, `ServerSandbox`, `detectHost`, and `freeDiskSpace` without assuming POSIX paths. `runtime-access.ts` stays local to Windows installs.

## Dashboard UX changes

- **Single-host UX stays clean.** When only the `"local"` host exists, hide host pickers and Host table columns so single-machine users see no extra clutter.
- **Settings → Hosts (owner-only):** list Local and Remote hosts with status, OS/arch/board, CPU/RAM/disk, isolation/limits state, agent/runtime versions, `Add host` pairing wizard (name → copy one-line command with expiring token and optional TLS pin), and `Rename` / `Revoke` / `Remove`.
- **Overview page:** host selector for **Host history** (15 min / 1 h / 24 h / 7 d / 30 d); **All servers at a glance** gains a Host column when more than one host exists.
- **New server wizard:** host picker when remote hosts exist; hardware-fit estimates run against the selected host's `HostInfo` and running servers.

## Phased implementation plan

Each phase ships independently, keeps CI green, and preserves single-host installs.

1. **Phase A — Schema & `HostClient` abstraction (no networking)** ✅ done (2026-12-21)
   - Drizzle migration (`0008_wealthy_ma_gnuci.sql`): `hosts` table (seeded `"local"`), `servers.host_id`, `host_metric_buckets.host_id` (rebuilt composite PK `(host_id, resolution, ts)` preserving existing rows on `"local"`), `jobs.host_id`.
   - `HostClient`, `LocalHostClient`, and `HostRegistry` (`apps/api/src/services/hosts.ts`); `MonitoringService`, `RuleService` (`host-*-history`), and `/api/system/metrics?hostId=` scoped by `hostId`.
   - Verified: workspace `typecheck`, `runtime-bundle.test.ts`, `hosts.test.ts` (including v1.3.0 → 0008 upgrade migration), and regression suite pass.

2. **Phase B — Agent protocol, pairing, and runtime control** ✅ done (2026-12-21)
   - `AGENT_PROTOCOL = 1` wire types and Ed25519 helpers in `packages/server-runtime/src/remote-protocol.ts` (zero new dependencies; `runtime-bundle.test.ts` confirms `runtime.js` stays unaffected).
   - `HostHub` (`apps/api/src/services/host-hub.ts`), `RemoteRuntimeAgent` (`apps/api/src/services/remote-agent.ts`), and routes (`apps/api/src/routes/hosts.ts`): `GET`/`POST`/`PATCH`/`DELETE /api/hosts`, `/api/hosts/:id/pairing-token`, `/api/hosts/:id/revoke`, `POST /api/agent/pair`, and `GET /api/agent/ws`.
   - Verified: `apps/api/test/remote-agents.test.ts` (owner-only RBAC, local-host protection, single-use hashed tokens, Ed25519 challenge-response, wrong sig/protocol rejection, snapshot/event replay, host metrics ingestion, multiplexed RPC, immediate `503 host_disconnected` on drop, stale socket replacement, revocation, and delete-with-servers guard).

3. **Phase C — Standalone agent binary (`apps/api/dist/agent.js`) & core host ops** ✅ done (2026-12-21)
   - Added `apps/api/src/agent.ts` (`run`, `pair`, `status` CLI → `dist/agent.js`, 107.4 KB), `RemoteAgentDaemon` (`apps/api/src/services/remote-agent-daemon.ts`), and zero-dependency TLS SPKI pinning (`apps/api/src/services/pinned-ws.ts`).
   - Serves `runtime.*`, sandboxed `fs.*` (`ServerSandbox` scoped by registered server ID inside `<dataDir>/servers/`, persisted in `agent/servers.json`), `telemetry.*` (disk checks confined to data/server dirs), `network.isPortAvailable`, and `sleep.*` (`SleepListener` forwarding `sleep.wake` to `HostHub`), plus automatic `save-on` recovery on disconnect.
   - Verified: `apps/api/test/remote-agent-daemon.test.ts` (TLS/pin enforcement, pairing + identity persistence, remote `fs.*` CRUD + traversal block, telemetry/disk confinement, real TCP `SleepListener` wake event, `save-on` recovery on disconnect). Real Paper multi-process run (`scripts/real-tests/remote-agent.mjs`) and self-signed TLS pin live handshake remain to be exercised.

4. **Phase D — Remote installs, backups, and streaming transfers** ✅ done (2026-12-21)
   - Added `AgentTransferService` (`apps/api/src/services/agent-transfers.ts`) and streaming `POST`/`GET /api/agent/transfers/:id` endpoints (SHA-256-hashed single-use tokens, direction check, byte limit, live SHA-256 check, atomic `.partial` rename, zero in-memory buffering).
   - Added `job.progress` wire messages, `JobService.recordRemoteProgress()` (with remote jobs skipped by local dashboard startup recovery), and `pinnedStreamUpload` / `pinnedStreamDownload` in `pinned-ws.ts`.
   - Added `install.*` (`javaDetect`, `javaInstall`, `server`), `backup.*` (`create` with `save-off`/`save-all flush`/`save-on`, `list`, `verify`, `restore`, `delete`), and `transfer.*` (`uploadToPanel`, `downloadFromPanel`) RPCs on `RemoteAgentDaemon` and typed helpers on `RemoteHostClient`.
   - Verified: `apps/api/test/remote-agent-transfers.test.ts` (transfer security, real zip backup/verify/stream/restore/delete, `job.progress` DB persistence, remote job surviving local `JobService.recover()`). Real remote Paper install/modpack/plugin flow remains to be exercised in Phase E.

5. **Phase E — Dashboard UI, installers, and multi-host verification** ✅ Linux done (2026-12-21), Windows installer and some pages open
   - Added owner-only **Settings → Hosts** ([hosts-settings.tsx](../../apps/web/src/components/hosts-settings.tsx)): host list with status/hardware/key-fingerprint badges, one-time pairing wizard with copyable CLI command, rename, re-pair, revoke, and remove.
   - Added Overview **Host history** host selector ([host-monitoring.tsx](../../apps/web/src/components/host-monitoring.tsx)), hidden when only `"local"` exists so single-host UX stays clean.
   - Added `deploy/craftpanel-agent.service` systemd unit template.
   - Then: server lifecycle, files, properties, icon, backups, schedules and rules wired to the host ([Routing](#routing-a-server-to-its-host)); New server wizard host picker and Host columns; `install.sh --agent`; user docs ([Multiple hosts](../../apps/site/src/content/docs/docs/administration/multiple-hosts.mdx)); `scripts/real-tests/remote-host.mjs` (real Paper on an agent installed as systemd services) and `agent-pin.mjs` (live self-signed TLS pin).
   - Open: `install.ps1 -Agent`, Chromium UI audit, players/worlds/plugins/mods/maps/Velocity/modpacks/software switch/info command on remote hosts (each needs the file or process work moved behind `HostClient`), sleeping servers on a remote host, a Windows or macOS agent in a real test.

## Confirmed design decisions

1. **Agent packaging:** `apps/api/src/agent.ts` → `apps/api/dist/agent.js` (mirroring `apps/api/src/runtime.ts`, reusing existing workspace code with no new package).
2. **Self-signed / LAN TLS:** optional SPKI certificate pinning (`certSha256`) in pairing so LAN/Pi setups work without public CA certs.
3. **Large file transfers:** short-lived single-use signed HTTP transfer endpoints (`/api/agent/transfers/:id`) instead of multiplexing binary frames over the control WebSocket.
4. **Host-level permissions:** owner-only (`app.configure`) in v1, with server access governed by existing `server_members` roles.
