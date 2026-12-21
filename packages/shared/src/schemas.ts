import { z } from "zod";
import { ROLES, SERVER_ROLES } from "./roles";
import { SERVER_SOFTWARE } from "./software";
import { NOTIFICATION_CATEGORIES } from "./types";
import { PERFORMANCE_PRESETS } from "./performance";
import { MOTD_MAX_LENGTH } from "./motd";
import { ROTATION_MAX_FRAMES } from "./motd-rotation";

export const usernameSchema = z
  .string()
  .trim()
  .min(3, "Username must be at least 3 characters")
  .max(32)
  .regex(/^[a-zA-Z0-9_.-]+$/, "Only letters, digits, '.', '_' and '-' are allowed");

export const passwordSchema = z
  .string()
  .min(10, "Password must be at least 10 characters")
  .max(256);

export const setupSchema = z.object({ username: usernameSchema, password: passwordSchema });
export const loginSchema = z.object({ username: z.string().trim().min(1).max(64), password: z.string().min(1).max(256) });

const serverRolesSchema = z.record(z.string().uuid(), z.enum(SERVER_ROLES)).refine((r) => Object.keys(r).length <= 500, "Too many servers");

export const createUserSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
  role: z.enum(ROLES),
  serverScope: z.enum(["all", "selected"]).default("all"),
  serverRoles: serverRolesSchema.default({}),
});
export const updateUserSchema = z.object({
  role: z.enum(ROLES).optional(),
  disabled: z.boolean().optional(),
  password: passwordSchema.optional(),
  serverScope: z.enum(["all", "selected"]).optional(),
  /** Replaces all per-server roles of the user. */
  serverRoles: serverRolesSchema.optional(),
  /** Remove the user's two-factor sign-in (e.g. lost phone and recovery codes). */
  resetTwoFactor: z.literal(true).optional(),
});

export const totpCodeSchema = z.object({ code: z.string().trim().min(6).max(20) });
export const loginTotpSchema = z.object({ challenge: z.string().min(16).max(128), code: z.string().trim().min(6).max(20) });
export const disableTotpSchema = z.object({ password: z.string().min(1).max(256), code: z.string().trim().min(6).max(20) });
export const changePasswordSchema = z.object({ currentPassword: z.string().min(1), newPassword: passwordSchema });

/** JVM args are passed as an argv array; we reject anything that is not a JVM option. */
export const jvmArgsSchema = z
  .string()
  .max(2000)
  .refine(
    (s) => s.trim() === "" || s.trim().split(/\s+/).every((a) => /^-[A-Za-z0-9:_.+=,\-/@%]+$/.test(a)),
    "Each JVM argument must start with '-' and contain no shell characters",
  )
  .refine((s) => !/(^|\s)-Xm[sx]/i.test(s), "Use the memory slider instead of -Xms/-Xmx")
  .refine((s) => !/(^|\s)-(jar|cp|classpath)\b/.test(s), "-jar and -cp are managed by CraftPanel");

export const serverNameSchema = z.string().trim().min(1, "Name is required").max(48);
export const portSchema = z.number().int().min(1024, "Use a port of 1024 or above").max(65535);
export const seedSchema = z.string().max(64).optional().default("");
export const mcIdentifierSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, "Invalid version identifier");
export const levelNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9 _.-]+$/, "World names may contain letters, digits, spaces, '.', '_' and '-'")
  .refine((s) => s !== "." && s !== ".." && !s.startsWith("."), "Invalid world name");

export const GAMEMODES = ["survival", "creative", "adventure", "spectator"] as const;
export const DIFFICULTIES = ["peaceful", "easy", "normal", "hard"] as const;

export const createServerSchema = z.object({
  name: serverNameSchema,
  description: z.string().max(280).optional().default(""),
  edition: z.literal("java").default("java"),
  software: z.enum(SERVER_SOFTWARE),
  mcVersion: mcIdentifierSchema,
  build: z.string().max(32).nullable().optional(),
  levelName: levelNameSchema.default("world"),
  seed: seedSchema,
  levelType: z.enum(["minecraft:normal", "minecraft:flat", "minecraft:large_biomes", "minecraft:amplified"]).default("minecraft:normal"),
  generateStructures: z.boolean().default(true),
  gamemode: z.enum(GAMEMODES).default("survival"),
  hardcore: z.boolean().default(false),
  difficulty: z.enum(DIFFICULTIES).default("normal"),
  maxPlayers: z.number().int().min(1).max(1000).default(20),
  whitelist: z.boolean().default(false),
  onlineMode: z.boolean().default(true),
  motd: z.string().max(120).default("A CraftPanel server"),
  memoryMb: z.number().int().min(512).max(262144).default(2048),
  jvmArgs: jvmArgsSchema.default(""),
  /** Applies GC flags and view/simulation distance (see performance.ts). */
  performancePreset: z.enum(PERFORMANCE_PRESETS).nullable().optional(),
  javaPath: z.string().max(1024).nullable().optional(),
  networkMode: z.enum(["lan", "wan"]).default("lan"),
  bindAddress: z.string().max(64).default(""),
  port: portSchema.default(25565),
  directory: z.string().max(1024).optional(),
  acceptEula: z.boolean().default(false),
  autoStart: z.boolean().default(false),
  /** A prepared .mrpack (POST /api/modpacks/…); its Minecraft version and loader replace software, mcVersion and build. */
  modpackId: z.string().uuid().optional(),
  /** The host that runs the server ("local" is the machine running the dashboard). */
  hostId: z.string().min(1).max(64).default("local"),
});
export type CreateServerInput = z.input<typeof createServerSchema>;

/** Velocity proxy settings (see ProxyConfig). */
export const proxyConfigSchema = z.object({
  backends: z
    .array(
      z.object({
        serverId: z.string().uuid(),
        name: z.string().regex(/^[a-z0-9_-]{1,32}$/, "Use lowercase letters, digits, - and _ (players type it in /server)"),
        host: z
          .string()
          .regex(/^[a-z0-9.-]{1,253}$/i, "Enter a host name such as survival.example.com")
          .optional(),
      }),
    )
    .max(50)
    .refine((b) => new Set(b.map((x) => x.name)).size === b.length, "Each server needs a different name")
    .refine((b) => new Set(b.map((x) => x.serverId)).size === b.length, "A server can only be added once"),
  onlineMode: z.boolean(),
  localOnly: z.boolean(),
});

/** A server icon as base64 PNG data; the API checks that it really is a 64×64 PNG. */
export const serverIconSchema = z.object({ png: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/, "Not base64 data").max(180_000) });

/** Messages the server list shows in turn (Paper and Purpur); the API checks lines and emptiness per message. */
export const motdRotationSchema = z.object({
  interval: z.number().int().min(1).max(3600),
  frames: z.array(z.string().max(MOTD_MAX_LENGTH).refine((s) => !/\r/.test(s), "Messages must not contain carriage returns")).max(ROTATION_MAX_FRAMES),
});

export const updateServerSchema = z.object({
  name: serverNameSchema.optional(),
  description: z.string().max(280).optional(),
  memoryMb: z.number().int().min(512).max(262144).optional(),
  jvmArgs: jvmArgsSchema.optional(),
  javaPath: z.string().max(1024).nullable().optional(),
  autoStart: z.boolean().optional(),
  networkMode: z.enum(["lan", "wan"]).optional(),
  infoCommand: z.boolean().nullable().optional(),
  // null = default (protective caps), 0 = off.
  limitMemoryMb: z.number().int().refine((n) => n === 0 || (n >= 768 && n <= 4_194_304), "Memory limit: 0 (off) or 768 MB and more").nullable().optional(),
  limitCpuPercent: z.number().int().min(10).max(102_400).nullable().optional(),
  limitProcesses: z.number().int().refine((n) => n === 0 || (n >= 128 && n <= 4_194_304), "Process limit: 0 (off) or at least 128").nullable().optional(),
});

export const commandSchema = z.object({
  command: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .refine((s) => !/[\r\n\0]/.test(s), "Commands must be a single line"),
});

export const propertiesUpdateSchema = z.object({
  values: z.record(z.string().regex(/^[a-z0-9.\-_]+$/), z.string().max(4096).refine((s) => !/\r/.test(s), "Values must not contain carriage returns")),
});

export const gameruleUpdateSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_:.]+$/).max(80),
  value: z.string().regex(/^(true|false|-?\d{1,10})$/),
});

export const playerNameSchema = z.string().regex(/^[A-Za-z0-9_]{1,16}$/, "Invalid Minecraft username");
export const playerActionSchema = z.object({
  name: playerNameSchema,
  reason: z
    .string()
    .max(200)
    .optional()
    .refine((s) => s === undefined || !/[\r\n]/.test(s), "Reason must be a single line"),
});
export const ipBanSchema = z.object({
  ip: z.union([z.ipv4(), z.ipv6()]),
  reason: z.string().max(200).optional(),
});

export const backupCreateSchema = z.object({ note: z.string().max(200).optional() });

export const scheduleSchema = z.object({
  serverId: z.string().nullable().optional(),
  name: z.string().trim().min(1).max(64),
  cron: z.string().trim().min(1).max(120),
  action: z.enum(["start", "restart", "stop", "backup", "application-backup", "announce", "command", "prune-backups", "cleanup-logs"]),
  payload: z
    .object({
      message: z.string().max(256).optional(),
      command: z.string().max(1000).optional(),
      keep: z.number().int().min(1).max(1000).optional(),
      includeServers: z.boolean().optional(),
      includeBackupHistory: z.boolean().optional(),
      encrypted: z.boolean().optional(),
      olderThanDays: z.number().int().min(1).max(3650).optional(),
      warnSeconds: z.number().int().min(0).max(600).optional(),
    })
    .default({}),
  enabled: z.boolean().default(true),
  backupPassphrase: z.string().min(10).max(1024).optional(),
});

export const appSettingsSchema = z.object({
  backupDirectory: z.string().max(1024).optional(),
  backupRetention: z.number().int().min(1).max(1000).optional(),
  ddnsProvider: z.enum(["none", "duckdns"]).optional(),
  ddnsDomain: z.string().max(253).regex(/^[a-z0-9.-]*$/i).optional(),
  ddnsToken: z.string().max(200).optional(),
  infoCommand: z.boolean().optional(),
  dashboardAccess: z.enum(["local", "private", "any"]).optional(),
  allowedNetworks: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  updateCheck: z.boolean().optional(),
  /** Roles that must sign in with a second factor. */
  twoFactorRoles: z.array(z.enum(ROLES)).max(4).optional(),
  /** Discord webhook URL, "" to turn off; the redacted placeholder keeps the stored one. */
  notifyDiscordWebhook: z.string().trim().max(300).optional(),
  notifyEmail: z
    .object({
      enabled: z.boolean(),
      host: z.string().trim().max(253).regex(/^[A-Za-z0-9.-]*$/, "Enter a host name"),
      port: z.number().int().min(1).max(65535),
      security: z.enum(["tls", "starttls", "none"]),
      username: z.string().max(200),
      password: z.string().max(500),
      from: z.string().trim().max(200),
      to: z.string().trim().max(1000),
    })
    .optional(),
  notifyEvents: z.array(z.enum(NOTIFICATION_CATEGORIES)).max(10).optional(),
});

export const fileWriteSchema = z.object({ path: z.string().max(4096), content: z.string().max(5 * 1024 * 1024) });
export const filePathSchema = z.object({ path: z.string().max(4096) });
export const fileRenameSchema = z.object({ from: z.string().max(4096), to: z.string().max(4096) });

export const worldCreateSchema = z.object({
  name: levelNameSchema,
  seed: z.string().max(64).optional(),
  levelType: z.enum(["minecraft:normal", "minecraft:flat", "minecraft:large_biomes", "minecraft:amplified"]).optional(),
  activate: z.boolean().default(true),
});
