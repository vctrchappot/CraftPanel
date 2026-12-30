import type { ApplicationDefinition, ApplicationDefinitionInput, ApplicationConnection } from "./applications";

/** One question of a blueprint's form. */
export interface BlueprintField {
  key: string;
  label: string;
  /** "secret" is stored encrypted under the key's name; "port" is a port on this computer. */
  type: "text" | "secret" | "port";
  default?: string;
  /** Suggests a random value. */
  generate?: boolean;
  pattern?: string;
  hint?: string;
  protocol?: "tcp" | "udp";
}

/**
 * A ready-made application: a few questions instead of a definition. Pure data, so it can do nothing that a definition
 * can't. `{key}` in the definition's texts stands for an answer.
 */
export interface Blueprint {
  id: string;
  name: string;
  description: string;
  category: "database" | "tool" | "game";
  /** Where to read more. */
  website: string;
  fields: BlueprintField[];
  definition: Omit<ApplicationDefinitionInput, "services"> & { services: (Omit<ApplicationDefinitionInput["services"][number], "ports"> & { ports?: { container: number; protocol?: "tcp" | "udp"; field: string; exposure: "local" | "network"; label?: string; web?: boolean }[] })[] };
  /** Differences of the first service on connected platforms, which often have no shell checks and fewer settings than Docker. */
  portable?: Partial<Pick<ApplicationDefinitionInput["services"][number], "healthcheck" | "shmMb">>;
  /** How other programs connect. `{port}` and `{VARIABLE}` are filled in from the running definition. */
  connection?: { label: string; value?: string; secret?: string }[];
}

const name = (key: string, label: string, value: string): BlueprintField => ({ key, label, type: "text", default: value, pattern: "^[A-Za-z_][A-Za-z0-9_]{0,31}$", hint: "Letters, digits and _" });

/** The image has no game, and without one the server doesn't start. Every game gets a world of its own. */
const LUANTI_START = [
  "set -e", 'id="${GAME##*/}"', "home=/var/lib/minetest/.minetest",
  'if [ ! -f "$home/games/$id/game.conf" ]; then echo "Downloading $GAME from content.luanti.org"',
  'rm -rf /tmp/game', 'mkdir -p "$home/games" /tmp/game',
  'curl -fsSL -o /tmp/game.zip "https://content.luanti.org/packages/$GAME/download/"', "unzip -q /tmp/game.zip -d /tmp/game",
  'conf="$(find /tmp/game -name game.conf | head -n 1)"', 'mv "$(dirname "$conf")" "$home/games/$id"', "rm -rf /tmp/game /tmp/game.zip", "fi",
  'exec luantiserver --gameid "$id" --world "$home/worlds/$id"',
].join("; ");

export const BLUEPRINTS: Blueprint[] = [
  {
    id: "mariadb", name: "MariaDB", category: "database", website: "https://mariadb.org",
    description: "MySQL-compatible database for plugins such as LuckPerms or CoreProtect.",
    fields: [name("database", "Database", "minecraft"), name("user", "User", "minecraft"), { key: "DB_PASSWORD", label: "Password", type: "secret", generate: true }, { key: "ROOT_PASSWORD", label: "Root password", type: "secret", generate: true }, { key: "port", label: "Port on this computer", type: "port", default: "3306" }],
    definition: { services: [{
      name: "mariadb", image: "mariadb:11.8", env: { MARIADB_DATABASE: "{database}", MARIADB_USER: "{user}", MARIADB_PASSWORD: "${DB_PASSWORD}", MARIADB_ROOT_PASSWORD: "${ROOT_PASSWORD}", MARIADB_AUTO_UPGRADE: "1" },
      ports: [{ container: 3306, field: "port", exposure: "local", label: "MySQL" }], volumes: [{ name: "data", path: "/var/lib/mysql" }],
      healthcheck: { test: ["healthcheck.sh", "--connect", "--innodb_initialized"], interval: 10, timeout: 5, retries: 6, startPeriod: 60 }, memoryMb: 1024, stopGraceSeconds: 60,
    }] },
    connection: [{ label: "Address", value: "127.0.0.1:{port}" }, { label: "Database", value: "{MARIADB_DATABASE}" }, { label: "User", value: "{MARIADB_USER}" }, { label: "Password", secret: "DB_PASSWORD" }],
  },
  {
    id: "postgres", name: "PostgreSQL", category: "database", website: "https://www.postgresql.org",
    description: "Database for plugins and web applications that ask for PostgreSQL.",
    fields: [name("database", "Database", "minecraft"), name("user", "User", "minecraft"), { key: "DB_PASSWORD", label: "Password", type: "secret", generate: true }, { key: "port", label: "Port on this computer", type: "port", default: "5432" }],
    definition: { services: [{
      name: "postgres", image: "postgres:17", env: { POSTGRES_DB: "{database}", POSTGRES_USER: "{user}", POSTGRES_PASSWORD_FILE: "/run/secrets/password" }, secretFiles: [{ secret: "DB_PASSWORD", file: "password" }],
      ports: [{ container: 5432, field: "port", exposure: "local", label: "PostgreSQL" }], volumes: [{ name: "data", path: "/var/lib/postgresql/data" }],
      healthcheck: { test: ["CMD-SHELL", "pg_isready -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\""], interval: 10, timeout: 5, retries: 6, startPeriod: 60 }, memoryMb: 1024, shmMb: 128, stopSignal: "SIGINT", stopGraceSeconds: 60,
    }] },
    portable: { healthcheck: { test: ["CMD", "pg_isready"], interval: 10, timeout: 5, retries: 6, startPeriod: 60 }, shmMb: null },
    connection: [{ label: "Address", value: "127.0.0.1:{port}" }, { label: "Database", value: "{POSTGRES_DB}" }, { label: "User", value: "{POSTGRES_USER}" }, { label: "Password", secret: "DB_PASSWORD" }],
  },
  {
    id: "redis", name: "Redis", category: "database", website: "https://redis.io",
    description: "Fast store that networks use to share data between servers.",
    fields: [{ key: "REDIS_PASSWORD", label: "Password", type: "secret", generate: true }, { key: "port", label: "Port on this computer", type: "port", default: "6379" }],
    definition: { services: [{
      name: "redis", image: "redis:8", command: ["sh", "-c", "exec redis-server --appendonly yes --requirepass \"$REDIS_PASSWORD\""], env: { REDIS_PASSWORD: "${REDIS_PASSWORD}" },
      ports: [{ container: 6379, field: "port", exposure: "local", label: "Redis" }], volumes: [{ name: "data", path: "/data" }],
      healthcheck: { test: ["CMD-SHELL", "REDISCLI_AUTH=\"$REDIS_PASSWORD\" redis-cli ping | grep -q PONG"], interval: 10, timeout: 5, retries: 5, startPeriod: 20 },
    }] },
    connection: [{ label: "Address", value: "127.0.0.1:{port}" }, { label: "Password", secret: "REDIS_PASSWORD" }],
  },
  {
    id: "uptime-kuma", name: "Uptime Kuma", category: "tool", website: "https://uptime.kuma.pet",
    description: "Watches your servers and websites and tells you when one is down.",
    fields: [{ key: "port", label: "Port on this computer", type: "port", default: "3001" }],
    definition: { services: [{ name: "uptime-kuma", image: "louislam/uptime-kuma:2", ports: [{ container: 3001, field: "port", exposure: "network", label: "Dashboard", web: true }], volumes: [{ name: "data", path: "/app/data" }] }] },
  },
  {
    id: "luanti", name: "Luanti", category: "game", website: "https://www.luanti.org",
    description: "Open voxel game platform, formerly Minetest. Players connect over UDP.",
    fields: [
      { key: "game", label: "Game", type: "text", default: "Wuzzy/mineclone2", pattern: "^[A-Za-z0-9_.\\-]{1,50}/[a-z0-9_]{1,50}$", hint: "Author and name from content.luanti.org, downloaded on the first start. The default is VoxeLibre." },
      { key: "port", label: "Port on this computer", type: "port", default: "30000", protocol: "udp" },
    ],
    definition: { services: [{
      name: "luanti", image: "ghcr.io/luanti-org/luanti:5.18", env: { GAME: "{game}" }, entrypoint: ["sh", "-c"], command: [LUANTI_START],
      ports: [{ container: 30000, protocol: "udp", field: "port", exposure: "network", label: "Game" }], volumes: [{ name: "data", path: "/var/lib/minetest" }], memoryMb: 1024,
    }] },
  },
];

export const blueprint = (id: string | null) => BLUEPRINTS.find((b) => b.id === id) ?? null;

/** Turns the answers into a definition and the values to store. `portable`: for a connected platform instead of this computer. */
export function fromBlueprint(b: Blueprint, answers: Record<string, string>, portable = false): { definition: ApplicationDefinitionInput; secrets: Record<string, string> } {
  const answer = (key: string) => answers[key] ?? b.fields.find((f) => f.key === key)?.default ?? "";
  // The answers are data: a dollar sign in one must not become a reference.
  const fill = (s: string) => s.replace(/(?<!\$)\{([a-z]+)\}/g, (all, key: string) => (b.fields.some((f) => f.key === key) ? answer(key).replace(/\$/g, () => "$$") : all));
  return {
    definition: { services: b.definition.services.map(({ ports, ...s }, i) => ({
      ...s, ...(portable && i === 0 ? b.portable : {}), env: Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, fill(v)])),
      ports: (ports ?? []).map(({ field, ...p }) => ({ ...p, host: Number(answer(field)) })),
    })) },
    secrets: Object.fromEntries(b.fields.filter((f) => f.type === "secret").map((f) => [f.key, answer(f.key)])),
  };
}

/** The connection card of an application made from a blueprint, with the ports and names it has now. */
/** `at`: where a platform makes the main port reachable; without it, this computer. */
export function connectionOf(id: string | null, d: ApplicationDefinition, at?: { host: string; port: number }): ApplicationConnection[] {
  const connection = blueprint(id)?.connection;
  const main = d.services[0]!;
  const port = at?.port ?? main.ports.find((p) => p.host !== null)?.host;
  if (!connection || !port) return [];
  return connection.map((c) => ({ label: c.label, value: (at ? c.value?.replace("127.0.0.1", () => at.host) : c.value)?.replace(/\{(\w+)\}/g, (_, key: string) => (key === "port" ? String(port) : (main.env[key] ?? "").replace(/\$\$/g, () => "$"))) ?? null, secret: c.secret ?? null }));
}
