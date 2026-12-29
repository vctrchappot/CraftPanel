# Applications: concept

**Status: proposal (2026-12-30), nothing implemented.** Decisions that need the owner are in [section 13](#13-open-decisions). Items marked 🔬 are assumptions to prove in milestone 0 before code depends on them.

## 1. Outcome and boundaries

Someone who runs Minecraft servers with CraftPanel can also run the things around them (a database for plugins, a Discord bot, a status page, another game's server) from an OCI image, with the same care for safety, backups and updates. Whoever doesn't want that never sees it.

**Principles**

1. **Game first.** Servers stay first in navigation, overview and wording. Nothing in the server workspace changes.
2. **Off by default.** Without the switch there is no menu entry, no container service, no connection to Docker. "No Docker needed" stays true for Minecraft.
3. **Applications, not containers.** The UI has no pages for containers, images, networks or volumes. They appear only as details of one application.
4. **Relevant or absent.** A tab exists only if the application has that capability; advanced settings are folded away.
5. **Add, don't rebuild.** Minecraft code moves only where something is really shared.

**Not in the first version:** building images, Kubernetes/Swarm, several hosts, a terminal in the browser, a built-in HTTPS reverse proxy with domains, a file manager for volumes, automatic updates, per-application user roles, assistant tools, moving existing Minecraft servers into containers.

## 2. What the existing code means for this

| Finding | Consequence |
| --- | --- |
| The dashboard and runtime run without root; each game server has its own account | Access to Docker's socket is equivalent to root. Neither process may get it (section 3) |
| The hash of `runtime.js` is the runtime fingerprint; changing it stops all Minecraft servers (`runtime-bundle.test.ts`) | Container code stays out of `packages/server-runtime`. Updating applications never interrupts a game |
| `servers` is Minecraft-specific (`mc_version`, `java_major`, EULA …, `NOT NULL`) | Own table; `servers` isn't generalised |
| `Hub.broadcast` sends messages without a `serverId` to **every** client | Application messages need their own visibility rule before the first one is sent |
| `JobService.send` treats `serverId: null` as owner-only | Jobs get an `applicationId` |
| `TunnelHost` in the runtime is generic, but `TunnelSupervisor.closeUnclaimed()` ends every tunnel without a handler | Application tunnels work with the current runtime, but must share the one supervisor and be claimed before it cleans up |
| Tunnel providers take a `ServerRow`; playit.gg only creates Minecraft tunnel types | Extract a small `TunnelTarget`; offer providers per protocol |
| Free ports are worked out separately in the wizard, `ServerService` and `BedrockService` | One `PortRegistry` for TCP and UDP |
| "**Application backup**" already means a backup of CraftPanel itself (`app.backup`, `app.configure`, `AppBackupService`) | Name clash. UI text becomes "CraftPanel backup"; routes, job kind, file names and format stay. New code always says `application`, never `app` |
| Server archives are ZIP and don't keep owners | Volumes need tar (uid, gid, modes, links) |
| The unmerged branch `feat/remote-agents` (2026-12-21, about 8,300 added lines) adds hosts and a `host_id`, and changes `servers.ts`, `jobs`, the wizard and `install.sh` | Applications are prepared for hosts from the start (`host_id`, ports per host), and M1 touches those files as little as possible. Whichever is merged second regenerates its migration |

## 3. Architecture

```
Browser ─▶ Control API ─┬─ RuntimeClient ──▶ RuntimeService ──▶ Java          (unchanged)
                        └─ EngineClient ───▶ Container service ──▶ Docker Engine
                            HTTP over a        own account, only          ├─ container
                            Unix socket        member of "docker"         └─ container
```

**A third, optional process: the container service** (`craftpanel-containers.service`). It is the only one that can reach Docker, and it offers a narrow set of operations instead of the Docker API.

- Account `craftpanel-containers`, member of `docker`. State in `/var/lib/craftpanel-containers`, outside the panel's data directory. The API connects through `/run/craftpanel-containers/control.sock`, which only the `craftpanel` group may open. Game accounts are not in it.
- **It enforces the policy itself** (section 5) and checks every specification again. A compromised dashboard can then start restricted containers, but cannot take over the host through the socket.
- What the host's administrator must allow (host folders) is in a root-owned file, `/etc/craftpanel/containers.env`, not in the dashboard.
- It touches only objects carrying CraftPanel's label for this installation. Other containers on the host are neither listed nor changed.
- HTTP over the socket, because logs, pull progress and volume archives are streams.
- Docker keeps containers running while this service, the dashboard or the runtime restarts. After a reconnect the actual state is read back, as with the runtime.

Considered and rejected: the socket in the dashboard (root for anyone who breaks the web process), the runtime as owner (stops games on updates and widens its rights), a generic socket proxy (filters paths, not the contents of a container specification).

**Contract.** Like `RuntimeAgent` and `LocalAgent`, `ContainerEngine` has two implementations: the client for the service, and an in-process one for development and tests.

```ts
interface ContainerEngine {
  readonly state: EngineState;                      // connected, version, architecture, limits, or why not
  check(spec: DeploymentSpec): Promise<PolicyResult>;
  resolve(image: string, auth?: RegistryAuth): Promise<ResolvedImage>;  // tag → digest, platforms
  deploy(id: string, spec: DeploymentSpec, onProgress: Progress): Promise<void>;
  start(id: string): Promise<void>; stop(id: string): Promise<void>; restart(id: string): Promise<void>;
  remove(id: string, opts: { volumes: boolean }): Promise<void>;
  observe(): AsyncIterable<EngineEvent>;            // state, health, exit, out of memory
  logs(id: string, opts: LogOptions): AsyncIterable<LogLine>;
  stats(id: string): Promise<WorkloadStats>;
  exportVolume(id: string, volume: string): Promise<Readable>;
  importVolume(id: string, volume: string, tar: Readable): Promise<void>;
}
```

**One deployment path.** Every application is a Compose project; an application from a single image gets a generated one-service file. Compose does what it is good at (`up`, `down`, dependencies). Reading state, logs, statistics, pulling and archives goes through the Engine API with a small client on `node:http`, without a dependency such as `dockerode` whose SSH part brings optional native add-ons.

**Supported at first:** Docker Engine 25 or newer (API 1.44) with Compose v2 or newer on Linux x64 and ARM64 🔬. CraftPanel detects Docker and explains what is missing, but doesn't install it. Rootless Docker is a second step (limits need cgroup v2 and systemd; containers don't see clients' real addresses by default). Podman, and Docker Desktop on installed Windows, come later. macOS works for development.

### Code layout

| Place | Contents |
| --- | --- |
| `packages/containers` (new) | `ContainerEngine`, Engine API client, Compose reader and policy, service protocol |
| `apps/api/src/containers.ts` (new entry) | The container service, bundled separately |
| `apps/api/src/services/applications/` | Orchestration, registries, secrets, updates, backups, monitoring |
| `apps/api/src/routes/applications.ts` | `/api/applications…`, `/api/registries…` |
| `packages/shared/src/applications.ts` | Schemas, types, capabilities; must not reach the runtime bundle |
| `apps/web/src/components/application/` | Workspace; `apps/web/src/app/applications/`, `application/?id=` |

**Shared with game servers** through small extractions, each its own commit with unchanged behaviour: jobs, activity and audit, `PortRegistry`, `TunnelTarget`, bucket arithmetic of the history, charts, status display, schedule engine, backup storage and retention, log list. **Deliberately separate:** Minecraft console, players, worlds, add-ons, game rules, proxy, TPS.

## 4. Data model

Only new tables and nullable columns, so existing data isn't rewritten.

| Table | Contents |
| --- | --- |
| `applications` | id, `host_id` (always `local` for now), name, description, icon, `source` (`image`, `compose`, `blueprint`), blueprint id and version, desired state, last status and error, limits, auto-start, timestamps |
| `application_revisions` | Immutable: validated specification, images with digests, who, when, result. Basis for "what changed" and rollback |
| `application_secrets` | Name, encrypted value, delivery (`env` or `file`) |
| `application_ports` | Service, container port, `tcp`/`udp`, host port, exposure, label, whether it is a web page. Unique per host, protocol and host port |
| `application_volumes` | Service, path, Docker volume, generation, include in backups |
| `application_backups` | Like `backups`, plus the revision |
| `application_tunnels` | Port, provider, address, state |
| `application_metric_buckets` | CPU, memory, network; same retention as servers |
| `registries` | Host, user name, encrypted token |
| `jobs`, `events`, `schedules` | New nullable `application_id` |

New job kinds: `application.deploy`, `.update`, `.backup`, `.restore`. Deployments resume once after a restart (repeating them is safe); backups and restores end as interrupted with a hint.

**CraftPanel backup.** The new tables travel with the database. Volumes become an option next to server files, which raises `APP_BACKUP_FORMAT`; older archives still import. After an import, applications are stopped, host ports are checked again and tunnels are off.

## 5. Security

### Policy for containers

The policy is an **allowlist**: an unknown Compose key is an error naming the line, not something passed through. New Compose features therefore stay closed until reviewed.

| Always | Only as an explicit, marked choice | Never |
| --- | --- | --- |
| `no-new-privileges`; limits for memory, CPU and processes; rotated logs (3 × 10 MB); a network of its own; volumes managed by CraftPanel; images pinned to a digest | Single capabilities from a short list; running as root where the image needs it (shown); host folders below paths the administrator allowed; no memory limit | `privileged`; host network, PID, IPC or user namespace; Docker's socket (including `use_api_socket`); devices; `security_opt` that weakens protection; `build`; `provider` (starts programs on the host); external networks and volumes; volume driver options (hidden host folders) |

A Compose file is handled in this order:

1. Read as plain YAML with size, depth and alias limits. Keys that read other files (`include`, `extends`, `env_file`, `file:` in secrets and configs) are refused **before** Compose sees the file.
2. `docker compose config` with an empty environment resolves it; variables come only from the application's own.
3. The policy checks the resolved result.
4. **Exactly that checked result** is deployed, never the original text.

Commands are argument lists, never a shell. Labels under `site.vctr.craftpanel.*` are reserved.

### Secrets and registries

- Values are write-only: after saving, API and UI only show that one exists. They are masked in job errors and the audit log records names only.
- Encrypted in the database with AES-256-GCM; the key is a separate file with mode 0600. This protects a leaked database file, not a compromised host, and the docs say so.
- A passphrase-encrypted CraftPanel backup contains the key. A plain ZIP does not: values must be entered again after an import, and the dialog says that beforehand.
- File delivery (`/run/secrets/…`) is preferred where the image supports it, since environment variables show in `docker inspect`.
- Registry credentials are owner-only and are sent with the single pull or digest request. Nothing is written to Docker's `config.json`. Registries need HTTPS.

### Permissions

| Permission | Role |
| --- | --- |
| `application.view` | Viewer |
| `application.control`, `application.logs`, `application.backup` | Operator |
| `application.create`, `.configure`, `.delete`, `.expose`, `.restore` | Administrator |
| `registry.manage`, switching Applications on, allowing exceptions to the default policy | Owner |

Logs need Operator because applications often print credentials. Users limited to selected servers see no applications at all, enforced in the API, in lists and in `Hub`. Existing users keep exactly the server access they have.

### Risks that remain

- Containers share the host's kernel; they are not a boundary for hostile code. The create dialog says that an image is code to trust.
- Like a plugin today, a container can reach the local network and the dashboard's sign-in page.
- Docker's published ports bypass `ufw`. The network tab says so and prefers "this computer only".
- Volumes have no size limit; low-disk warnings cover it.

## 6. Networking

Each port has one exposure, in plain words:

| Choice | Meaning |
| --- | --- |
| **Internal** (default for databases) | Not published; only the application's own services reach it |
| **This computer** | `127.0.0.1`: Minecraft servers here can use it |
| **Home network** | All addresses, with the firewall note |
| **Internet** | Home network or this computer, plus a tunnel or router rule, after a confirmation |

`PortRegistry` knows the ports of servers, Bedrock, the dashboard and applications, separately for TCP and UDP, and tests that the port is free.

Tunnels per protocol: own relay, ngrok and Pinggy for TCP; UPnP for TCP and UDP; manual address for both. playit.gg for other TCP and UDP services depends on its API and account plan 🔬; until proven it isn't offered. Pages with a sign-in or no encryption get a clear warning before they go online. A domain with HTTPS stays a documented setup with an existing reverse proxy.

## 7. Lifecycle, updates and backups

**States** map to the existing colours: running (Signal), starting or waiting for health (Amber), stopped (Ash), failed or unhealthy (Ember). An application with several services shows the worst state and names the service.

**Update** is a click, never automatic: compare the tag's digest with the registry → show what changes → pull → back up → replace → wait for health (without a health check: stable for 30 seconds) → done. If that fails, the previous revision returns. If the new version had already started, it may have changed its data, so the volumes from the backup return as well.

**Backups** are tar archives per volume with owners, plus a manifest and SHA-256, using the existing storage, retention and schedules. Applications stop briefly by default, because copying a running database can produce a broken backup. Blueprints may define a dump command so a database keeps running. Restoring writes into **new** volumes and then switches, so a failed restore leaves the old data untouched.

Volume archives through a stopped container are 🔬; the fallback is a short-lived helper container without network.

**Deleting** keeps volumes unless chosen otherwise, and offers a backup first.

## 8. Capabilities

One pure function in `packages/shared` derives them from specification, blueprint and engine. API and UI both use it.

| Capability | Condition | Effect |
| --- | --- | --- |
| `web` | A port is marked as a web page | "Open" button |
| `network` | At least one port | Network tab |
| `tunnel` | A published port with a suitable provider | Internet section in it |
| `storage` | At least one volume | Backups tab, storage in the overview |
| `services` | More than one service | Service list, log filter |
| `health` | Health check present | Health instead of only "running" |
| `updates` | Image uses a tag | Update notice |
| `limits` | Engine can enforce them | Limits, otherwise the reason |
| `connect` | Blueprint describes a connection | "Use with a Minecraft server" card |

## 9. Interface

**Navigation.** Overview · Servers · **Applications** · Activity · Backups · Settings. The entry appears only when switched on. The sidebar's list stays servers only. The overview gets one compact row below the servers, only when applications exist. Search (Ctrl K) includes them after servers.

**Switching on.** Settings → Applications (owner): switch, Docker status with the exact next step, registries. Switching off hides the section; running applications keep running, and the dialog names them and offers to stop them first.

**Creating** has three entries on one page:

1. **For your servers:** a few maintained blueprints with fitting questions. First set: MariaDB, PostgreSQL, Redis, Uptime Kuma, plus one other game server as proof of UDP.
2. **From an image:** image name → CraftPanel reads ports, volumes and variables from it → name, ports, storage. Everything else under "Advanced".
3. **From Compose:** paste → understandable review of services, ports, storage and rejected keys → deploy.

**Workspace.** Header and tabs like a server: Overview, Logs, Network, Backups, Settings. At most five, fewer without the capability. An application with one service never shows the word "service". Image digests, revisions and the resolved Compose file are under Settings → Advanced.

**Design.** Existing tokens, components and `docs/design` rules only: no new colours, no container logos, no topology graphs. A MariaDB for LuckPerms shows host, port, database and a copy button, not container ids.

## 10. Compatibility

- Switched off, CraftPanel behaves as in 1.4.0: same menus, processes and API answers.
- Existing routes, messages, permissions, backups and settings stay. New WebSocket messages have new types.
- `install.sh` sets up the container service only on request (`--with-applications`), because the account is equivalent to root. Later updates keep the choice and include the service in the rollback.
- The runtime fingerprint must equal that of 1.4.0; a test checks it 🔬.
- Ships as a **minor** release (1.5.0), marked experimental at first. Releasing needs the owner's go-ahead.

## 11. Implementation order

Each milestone ends in a stable, tested state. The feature stays off until M8, so `main` is releasable throughout.

| # | Milestone | Done when |
| --- | --- | --- |
| **M0** | Prove the 🔬 items against a real Docker: volume archives with owners, `compose config` behaviour, digest query, API versions, runtime fingerprint | Results recorded here; design corrected where wrong |
| **M1** | Foundations without visible change: "CraftPanel backup" wording, `PortRegistry`, `TunnelTarget`, shared bucket arithmetic, `applicationId` in jobs, events and `Hub` | Existing tests unchanged and green |
| **M2** | `packages/containers`: engine client, Compose reader, policy, container service | Policy tests incl. bypass attempts; a real container starts and stops |
| **M3** | Tables, permissions, API, deployment and lifecycle, secrets, registries | Image and Compose deployable through the API; restart keeps state |
| **M4** | UI: switch, list, create, workspace with live logs | Playwright flow, 390 and 1440 px, light and dark |
| **M5** | Monitoring, network, UPnP, own relay and quick tunnels | TCP and UDP reachable from another container or machine |
| **M6** | Backups, restore, updates with rollback, schedules, CraftPanel backup | Broken update returns to old version *and* data |
| **M7** | Blueprints and connection card | LuckPerms on real Paper stores data in the MariaDB blueprint |
| **M8** | Installer, `doctor`, user docs, STATUS, CHANGELOG, security review | Installed on Ubuntu x64 and ARM64 in CI; upgrade from 1.4.0 keeps players connected |

**Order of sacrifice** if the day gets short: M7 beyond MariaDB, tunnels in M5, then scheduled backups. **Never cut:** policy, permission filtering, backup before update, rollback.

## 12. Tests

- **Unit, without Docker:** policy (table of forbidden constructs, YAML bombs, variables that turn into forbidden values), capabilities, port conflicts, permissions per role, message visibility, secrets never in answers, logs or jobs, migration of a 1.4.0 database, import of old archives.
- **Fake engine** on a Unix socket: lost connection, slow pull, exit during deployment, restart in every job stage.
- **Real:** `scripts/real-tests/applications.mjs` (image, Compose, TCP/UDP, private registry, memory limit, backup and restore, failed update) and `applications-isolation.mjs` (dashboard and game accounts cannot reach Docker's socket; foreign containers stay untouched).
- **CI:** new area `applications` in `scripts/ci-changes.mjs`, on Linux x64 and ARM64. The existing Minecraft jobs also run and must stay unchanged.

## 13. Open decisions

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Separate container service instead of giving the dashboard Docker rights? | **Yes.** Costs one small process, only when switched on; keeps the security promise |
| 2 | Linux first, Windows later? | **Yes.** On Windows, Docker Desktop depends on a signed-in user, which doesn't fit the service model |
| 3 | Rename "Application backup" to "CraftPanel backup" in the UI? | **Yes.** Otherwise two different things share a name |
| 4 | Applications visible only to users who see all servers, roles per application later? | **Yes** |
| 5 | Where do real tests run? The development Mac has no Docker | Docker Engine in a Linux VM on the Mac, plus CI. CI alone works but makes every try slow |
| 6 | Merge `feat/remote-agents` first? | **No, Applications first**, on this machine only. The branch wasn't part of 1.4.0 and needs its own review; `host_id` keeps the way open. If it should ship soon, turn the order around, because M1 and M8 change the same files |
