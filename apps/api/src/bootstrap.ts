import fsp from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { openDatabase, runMigrations, sql, users } from "@craftpanel/database";
import { LocalAgent, type RuntimeAgent } from "@craftpanel/server-runtime";
import { JavaManager } from "@craftpanel/minecraft-providers";
import type { AppConfig } from "./config";
import type { AppContext } from "./context";
import { Hub } from "./hub";
import { SessionStore } from "./auth/sessions";
import { randomToken } from "./auth/password";
import { ActivityService } from "./services/activity";
import { ServerService } from "./services/servers";
import { BackupService } from "./services/backups";
import { AppBackupService } from "./services/app-backup";
import { ScheduleService } from "./services/schedules";
import { RuleService } from "./services/rules";
import { MonitoringService } from "./services/monitoring";
import { JobService } from "./services/jobs";
import { GameService } from "./services/game";
import { SettingsService } from "./services/settings";
import { UpdateService } from "./services/updates";
import { PregenService } from "./services/pregen";
import { ProxyService } from "./services/proxy";
import { NotificationService } from "./services/notifications";
import { runtimeAccess } from "./services/runtime-access";
import { AssistantService } from "./services/assistant/service";
import { MapService } from "./services/map";
import { TunnelService, type TunnelOverrides } from "./services/tunnels/index";
import { SetupRestoreService } from "./services/setup-restore";
import { ORBIT, type ProviderType, type RegistryClient } from "@craftpanel/workloads";
import { DockerEngine, EngineClient, type ContainerEngine } from "@craftpanel/containers";
import { ApplicationService } from "./services/applications/service";
import { ApplicationBackups } from "./services/applications/backups";
import { ApplicationMonitor } from "./services/applications/monitor";
import { ApplicationTunnels } from "./services/applications/tunnels";
import { ApplicationDirectory, LocalApplications } from "./services/applications/backend";
import { HostService } from "./services/applications/hosts";
import { RemoteApplications } from "./services/applications/remote";
import { SecretBox } from "./services/applications/secrets";
import { PortRegistry } from "./services/ports";
import { DEFAULT_CONTAINERS_SOCKET } from "./config";
import { recoverSetupRestores } from "./setup-restore-transaction";

/** Wire up persistence, runtime and services. Does not start listening. */
export async function createContext(config: AppConfig, opts: { migrationsFolder?: string; installRoot?: string; agent?: RuntimeAgent; assistantFetch?: typeof fetch; tunnels?: TunnelOverrides; engine?: ContainerEngine; applications?: { settleMs?: number; pollMs?: number }; platforms?: { types?: ProviderType[]; registry?: RegistryClient; pollMs?: number; retryMs?: number[] } } = {}): Promise<AppContext> {
  const L = config.layout;
  for (const dir of [L.root, L.servers, L.backups, L.java, L.cache, L.logs, L.tmp]) await fsp.mkdir(dir, { recursive: true });
  await recoverSetupRestores(L);
  // Clear leftovers from interrupted uploads/exports.
  for (const f of await fsp.readdir(L.tmp)) await fsp.rm(path.join(L.tmp, f), { recursive: true, force: true });

  const database = openDatabase(L.database);
  await runMigrations(database, opts.migrationsFolder);
  const { db } = database;

  const hub = new Hub();
  const agent = opts.agent ?? new LocalAgent();
  const java = new JavaManager(L.java, L.tmp);
  const activity = new ActivityService(db, hub);
  const settings = new SettingsService(db);
  const updates = new UpdateService(settings, opts.installRoot ?? null, undefined, undefined, undefined, opts.agent ? {
    build: () => agent.connected ? agent.identity?.build ?? null : null,
    approvalFile: path.join(L.root, "runtime", "update-approval.json"),
  } : undefined);
  const sessions = new SessionStore(db, config.sessionTtlMs, async () => (await settings.get()).twoFactorRoles);
  const jobs = new JobService(db, hub);
  const servers = new ServerService(db, agent, hub, activity, java, config, settings, jobs, runtimeAccess(opts.installRoot, agent));
  servers.hooks.deleted.push((id) => jobs.forgetServer(id));
  const backups = new BackupService(db, servers, hub, activity, settings, config, jobs);
  const c = config.containers ?? { service: DEFAULT_CONTAINERS_SOCKET };
  const engine = opts.engine ?? ("docker" in c ? new DockerEngine({ socket: c.docker, cli: c.cli, instance: `dev-${crypto.createHash("sha256").update(L.root).digest("hex").slice(0, 12)}` }) : new EngineClient(c.service));
  const ports = new PortRegistry(db, config.port);
  servers.hooks.portOwner.push((port) => ports.applicationOn(port));
  const box = new SecretBox(L.root);
  const docker = new ApplicationService(db, engine, hub, activity, settings, jobs, ports, box, opts.applications);
  const applicationBackups = new ApplicationBackups(db, docker, settings, config);
  const applicationMonitor = new ApplicationMonitor(db, docker, engine, hub);
  const appBackups = new AppBackupService(database, servers, backups, activity, settings, config, jobs, { service: docker, backups: applicationBackups });
  // Platforms beside this computer's Docker; without a connection none of this does anything.
  const hosts = new HostService(db, box, activity, opts.platforms?.types ?? [ORBIT], { pollMs: opts.platforms?.pollMs, retryMs: opts.platforms?.retryMs });
  const remote = new RemoteApplications(db, hosts, docker, hub, activity, jobs, box, opts.platforms?.registry, { pollMs: opts.platforms?.pollMs, retryMs: opts.platforms?.retryMs?.[0] });
  const applications = new ApplicationDirectory(db, docker, new LocalApplications(docker, applicationBackups, applicationMonitor), remote, hosts);
  const schedules = new ScheduleService(db, servers, backups, activity, settings, appBackups, applications);
  const game = new GameService(db, servers, activity, config);
  const pregen = new PregenService(servers, game);
  const maps = new MapService(servers, game, settings, activity);
  const proxies = new ProxyService(servers, game, activity);
  const tunnels = new TunnelService({ db, servers, proxies, game, settings, activity, dataDir: L.root }, opts.tunnels);
  const applicationTunnels = new ApplicationTunnels(db, docker, tunnels, settings, path.join(L.root, "tunnels"), opts.tunnels);
  const notifications = new NotificationService(settings, updates);
  const monitoring = new MonitoringService(db, servers, L.root);
  const rules = new RuleService(db, servers, backups, maps, notifications, activity, monitoring);
  activity.listen((event, serverName) => notifications.onEvent(event, serverName));
  const assistant = new AssistantService({ settings, sessions, servers, game, backups, schedules, activity, hub, applications }, opts.assistantFetch);

  // First-run protection: on non-loopback binds, creating the owner needs a token
  // that only someone with access to the host (console or data dir) can read.
  let setupToken: string | null = null;
  const [{ n }] = await db.select({ n: sql<number>`count(*)` }).from(users);
  const tokenFile = path.join(L.root, "setup-token.txt");
  if (n === 0 && !config.isLoopbackOnly) {
    setupToken = randomToken(12);
    await fsp.writeFile(tokenFile, setupToken + "\n", { mode: 0o600 });
  } else await fsp.rm(tokenFile, { force: true });

  const ctx = { config, database, agent, hub, sessions, activity, servers, backups, appBackups, schedules, rules, monitoring, applications, applicationBackups, applicationMonitor, applicationTunnels, jobs, game, pregen, maps, proxies, tunnels, settings, updates, notifications, java, assistant, setupToken } as AppContext;
  ctx.setup = new SetupRestoreService(ctx, opts.migrationsFolder);
  return ctx;
}
