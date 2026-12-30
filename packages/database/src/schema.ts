import { sqliteTable, text, integer, real, index, uniqueIndex, primaryKey } from "drizzle-orm/sqlite-core";

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    username: text("username").notNull(),
    passwordHash: text("password_hash").notNull(),
    role: text("role", { enum: ["owner", "admin", "operator", "viewer"] }).notNull(),
    disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    lastLoginAt: integer("last_login_at"),
    /** "all": the role applies to every server; "selected": only servers in server_members. */
    serverScope: text("server_scope", { enum: ["all", "selected"] }).notNull().default("all"),
    /** Base32 TOTP secret; set while enrolling, active once totpEnabledAt is set. */
    totpSecret: text("totp_secret"),
    totpEnabledAt: integer("totp_enabled_at"),
    /** Last accepted 30-second step, so a code cannot be used twice. */
    totpLastStep: integer("totp_last_step"),
    /** JSON array of SHA-256 hashes of unused recovery codes. */
    recoveryCodes: text("recovery_codes"),
  },
  (t) => [uniqueIndex("users_username_idx").on(t.username)],
);

/** Per-server roles: extra rights on one server, or the only access for "selected"-scope users. */
export const serverMembers = sqliteTable(
  "server_members",
  {
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    serverId: text("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["admin", "operator", "viewer"] }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("server_members_user_server_idx").on(t.userId, t.serverId), index("server_members_server_idx").on(t.serverId)],
);

export const sessions = sqliteTable(
  "sessions",
  {
    /** SHA-256 of the session token; the raw token only lives in the cookie. */
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    csrfToken: text("csrf_token").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const servers = sqliteTable("servers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  edition: text("edition").notNull().default("java"),
  software: text("software", { enum: ["vanilla", "paper", "purpur", "fabric", "neoforge", "velocity"] }).notNull(),
  mcVersion: text("mc_version").notNull(),
  build: text("build"),
  jarFile: text("jar_file"),
  jarSha: text("jar_sha"),
  javaMajor: integer("java_major").notNull(),
  javaPath: text("java_path"),
  memoryMb: integer("memory_mb").notNull(),
  jvmArgs: text("jvm_args").notNull().default(""),
  /** Resource limits (see @craftpanel/shared limits.ts): null = default, 0 = off. */
  limitMemoryMb: integer("limit_memory_mb"),
  limitCpuPercent: integer("limit_cpu_percent"),
  limitProcesses: integer("limit_processes"),
  directory: text("directory").notNull(),
  port: integer("port").notNull(),
  networkMode: text("network_mode", { enum: ["lan", "wan"] }).notNull().default("lan"),
  bindAddress: text("bind_address").notNull().default(""),
  eulaAccepted: integer("eula_accepted", { mode: "boolean" }).notNull().default(false),
  eulaAcceptedAt: integer("eula_accepted_at"),
  autoStart: integer("auto_start", { mode: "boolean" }).notNull().default(false),
  /** In-game info command (/craftpanel, /trigger craftpanel): null follows the global setting. */
  infoCommand: integer("info_command", { mode: "boolean" }),
  installState: text("install_state", { enum: ["pending", "installing", "installed", "failed"] }).notNull().default("pending"),
  installError: text("install_error"),
  /** Last observed lifecycle state, persisted for startup recovery. */
  lastStatus: text("last_status").notNull().default("stopped"),
  /** Whether the user wants it running (used to decide crash notifications). */
  desiredRunning: integer("desired_running", { mode: "boolean" }).notNull().default(false),
  pid: integer("pid"),
  startedAt: integer("started_at"),
  lastExitCode: integer("last_exit_code"),
  lastError: text("last_error"),
  maxPlayers: integer("max_players").notNull().default(20),
  /**
   * What CraftPanel decided about this server's live map and, for a proxy, its backends and forwarding secret. Kept
   * here and not in the server's folder, where the server and its plugins could change it. Null: written by a version
   * that kept it in the folder, taken over from there once; empty: nothing set up.
   */
  mapState: text("map_state"),
  proxyConfig: text("proxy_config"),
  proxySecret: text("proxy_secret"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** How a server is reached from the internet without port forwarding (apps/api/src/services/tunnels.ts). */
export const serverTunnels = sqliteTable("server_tunnels", {
  serverId: text("server_id").primaryKey().references(() => servers.id, { onDelete: "cascade" }),
  /** The tunnel's id on playit.gg; kept while it is switched off, so the address stays the same. */
  playitTunnelId: text("playit_tunnel_id"),
  playitEnabled: integer("playit_enabled", { mode: "boolean" }).notNull().default(false),
  /** Last address playit.gg reported. */
  playitAddress: text("playit_address"),
  /** Address of a tunnel the person runs themselves (frp, bore …), only shown to players. */
  manualAddress: text("manual_address"),
  /** TCP address reserved at ngrok, or null for a random one. */
  ngrokAddress: text("ngrok_address"),
  ngrokEnabled: integer("ngrok_enabled", { mode: "boolean" }).notNull().default(false),
  /** Relay on the person's own server; its public port (null: the server's own port). */
  vpsEnabled: integer("vps_enabled", { mode: "boolean" }).notNull().default(false),
  vpsPort: integer("vps_port"),
  /** Port forwarding through UPnP, and the ports the router was last asked for, e.g. "TCP:25565,UDP:19132". */
  upnpEnabled: integer("upnp_enabled", { mode: "boolean" }).notNull().default(false),
  upnpPorts: text("upnp_ports").notNull().default(""),
  /** Tunnels tell the server each player's address (PROXY protocol): wanted, and as of the last start. */
  realIps: integer("real_ips", { mode: "boolean" }).notNull().default(false),
  realIpsApplied: integer("real_ips_applied", { mode: "boolean" }).notNull().default(false),
  /** Bind address to return to when that is switched off. */
  realIpsBind: text("real_ips_bind"),
  /** Domain the e4mc mod reported in the current run. */
  e4mcAddress: text("e4mc_address"),
  /** The same for the Minekube Connect plugin. */
  minekubeAddress: text("minekube_address"),
  /** Bedrock players through Geyser: its port (TCP and UDP), and their own playit.gg tunnel. */
  bedrockPort: integer("bedrock_port"),
  playitBedrockId: text("playit_bedrock_id"),
  playitBedrockEnabled: integer("playit_bedrock_enabled", { mode: "boolean" }).notNull().default(false),
  playitBedrockAddress: text("playit_bedrock_address"),
});

export const events = sqliteTable(
  "events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serverId: text("server_id"),
    applicationId: text("application_id"),
    kind: text("kind").notNull(),
    level: text("level", { enum: ["info", "warn", "error"] }).notNull().default("info"),
    message: text("message").notNull(),
    actor: text("actor"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("events_server_idx").on(t.serverId, t.createdAt), index("events_created_idx").on(t.createdAt)],
);

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id"),
    username: text("username"),
    action: text("action").notNull(),
    target: text("target"),
    details: text("details"),
    ip: text("ip"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("audit_created_idx").on(t.createdAt)],
);

export const backups = sqliteTable(
  "backups",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id").notNull(),
    filename: text("filename").notNull(),
    storage: text("storage").notNull().default("local"),
    storageKey: text("storage_key").notNull(),
    size: integer("size").notNull().default(0),
    sha256: text("sha256"),
    kind: text("kind").notNull(),
    status: text("status", { enum: ["pending", "running", "completed", "failed"] }).notNull(),
    error: text("error"),
    note: text("note"),
    createdAt: integer("created_at").notNull(),
    completedAt: integer("completed_at"),
  },
  (t) => [index("backups_server_idx").on(t.serverId, t.createdAt)],
);

export const schedules = sqliteTable("schedules", {
  id: text("id").primaryKey(),
  serverId: text("server_id"),
  applicationId: text("application_id"),
  name: text("name").notNull(),
  cron: text("cron").notNull(),
  action: text("action").notNull(),
  payload: text("payload").notNull().default("{}"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  lastRunAt: integer("last_run_at"),
  lastStatus: text("last_status"),
  createdAt: integer("created_at").notNull(),
});

export const scheduleRuns = sqliteTable(
  "schedule_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    scheduleId: text("schedule_id").notNull(),
    /** Scheduled fire time truncated to the minute; unique to prevent duplicate runs. */
    slot: integer("slot").notNull(),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    status: text("status", { enum: ["running", "success", "failed", "skipped"] }).notNull(),
    output: text("output"),
  },
  (t) => [uniqueIndex("schedule_runs_slot_idx").on(t.scheduleId, t.slot)],
);

/** "When this holds for a while, do that" rules of a server (see packages/shared/src/rules.ts). */
export const rules = sqliteTable(
  "rules",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id").notNull(),
    name: text("name").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    /** JSON of the rule's condition, hold time and action. */
    definition: text("definition").notNull(),
    /** A reversible action is in effect, so the next release undoes it even after CraftPanel restarted. */
    active: integer("active", { mode: "boolean" }).notNull().default(false),
    /** The rule put the server to sleep; the wake listener comes back after a restart of CraftPanel. */
    sleeping: integer("sleeping", { mode: "boolean" }).notNull().default(false),
    lastTriggeredAt: integer("last_triggered_at"),
    lastResult: text("last_result"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("rules_server_idx").on(t.serverId)],
);

export const playerSessions = sqliteTable(
  "player_sessions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    serverId: text("server_id").notNull(),
    name: text("name").notNull(),
    uuid: text("uuid"),
    ip: text("ip"),
    joinedAt: integer("joined_at").notNull(),
    leftAt: integer("left_at"),
  },
  (t) => [index("player_sessions_server_idx").on(t.serverId, t.joinedAt)],
);

/**
 * Stored performance history (apps/api/src/services/monitoring.ts): sums, counts and extremes per minute
 * (resolution 60000) and per hour (3600000), so a partial bucket written twice merges instead of overwriting.
 */
export const metricBuckets = sqliteTable(
  "metric_buckets",
  {
    serverId: text("server_id").notNull(),
    resolution: integer("resolution").notNull(),
    ts: integer("ts").notNull(),
    cpuSum: real("cpu_sum").notNull().default(0),
    cpuN: integer("cpu_n").notNull().default(0),
    cpuMax: real("cpu_max"),
    memorySum: real("memory_sum").notNull().default(0),
    memoryN: integer("memory_n").notNull().default(0),
    memoryMax: real("memory_max"),
    tpsSum: real("tps_sum").notNull().default(0),
    tpsN: integer("tps_n").notNull().default(0),
    tpsMin: real("tps_min"),
    msptSum: real("mspt_sum").notNull().default(0),
    msptN: integer("mspt_n").notNull().default(0),
    msptMax: real("mspt_max"),
    playersSum: real("players_sum").notNull().default(0),
    playersN: integer("players_n").notNull().default(0),
    playersMax: integer("players_max"),
  },
  (t) => [primaryKey({ columns: [t.serverId, t.resolution, t.ts] }), index("metric_buckets_age_idx").on(t.resolution, t.ts)],
);

/**
 * Stored host performance history (apps/api/src/services/monitoring.ts): machine CPU, memory and data-directory
 * disk usage folded into minute (60000) and hour (3600000) buckets with the same upsert-merge semantics.
 */
export const hostMetricBuckets = sqliteTable(
  "host_metric_buckets",
  {
    resolution: integer("resolution").notNull(),
    ts: integer("ts").notNull(),
    cpuSum: real("cpu_sum").notNull().default(0),
    cpuN: integer("cpu_n").notNull().default(0),
    cpuMax: real("cpu_max"),
    memoryUsedSum: real("memory_used_sum").notNull().default(0),
    memoryUsedN: integer("memory_used_n").notNull().default(0),
    memoryUsedMax: real("memory_used_max"),
    memoryTotal: real("memory_total"),
    diskUsedSum: real("disk_used_sum").notNull().default(0),
    diskUsedN: integer("disk_used_n").notNull().default(0),
    diskUsedMax: real("disk_used_max"),
    diskTotal: real("disk_total"),
  },
  (t) => [primaryKey({ columns: [t.resolution, t.ts] })],
);

/** Long operations (apps/api/src/services/jobs.ts): what ran, for whom, how far it got and how it ended. */
export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    serverId: text("server_id"),
    applicationId: text("application_id"),
    title: text("title").notNull(),
    actor: text("actor"),
    state: text("state", { enum: ["running", "succeeded", "failed", "interrupted"] }).notNull(),
    stage: text("stage"),
    percent: integer("percent"),
    error: text("error"),
    hint: text("hint"),
    attempt: integer("attempt").notNull().default(1),
    startedAt: integer("started_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    finishedAt: integer("finished_at"),
  },
  (t) => [index("jobs_state_idx").on(t.state), index("jobs_server_idx").on(t.serverId, t.startedAt), index("jobs_started_idx").on(t.startedAt)],
);

/**
 * Hosted applications (docs/architecture/applications.md): containers next to the game servers. Everything about how one
 * runs is in `definition` (see `applicationDefinitionSchema` in @craftpanel/shared); Minecraft servers are never in here.
 */
export const applications = sqliteTable("applications", {
  id: text("id").primaryKey(),
  /** Where it runs: "local" for this computer, otherwise the id of an `application_hosts` row. */
  hostId: text("host_id").notNull().default("local"),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  source: text("source", { enum: ["image", "compose", "blueprint"] }).notNull(),
  blueprint: text("blueprint"),
  definition: text("definition").notNull(),
  /** The revision that runs; null until the first deployment succeeded. */
  revisionId: text("revision_id"),
  /** Docker volume in use per volume name, as JSON; a restore switches to new ones. */
  volumes: text("volumes").notNull().default("{}"),
  autoStart: integer("auto_start", { mode: "boolean" }).notNull().default(true),
  desiredRunning: integer("desired_running", { mode: "boolean" }).notNull().default(false),
  lastStatus: text("last_status").notNull().default("stopped"),
  lastError: text("last_error"),
  /** Newer images were found for a tag, as JSON { image: digest }. */
  updates: text("updates").notNull().default("{}"),
  updatesCheckedAt: integer("updates_checked_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** What was deployed when: never changed afterwards, so an update can go back to the one before. */
export const applicationRevisions = sqliteTable(
  "application_revisions",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id").notNull().references(() => applications.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    definition: text("definition").notNull(),
    /** Digest per image reference, as JSON. */
    images: text("images").notNull(),
    reason: text("reason", { enum: ["create", "configure", "update", "restore", "rollback"] }).notNull(),
    state: text("state", { enum: ["deploying", "active", "replaced", "failed"] }).notNull(),
    error: text("error"),
    actor: text("actor"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("application_revisions_number_idx").on(t.applicationId, t.number)],
);

/** Values an application's definition refers to by name; encrypted, never sent back to the browser. */
export const applicationSecrets = sqliteTable(
  "application_secrets",
  {
    applicationId: text("application_id").notNull().references(() => applications.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    value: text("value").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.applicationId, t.name] })],
);

export const applicationBackups = sqliteTable(
  "application_backups",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id").notNull(),
    filename: text("filename").notNull(),
    storageKey: text("storage_key").notNull(),
    size: integer("size").notNull().default(0),
    sha256: text("sha256"),
    kind: text("kind", { enum: ["manual", "scheduled", "pre-update", "pre-restore", "pre-delete", "craftpanel"] }).notNull(),
    status: text("status", { enum: ["running", "completed", "failed"] }).notNull(),
    error: text("error"),
    note: text("note"),
    revisionId: text("revision_id"),
    createdAt: integer("created_at").notNull(),
    completedAt: integer("completed_at"),
  },
  (t) => [index("application_backups_idx").on(t.applicationId, t.createdAt)],
);

/** Internet access of one published port. */
export const applicationTunnels = sqliteTable(
  "application_tunnels",
  {
    applicationId: text("application_id").notNull().references(() => applications.id, { onDelete: "cascade" }),
    /** The port on this computer, e.g. "tcp:8080". */
    port: text("port").notNull(),
    provider: text("provider", { enum: ["vps", "upnp", "manual"] }).notNull(),
    publicPort: integer("public_port"),
    address: text("address"),
    /** The rule the router was asked for, so it can be taken back after a change. */
    mapped: text("mapped"),
  },
  (t) => [primaryKey({ columns: [t.applicationId, t.port, t.provider] })],
);

/** Like metric_buckets, for hosted applications. */
export const applicationMetricBuckets = sqliteTable(
  "application_metric_buckets",
  {
    applicationId: text("application_id").notNull(),
    resolution: integer("resolution").notNull(),
    ts: integer("ts").notNull(),
    cpuSum: real("cpu_sum").notNull().default(0),
    cpuN: integer("cpu_n").notNull().default(0),
    cpuMax: real("cpu_max"),
    memorySum: real("memory_sum").notNull().default(0),
    memoryN: integer("memory_n").notNull().default(0),
    memoryMax: real("memory_max"),
    /** Bytes received and sent in the bucket. */
    rxBytes: real("rx_bytes").notNull().default(0),
    txBytes: real("tx_bytes").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.applicationId, t.resolution, t.ts] }), index("application_metric_buckets_age_idx").on(t.resolution, t.ts)],
);

/** Sign-ins for private image registries; the token is encrypted. */
export const registries = sqliteTable("registries", {
  id: text("id").primaryKey(),
  host: text("host").notNull().unique(),
  username: text("username").notNull(),
  token: text("token").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** Connected platforms that run applications elsewhere (packages/workloads); none by default. */
export const applicationHosts = sqliteTable("application_hosts", {
  id: text("id").primaryKey(),
  /** Which provider speaks to it. */
  kind: text("kind").notNull(),
  name: text("name").notNull().unique(),
  url: text("url").notNull(),
  /** Encrypted, never sent back to the browser. */
  credential: text("credential").notNull(),
  /** Certificate of its own authority, trusted instead of the usual ones. */
  ca: text("ca"),
  /** Nothing is sent to it while this is on. */
  paused: integer("paused", { mode: "boolean" }).notNull().default(false),
  /** What it said about itself last, as JSON. */
  info: text("info"),
  lastSeenAt: integer("last_seen_at"),
  createdAt: integer("created_at").notNull(),
});

/** Which workload of a platform an application is, and what the platform said about it last. */
export const applicationPlacements = sqliteTable(
  "application_placements",
  {
    applicationId: text("application_id").primaryKey().references(() => applications.id, { onDelete: "cascade" }),
    hostId: text("host_id").notNull(),
    /** null until the platform took it on. */
    workloadId: text("workload_id"),
    nodeId: text("node_id"),
    /** Names of the values the platform holds. The values themselves are only kept until it has taken them. */
    secrets: text("secrets").notNull().default("[]"),
    /** A change that waits for approval or is being applied, as JSON. */
    pending: text("pending"),
    /** The workload as the platform described it last, as JSON. */
    observed: text("observed"),
    observedAt: integer("observed_at"),
  },
  (t) => [uniqueIndex("application_placements_workload_idx").on(t.hostId, t.workloadId)],
);

export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
