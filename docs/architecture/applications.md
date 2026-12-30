# Applications

**Status: released in 1.5.0 (2026-12-30); connected platforms (section 12) are built, not released.** This is the design as implemented; what was verified is in [STATUS.md](../STATUS.md), the user guide is [Applications](https://craftpanel.vctr.site/docs/guides/applications/).

## 1. Boundaries

Someone who runs Minecraft servers with CraftPanel can also run the things around them (a database for plugins, a Discord bot, a status page, another game's server) from an OCI image, with the same care for safety, backups and updates. Whoever doesn't want that never sees it.

**Principles**

1. **Game first.** Servers stay first in navigation, overview and wording. Nothing in the server workspace changes.
2. **Off by default.** Without the switch there is no menu entry, no container service, no connection to Docker. "No Docker needed" stays true for Minecraft.
3. **Applications, not containers.** The UI has no pages for containers, images, networks or volumes. They appear only as details of one application.
4. **Relevant or absent.** A tab exists only if the application has that capability; advanced settings are folded away.
5. **Add, don't rebuild.** Minecraft code moves only where something is really shared.

**Not included:** building images, Kubernetes/Swarm, looking after other machines itself (a connected platform does that, section 12), a terminal in the browser, a built-in HTTPS reverse proxy with domains, a file manager for volumes, automatic updates, per-application user roles, assistant tools, moving existing Minecraft servers into containers.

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
| The unmerged branch `feat/remote-agents` adds hosts and a `host_id` | Applications have a `host_id` from the start |

## 3. Architecture

```
Browser ─▶ Control API ─┬─ RuntimeClient ──▶ RuntimeService ──▶ Java          (unchanged)
                        └─ EngineClient ───▶ Container service ──▶ Docker Engine
                            HTTP over a        own account, only          ├─ container
                            Unix socket        member of "docker"         └─ container
```

**A third, optional process: the container service** (`craftpanel-containers.service`). It is the only one that can reach Docker, and it offers a narrow set of operations instead of the Docker API.

- Account `craftpanel-containers`, with the group `docker` only inside its unit. No network, no capabilities, no state of its own, and the panel's data directory is hidden from it. The API connects through `/run/craftpanel-containers/control.sock`, which only the `craftpanel` group may open. Game accounts are not in it.
- **It enforces the policy itself** (section 5) and checks every specification again. A compromised dashboard can then start restricted containers, but cannot take over the host through the socket.
- What the host's administrator must allow (host folders) is in a root-owned file, `/etc/craftpanel/containers.env`, not in the dashboard.
- It touches only objects carrying CraftPanel's label for this installation. Other containers on the host are neither listed nor changed.
- HTTP over the socket, because logs, pull progress and volume archives are streams: `POST /v1/call/<name>` with a JSON argument list, answered line by line, and `GET`/`PUT /v1/volume` for archives. The list of calls in `packages/containers/src/service.ts` is everything the dashboard can do.
- Docker keeps containers running while this service, the dashboard or the runtime restarts. After a reconnect the actual state is read back, as with the runtime.

Considered and rejected: the socket in the dashboard (root for anyone who breaks the web process), the runtime as owner (stops games on updates and widens its rights), a generic socket proxy (filters paths, not the contents of a container specification).

**Contract.** `ContainerEngine` (`packages/containers/src/engine.ts`) has two implementations: `EngineClient` for the service, and `DockerEngine`, which the service runs and development and tests use in-process (`CRAFTPANEL_DOCKER_SOCKET`, `CRAFTPANEL_DOCKER_CLI`).

**One deployment path.** Every application is a Compose project; an application from a single image gets a generated one-service file. Compose does what it is good at (`up`, `down`, dependencies). Reading state, logs, statistics, pulling and archives goes through the Engine API with a small client on `node:http`, without a dependency such as `dockerode` whose SSH part brings optional native add-ons.

**Supported at first:** Docker Engine 25 or newer (API 1.44) with Compose v2 or newer on Linux x64 and ARM64. CraftPanel detects Docker and explains what is missing, but doesn't install it. Rootless Docker is not supported yet (limits need cgroup v2 and systemd; containers don't see clients' real addresses by default). Podman, and Docker Desktop on installed Windows, come later. macOS works for development.

### Code layout

| Place | Contents |
| --- | --- |
| `packages/workloads` | `WorkloadProvider` for connected platforms, their adapters, contracts and mocks; registry client |
| `packages/containers` (new) | `ContainerEngine`, Engine API client, Compose reader and policy, service protocol |
| `apps/api/src/containers.ts` (new entry) | The container service, bundled separately |
| `apps/api/src/services/applications/` | Orchestration, registries, secrets, updates, backups, monitoring |
| `apps/api/src/routes/applications.ts` | `/api/applications…`, `/api/application-backups…` |
| `packages/shared/src/applications.ts` | Schemas, types, capabilities; must not reach the runtime bundle |
| `apps/web/src/components/applications/` | Pages for `/applications/`, `/applications/new/`, `/application/?id=` |

**Shared with game servers** through small extractions, each its own commit with unchanged behaviour: jobs, activity and audit, `PortRegistry`, `TunnelTarget`, bucket arithmetic of the history, charts, status display, schedule engine, backup storage and retention, log list. **Deliberately separate:** Minecraft console, players, worlds, add-ons, game rules, proxy, TPS.

## 4. Data model

Only new tables and nullable columns, so existing data isn't rewritten.

| Table | Contents |
| --- | --- |
| `applications` | Name, source, blueprint, `definition` (services, images, ports, volumes, limits), volume generations, desired state, last error, auto-start, `host_id` (`local`, or a connected platform) |
| `application_revisions` | Definition, images with digests, reason, who, when, result. Basis for history and rollback |
| `application_secrets` | Name and encrypted value |
| `application_backups` | Like `backups`, for applications |
| `application_tunnels` | Port, provider, address |
| `application_metric_buckets` | CPU, memory, network; same retention as servers |
| `registries` | Host, user name, encrypted token |
| `application_hosts` | Connected platforms: kind, name, address, encrypted credential, own CA, paused |
| `application_placements` | For an application on a platform: which workload it is, the change that waits, what the platform said last |
| `jobs`, `events`, `schedules` | New nullable `application_id` |

**The definition** (`applicationDefinitionSchema` in `packages/shared`) is the centre: dashboard, API and container service validate with the same strict schema, and a deployment is built only from its fields.

**Volumes have generations** (`craftpanel-<id>-<name>-<n>`). Updates and restores work on a new generation and remove the old one only after success, so a failure never touches the data that worked. Archives go in and out through a container that is created but never started.

**CraftPanel backup.** The tables travel with the database, the data with the server files. After an import, applications are stopped and their tunnels off. `APP_BACKUP_FORMAT` is unchanged.

## 5. Security

### Policy for containers

The policy is an **allowlist**: an unknown Compose key is an error naming the line, not something passed through. New Compose features therefore stay closed until reviewed.

| Always | Only as an explicit, marked choice | Never |
| --- | --- | --- |
| `no-new-privileges`; limits for memory, CPU and processes; rotated logs (3 × 10 MB); a network of its own; volumes managed by CraftPanel; images pinned to a digest | Single capabilities from a short list; running as root where the image needs it (shown); host folders below paths the administrator allowed; no memory limit | `privileged`; host network, PID, IPC or user namespace; Docker's socket (including `use_api_socket`); devices; `security_opt` that weakens protection; `build`; `provider` (starts programs on the host); external networks and volumes; volume driver options (hidden host folders) |

A pasted Compose file (`compose-import.ts`) is read as plain YAML with size, depth and alias limits and converted key by key into a definition; it is never handed to Docker. For a deployment, `compose-build.ts` writes a new file from the checked definition, adds the fixed protections and gives it to `docker compose` on stdin, so no file with secrets reaches the disk.

Commands are argument lists, never a shell. Containers and volumes carry labels under `site.vctr.craftpanel.*`; the service acts only on those of its own installation.

### Secrets and registries

- API answers contain only the names of values. Whoever may configure the application can reveal a single value, which is audited (needed for the connection card). Values are masked in job errors.
- Encrypted in the database with AES-256-GCM; the key is a separate file (`applications.key`, mode 0600). This protects a leaked database file, not a compromised host, and the docs say so.
- A passphrase-encrypted CraftPanel backup contains the key. A plain ZIP does not: values must be entered again after an import, and the settings page says so.
- File delivery (`/run/secrets/…`) is preferred where the image supports it, since environment variables show in `docker inspect`.
- Registry credentials are owner-only and are sent with the single pull or digest request. Nothing is written to Docker's `config.json`. Registries need HTTPS.

### Permissions

| Permission | Role |
| --- | --- |
| `application.view` | Viewer |
| `application.control`, `application.logs`, `application.backup` | Operator |
| `application.create`, `.configure`, `.delete`, `.expose`, `.restore` | Administrator |
| `registry.manage`, `application.hosts`, switching Applications on | Owner |

Logs need Operator because applications often print credentials. Users limited to selected servers see no applications at all, enforced in the API, in lists and in `Hub`. Existing users keep exactly the server access they have.

### Risks that remain

- The account `craftpanel` can use the container service. Where game servers have no accounts of their own (no `setpriv`), a plugin runs as that account and could start containers within the policy above.
- Containers share the host's kernel; they are not a boundary for hostile code. The user guide says that an image is code to trust.
- Like a plugin today, a container can reach the local network and the dashboard's sign-in page.
- Docker's published ports bypass `ufw`. The network tab says so and prefers "this computer only".
- Volumes have no size limit; low-disk warnings cover it.

## 6. Networking

Each port has one exposure: **Internal** (not published), **This computer** (`127.0.0.1`, right for databases) or **Network** (all addresses, with the firewall note).

`PortRegistry` knows the ports of servers, Bedrock, the dashboard and applications, separately for TCP and UDP, and tests that the port is free.

Internet access per port: the own relay for TCP, UPnP for TCP and UDP, a manual address for both. playit.gg, ngrok and Pinggy are offered only for game servers. A domain with HTTPS stays a documented setup with an existing reverse proxy.

## 7. Lifecycle, updates and backups

**States** map to the existing colours: running (Signal), starting or waiting for health (Amber), stopped (Ash), failed or unhealthy (Ember). An application with several services shows the worst state and names the service.

**Update** is a click, never automatic: compare the tag's digest with the registry → show what changes → pull → back up → replace → wait for health (without a health check: up for a few seconds) → done. If that fails, the previous revision returns with the volume generation it had.

**Backups** are tar archives per volume with owners, plus a manifest and SHA-256, using the existing storage, retention and schedules. Applications stop briefly, because copying a running database can produce a broken backup. Restoring writes into **new** volumes and then switches, so a failed restore leaves the old data untouched.

**Deleting** removes the volumes; a backup beforehand is selected by default, and nothing is deleted if it fails.

## 8. Capabilities

One pure function in `packages/shared` derives them from specification, blueprint and engine. API and UI both use it.

| Capability | Condition | Effect |
| --- | --- | --- |
| `web` | A port is marked as a web page | "Open" button |
| `network` | At least one port | Network tab |
| `tunnel` | A published port | Internet section in it |
| `storage` | At least one volume | Backups tab, storage in the overview |
| `services` | More than one service | Service list, log filter |
| `updates` | Image uses a tag | Update notice |
| `limits` | Engine can enforce them | Limits, otherwise the reason |
| `connect` | Blueprint describes a connection | "Use with a Minecraft server" card |

## 9. Interface

**Navigation.** Overview · Servers · **Applications** · Activity · Backups · Settings. The entry appears only when switched on. The sidebar's list stays servers only. The overview gets one compact row below the servers, only when applications exist. Search (Ctrl K) includes them after servers.

**Switching on.** Settings → Applications (owner): switch, Docker status with the exact next step, registries. Switching off hides the section; running applications keep running, and the dialog names them and offers to stop them first.

**Creating** has three entries on one page: a template (`packages/shared/src/blueprints.ts`: pure data that can do nothing a definition can't), an image, or a Compose file.

**Workspace.** Header and tabs like a server: Overview, Logs, Network, Backups, Automation, Settings; fewer without the capability. An application with one service never shows the word "service". Updates are on the overview, their history under Settings.

**Design.** Existing tokens, components and `docs/design` rules only: no new colours, no container logos, no topology graphs. A MariaDB for LuckPerms shows host, port, database and a copy button, not container ids.

## 10. Compatibility

- Switched off, CraftPanel behaves as in 1.4.0: same menus, processes and API answers.
- `install.sh` sets up the container service only on request (`--with-applications`), because the account is equivalent to root. The unit file is the memory of that choice: updates from the dashboard carry no options. The unit is part of the rollback, and a container service that doesn't start never undoes a CraftPanel update.
- Nothing of this may reach the runtime bundle: a changed runtime stops running Minecraft servers on update. CI checks it.
- `feat/remote-agents` changes some of the same files; whichever is merged second regenerates its migration.

## 11. Tests

- **Without Docker:** `packages/containers/test`, `packages/shared/test` and `apps/api/test/application*.test.ts` with a fake engine: policy and bypass attempts, permissions, visibility, secrets, updates with rollback, backups, tunnels.
- **With Docker** (`CRAFTPANEL_TEST_DOCKER`): the engine itself in `packages/containers/test/docker.test.ts`; the dashboard with `E2E_APPLICATIONS=1 pnpm test:e2e`.
- **Real scenarios:** `applications.mjs`, `applications-service.mjs` and `applications-luckperms.mjs` in `scripts/real-tests/`.
- **CI:** area `applications` in `scripts/ci-changes.mjs`, on Linux x64 and ARM64.
- **Connected platforms:** `packages/workloads/test`, `apps/api/test/application-hosts.test.ts` and `E2E_PLATFORMS=1 pnpm test:e2e`, all against a mock that is checked with the platform's own contract (section 12).

## 12. Connected platforms

An application runs on this computer or on a platform that somebody already uses for such things. A platform is an optional, replaceable infrastructure provider. Orbit is the first one; nothing outside its adapter knows it.

```
Routes, schedules, live channel
        │
ApplicationDirectory ── by applications.host_id ──┬─ LocalApplications ──▶ ContainerEngine ──▶ Docker here   (as before)
        (ApplicationBackend)                      └─ RemoteApplications ─▶ WorkloadProvider ─▶ platform's API
                                                                              └─ packages/workloads/src/orbit
```

**Two interfaces, on purpose.** `ContainerEngine` is a bare engine: CraftPanel deploys, updates, backs up and measures with it. A platform does all of that itself, so forcing it behind the same calls would mean doing its work twice or faking a Docker. The common abstraction is therefore one level up: `ApplicationBackend` (`apps/api/src/services/applications/backend.ts`), what the dashboard can do with an application wherever it runs. `WorkloadProvider` (`packages/workloads/src/provider.ts`) is what a platform has to offer below it.

**The local path doesn't depend on any of it.** `LocalApplications` passes calls to the same services as before. Without a connected platform there is no request, no timer and no choice in the interface. With one, neither side waits for the other: a missing Docker doesn't stop a platform, and an unreachable platform doesn't stop Docker.

### Who holds what

| CraftPanel | Platform |
| --- | --- |
| The definition, its history and who changed it | What really runs, its state, addresses and load |
| Which workload an application is (`reference` = `craftpanel/<id>`, sent when it is created) | Node choice, ports, networking |
| A change that waits for approval, and its secret values until they are handed over | Secrets from then on, and data |
| The platform's address and credential | Backups, updates and going back |

CraftPanel's copy of the platform's state is a memory for the time it can't be reached, never a source. Applications run on without CraftPanel; when it is back, it reads what is.

### Changes

`check` (what can't work there, before anything is sent) → tags are resolved to digests at the registry → `propose` → where the platform wants it, somebody there approves → the change is sent → CraftPanel reads the workload until it has settled → revision.

- **A request that got no answer** may have worked. Creating repeats with the same `reference`, which gives the same workload; afterwards the workload tells how it went.
- **Silence is not failure.** While a platform doesn't answer, its applications are "Connection lost"; nothing is reported as crashed, and a change that couldn't be sent is sent again (30 seconds to 10 minutes apart). A restart of CraftPanel picks up where it was: the stage is in `application_placements.pending`.
- **Revisions.** Every change carries the revision it is based on. If somebody changed the workload meanwhile, the platform refuses, and CraftPanel says so instead of overwriting it. A definition changed at the platform shows as "Changed on …".
- **Errors** have one set of kinds (`WorkloadError`) for all adapters, and become the usual `AppError` with a hint.

### Capabilities

`discover()` returns what the platform *and* the credential allow (`WORKLOAD_FEATURES`). `ApplicationCapabilities` follow from it, and the interface shows nothing that isn't there: no Network tab (the platform opens ports), no looking up of passwords, no start with this computer, backups without download.

### Security

- The credential is encrypted with the key of the other secrets, never sent to the browser and only ever sent to the address it was entered for; a new address needs it again. Only owners manage platforms.
- HTTPS is required except on this computer, optionally with an own CA. Redirects aren't followed; answers have a size and time limit and are checked against the contract before use.
- CraftPanel never asks for a runtime socket or a shell there, and never approves its own proposals.
- After a CraftPanel backup is imported, connections are paused, so that two CraftPanels don't look after the same applications.

### Orbit

`packages/workloads/contract/orbit-service-v1.yaml` is a copy of Orbit's OpenAPI contract and the only source for the adapter: `contract.gen.ts` is generated from it, requests are checked against it before they leave, and the mock (`OrbitMock`) validates both sides with it independently. Endpoints that aren't in it don't exist. To take over a new version:

```bash
node scripts/orbit-contract.mjs --from <orbit>/contracts/service-api/v1.yaml   # copy and generate
node scripts/orbit-contract.mjs --check                                        # what the unit test checks
```

What Orbit doesn't offer (replacing the entrypoint, shell health checks, folders of a computer, extra capabilities, shared volumes, volumes that can only be read) is refused with the reason before anything is proposed. That is why the Redis and Luanti templates run only on this computer.

### Another platform

Implement `ProviderType` and `WorkloadProvider` in `packages/workloads/src/<name>/`, and add it to `PROVIDERS`. Services, routes, database and interface stay as they are.
