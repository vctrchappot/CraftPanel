import crypto from "node:crypto";
import { z } from "zod";
import {
  AppError,
  applicationDefinitionSchema,
  blueprint,
  BLUEPRINTS,
  canAccess,
  fromBlueprint,
  imageSchema,
  literalValue,
  LOCAL_HOST,
  parseImage,
  referencesIn,
  volumesOf,
  type ApplicationDefinition,
  type ApplicationDefinitionInput,
  type ApplicationSummary,
  type Permission,
} from "@craftpanel/shared";
import type { LogLine } from "../applications/backend";
import { tool, type ToolDef, type ToolEnv } from "./tool";

// The assistant's tools for hosted applications. They do what the application pages do, through the same directory, so
// it doesn't matter whether an application runs on this computer or on a connected platform. Stored values never reach
// the model: new ones are made here, existing ones are only named.

const applicationField = z.string().min(1).max(100).describe("Application name or id.");

/** Permission first, so a refusal reveals nothing; then whether the section is on. */
async function allow(env: ToolEnv, permission: Permission) {
  if (!canAccess(env.user, permission)) throw new AppError(403, "forbidden", `${env.user.username} does not have the "${permission}" permission`);
  await env.ctx.applications.requireEnabled();
}

async function resolve(env: ToolEnv, ref: string): Promise<ApplicationSummary> {
  const all = await env.ctx.applications.list();
  const wanted = ref.trim().toLowerCase();
  const match = all.find((a) => a.id === ref.trim()) ?? all.find((a) => a.name.toLowerCase() === wanted);
  if (!match) throw new AppError(404, "not_found", `No application called "${ref}". Applications: ${all.map((a) => a.name).join(", ") || "none"}`);
  return match;
}

const backend = (env: ToolEnv, app: ApplicationSummary) => env.ctx.applications.of(app.id);

const portsOf = (app: ApplicationSummary) => app.ports.map((p) => ({ service: p.service, container: p.container, protocol: p.protocol, port: p.host, reachable: p.exposure, web: p.web }));

const brief = (app: ApplicationSummary) => ({
  id: app.id,
  name: app.name,
  status: app.status,
  ...(app.statusDetail ? { problem: `${app.statusService ? `${app.statusService}: ` : ""}${app.statusDetail}` } : {}),
  images: app.images,
  ports: portsOf(app),
  runsOn: app.host?.name ?? "this computer",
  updateAvailable: app.updateAvailable,
});

/** Variables are often called like this when their value is nobody's business. */
const SENSITIVE = /(pass|pwd|secret|token|key|credential|auth|dsn)/i;

/** What a variable is set to, without values that look private; stored ones are only named. */
function shownValue(name: string, value: string): string {
  if (referencesIn(value)?.length) return "(stored value)";
  return SENSITIVE.test(name) || /:\/\/[^/\s]*:[^/\s]*@/.test(value) ? "(hidden)" : value.slice(0, 300);
}

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "Not a valid variable name");
const envField = z.record(envName, z.string().max(4096)).optional().describe("Environment variables to set, as plain values. Never put passwords or keys here; use generateSecrets.");
const generateField = z.array(envName).max(10).optional().describe("Variables that get a random value, made and stored encrypted by CraftPanel. The user can look it up on the application's page; you never see it.");
const portField = z.object({
  container: z.number().int().min(1).max(65535),
  protocol: z.enum(["tcp", "udp"]).optional().describe("Default tcp"),
  port: z.number().int().min(1).max(65535).optional().describe("Port on the host. Leave out for the same or the next free one."),
  exposure: z.enum(["internal", "local", "network"]).describe("internal: only the application itself; local: programs on this computer, such as a game server; network: other devices too."),
  web: z.boolean().optional().describe("A page people open in the browser"),
});
type PortWish = z.output<typeof portField>;

function checkEnv(values: Record<string, string> | undefined) {
  const secret = Object.keys(values ?? {}).find((k) => SENSITIVE.test(k));
  if (secret) throw new AppError(403, "forbidden", `${secret} looks like a secret and can't be set as plain text here. Use generateSecrets, or let the user enter it on the application's page.`);
}

const newSecret = () => crypto.randomBytes(18).toString("base64url").replace(/[-_]/g, "x");
const reference = (name: string) => `\${${name}}`;

const publishes = (d: { services: { ports?: { exposure?: string }[] }[] }) => d.services.some((s) => s.ports?.some((p) => p.exposure === "network"));

/** Host ports are given out here, because the usual one may be taken. */
async function publish(env: ToolEnv, wish: PortWish, application?: string) {
  const protocol = wish.protocol ?? "tcp";
  const host = wish.exposure === "internal" ? null : (wish.port ?? (await env.ctx.applications.docker.ports.suggest({ port: wish.container, protocol }, application)));
  return { container: wish.container, protocol, host, exposure: wish.exposure, web: wish.web ?? false };
}

function parseDefinition(d: ApplicationDefinitionInput): ApplicationDefinition {
  const parsed = applicationDefinitionSchema.safeParse(d);
  if (!parsed.success) throw new AppError(400, "validation_error", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return parsed.data;
}

async function platform(env: ToolEnv, name: string | undefined): Promise<{ id: string; name: string | null }> {
  if (!name) return { id: LOCAL_HOST, name: null };
  const { hosts } = await env.ctx.applications.state();
  const match = hosts.find((h) => h.id === name || h.name.toLowerCase() === name.trim().toLowerCase());
  if (!match) throw new AppError(404, "not_found", `No connected platform called "${name}". Platforms: ${hosts.map((h) => h.name).join(", ") || "none"}`);
  return { id: match.id, name: match.name };
}

/** The newest log lines. A log has no end, so it is read until it falls silent for a moment. */
async function recentLogs(env: ToolEnv, app: ApplicationSummary, tail: number): Promise<LogLine[]> {
  const stop = new AbortController();
  const lines: LogLine[] = [];
  const limit = setTimeout(() => stop.abort(), 5000);
  let quiet = setTimeout(() => stop.abort(), 2500);
  try {
    await (await backend(env, app)).followLogs(app.id, tail, (line) => {
      lines.push(line);
      if (lines.length > 5000) lines.splice(0, 2500);
      clearTimeout(quiet);
      quiet = setTimeout(() => stop.abort(), 400);
    }, stop.signal);
  } catch (err) {
    if (!stop.signal.aborted) throw err;
  } finally {
    clearTimeout(limit);
    clearTimeout(quiet);
    stop.abort();
  }
  return lines;
}

export const APPLICATION_TOOLS: ToolDef[] = [
  tool({
    name: "list_applications",
    group: "applications",
    description: "List the hosted applications (databases, web tools, other game servers and any container) with status, images, ports and where they run. These are not Minecraft servers.",
    input: z.object({}),
    async prepare(_input, env) {
      await allow(env, "application.view");
      return {
        title: "List applications",
        risk: "read",
        run: async () => {
          const { engine, hosts } = await env.ctx.applications.state();
          return {
            applications: (await env.ctx.applications.list()).map(brief),
            ...(engine.connected ? {} : { docker: engine.problem ?? "Docker doesn't answer" }),
            ...(hosts.length ? { platforms: hosts.map((h) => ({ name: h.name, connected: h.connected, paused: h.paused, problem: h.problem })) } : {}),
          };
        },
      };
    },
  }),
  tool({
    name: "application_status",
    group: "applications",
    description: "Everything about one application: status of each service, last error, CPU and memory, ports, how to connect, settings (private values left out) and whether an update is available.",
    input: z.object({ application: applicationField }),
    async prepare(input, env) {
      await allow(env, "application.view");
      const app = await resolve(env, input.application);
      const settings = canAccess(env.user, "application.configure");
      return {
        title: `Check ${app.name}`,
        risk: "read",
        run: async () => {
          const at = await backend(env, app);
          const [d, load] = [await at.detail(app.id), await at.latest(app.id).catch(() => null)];
          return {
            ...brief(d),
            description: d.description,
            lastError: d.lastError,
            services: d.services.map((s) => ({ name: s.name, state: s.state, health: s.health, exitCode: s.exitCode, outOfMemory: s.outOfMemory, restarts: s.restarts, started: s.startedAt ? new Date(s.startedAt).toISOString() : null })),
            load: load && { cpuPercent: load.cpuPercent, memoryBytes: load.memoryBytes, memoryLimitBytes: load.memoryLimitBytes },
            addresses: d.endpoints.map((e) => ({ name: e.name, address: e.url ?? `${e.host ?? "?"}:${e.port}`, scope: e.scope })),
            connect: d.connection.map((c) => ({ label: c.label, value: c.secret ? "(stored value, shown on the application's page)" : c.value })),
            startsWithComputer: d.autoStart,
            waitingChange: d.pending,
            ...(settings ? { settings: d.definition.services.map((s) => ({ service: s.name, image: s.image, memoryMb: s.memoryMb, cpuPercent: s.cpuPercent, env: Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, shownValue(k, v)])), folders: s.volumes.map((v) => v.path) })) } : {}),
          };
        },
      };
    },
  }),
  tool({
    name: "show_application",
    group: "applications",
    description: "Put a live card of an application into the chat: status, CPU, memory and ports. Use it when the user asks how an application is doing, instead of listing the numbers in text.",
    input: z.object({ application: applicationField }),
    async prepare(input, env) {
      await allow(env, "application.view");
      const app = await resolve(env, input.application);
      return {
        title: `Show ${app.name}`,
        risk: "read",
        embed: { card: "application", applicationId: app.id, name: app.name },
        run: async () => {
          const load = await (await backend(env, app)).latest(app.id).catch(() => null);
          return { note: "The user now sees this as a live card in the chat.", ...brief(app), load: load && { cpuPercent: load.cpuPercent, memoryBytes: load.memoryBytes } };
        },
      };
    },
  }),
  tool({
    name: "read_application_logs",
    group: "applications",
    description: "Read the latest log lines of an application, optionally only of one service or only lines containing some text (case-insensitive).",
    input: z.object({ application: applicationField, lines: z.number().int().min(1).max(300).optional().describe("Default 80"), service: z.string().max(41).optional(), contains: z.string().max(100).optional() }),
    async prepare(input, env) {
      await allow(env, "application.logs");
      const app = await resolve(env, input.application);
      return {
        title: `Read the log of ${app.name}`,
        risk: "read",
        run: async () => {
          const narrow = !!input.contains || !!input.service;
          const wanted = input.lines ?? 80;
          const text = input.contains?.toLowerCase();
          return (await recentLogs(env, app, narrow ? 2000 : wanted))
            .filter((l) => (!input.service || l.service === input.service) && (!text || l.text.toLowerCase().includes(text)))
            .slice(-wanted)
            .map((l) => `${new Date(l.ts).toISOString().slice(11, 19)} ${l.service}: ${l.text.slice(0, 500)}`);
        },
      };
    },
  }),
  tool({
    name: "application_power",
    group: "applications",
    description: "Start, stop or restart an application.",
    input: z.object({ application: applicationField, action: z.enum(["start", "stop", "restart"]) }),
    async prepare(input, env) {
      await allow(env, "application.control");
      const app = await resolve(env, input.application);
      const verb = { start: "Start", stop: "Stop", restart: "Restart" }[input.action];
      return {
        title: `${verb} ${app.name}`,
        risk: input.action === "stop" ? "risky" : "change",
        run: async () => {
          const at = await backend(env, app);
          await at.control(app.id, input.action, env.actor);
          return { ok: true, status: (await at.summary(app.id)).status };
        },
      };
    },
  }),
  tool({
    name: "list_application_templates",
    group: "applications",
    description: "Ready-made applications with sensible settings: databases, tools and other games. Prefer one of these over an image when it fits.",
    input: z.object({}),
    async prepare(_input, env) {
      await allow(env, "application.create");
      return {
        title: "List application templates",
        risk: "read",
        run: async () =>
          BLUEPRINTS.map((b) => ({ id: b.id, name: b.name, description: b.description, category: b.category, questions: b.fields.filter((f) => f.type !== "secret").map((f) => ({ key: f.key, label: f.label, default: f.default, hint: f.hint })) })),
      };
    },
  }),
  tool({
    name: "create_application",
    group: "applications",
    description:
      "Set up and start a new application, either from a template (template, answers) or from a container image (image, env, ports, folders). It runs in the background; application_status shows when it is up. Passwords of templates are made up and stored by CraftPanel. Only use images from authors the user trusts; ask when unsure which image is meant.",
    input: z.object({
      name: z.string().trim().min(1).max(48).regex(/^[^\r\n]*$/),
      template: z.string().max(64).optional().describe("Template id from list_application_templates"),
      answers: z.record(z.string().max(40), z.string().max(200)).optional().describe("Answers to the template's questions that differ from the defaults"),
      image: imageSchema.optional().describe("For example ghcr.io/owner/app:1.2"),
      env: envField,
      generateSecrets: generateField,
      ports: z.array(portField).max(20).optional().describe("Leave out to use the image's own ports, reachable from this computer only"),
      folders: z.array(z.string().max(512)).max(20).optional().describe("Absolute paths inside the container whose data must be kept. Leave out to use the image's own."),
      memoryMb: z.number().int().min(16).max(4 * 1024 * 1024).optional(),
      platform: z.string().max(64).optional().describe("Name of a connected platform to run on. Leave out for this computer."),
    }),
    async prepare(input, env) {
      await allow(env, "application.create");
      if (!!input.template === !!input.image) throw new AppError(400, "validation_error", "Give either a template or an image");
      checkEnv(input.env);
      const at = await platform(env, input.platform);
      const template = input.template ? blueprint(input.template) : null;
      if (input.template && !template) throw new AppError(404, "not_found", `No template "${input.template}". Templates: ${BLUEPRINTS.map((b) => b.id).join(", ")}`);
      for (const [key, value] of Object.entries(input.answers ?? {})) {
        const field = template?.fields.find((f) => f.key === key);
        if (!field) throw new AppError(400, "validation_error", `The template has no question "${key}"`);
        if (field.type === "secret") throw new AppError(403, "forbidden", `${field.label} is made up by CraftPanel. The user can change it on the application's page.`);
        if (field.pattern && !new RegExp(field.pattern).test(value)) throw new AppError(400, "validation_error", `${field.label}: ${field.hint ?? "not valid"}`);
      }
      const open = template ? publishes({ services: template.definition.services }) : publishes({ services: [{ ports: input.ports }] });
      if (open) await allow(env, "application.expose");
      const directory = env.ctx.applications;
      return {
        title: `Set up ${input.name} (${template?.name ?? input.image})${at.name ? ` on ${at.name}` : ""}`,
        risk: "risky",
        run: async () => {
          let definition: ApplicationDefinitionInput;
          let secrets: Record<string, string> = {};
          if (template) {
            const answers: Record<string, string> = {};
            for (const f of template.fields) {
              const given = input.answers?.[f.key];
              if (f.type === "secret") answers[f.key] = newSecret();
              else if (f.type === "port" && at.id === LOCAL_HOST && !given) answers[f.key] = String(await directory.docker.ports.suggest({ port: Number(f.default), protocol: f.protocol ?? "tcp" }));
              else answers[f.key] = given ?? f.default ?? "";
            }
            ({ definition, secrets } = fromBlueprint(template, answers, at.id !== LOCAL_HOST));
          } else {
            const info = await directory.on(at.id).inspectImage(input.image!);
            const wishes: PortWish[] = input.ports ?? info.ports.map((p) => ({ ...p, exposure: "local" as const }));
            const ports = [];
            for (const w of wishes) ports.push(await publish(env, w));
            const { repository } = parseImage(input.image!);
            const service = repository.split("/").at(-1)!.replace(/[^a-z0-9_-]/g, "-").slice(0, 40);
            definition = { services: [{ name: service, image: input.image!, ports, volumes: (input.folders ?? info.volumes).map((path, i) => ({ name: i ? `data${i + 1}` : "data", path })) }] };
          }
          const main = definition.services[0]!;
          if (input.memoryMb) main.memoryMb = input.memoryMb;
          main.env = { ...main.env, ...Object.fromEntries(Object.entries(input.env ?? {}).map(([k, v]) => [k, literalValue(v)])) };
          for (const name of input.generateSecrets ?? []) {
            main.env[name] = reference(name);
            secrets[name] = newSecret();
          }
          const created = await directory.on(at.id).create(
            { name: input.name, description: "", source: template ? "blueprint" : "image", blueprint: template?.id ?? null, definition: parseDefinition(definition), secrets, autoStart: true, host: at.id, node: null },
            env.actor,
          );
          return { ok: true, note: "Being set up in the background. Check application_status in a moment.", ...brief(created) };
        },
      };
    },
  }),
  tool({
    name: "update_application_settings",
    group: "applications",
    description:
      "Change an application's settings: name, description, start with the computer, and per service the image, variables, memory, CPU and how one port is reachable. Give only what should change. A running application is replaced with the new settings, which interrupts it briefly.",
    input: z.object({
      application: applicationField,
      name: z.string().trim().min(1).max(48).regex(/^[^\r\n]*$/).optional(),
      description: z.string().max(500).optional(),
      startsWithComputer: z.boolean().optional(),
      service: z.string().max(41).optional().describe("Needed only when the application has several services"),
      image: imageSchema.optional(),
      env: envField,
      removeEnv: z.array(envName).max(50).optional(),
      generateSecrets: generateField,
      memoryMb: z.number().int().min(16).max(4 * 1024 * 1024).optional(),
      cpuPercent: z.number().int().min(5).max(100_000).optional().describe("Percent of one core"),
      port: portField.optional(),
    }),
    async prepare(input, env) {
      await allow(env, "application.configure");
      checkEnv(input.env);
      const app = await resolve(env, input.application);
      if (input.port?.exposure === "network") await allow(env, "application.expose");
      const perService = input.image !== undefined || !!input.env || !!input.removeEnv || !!input.generateSecrets || input.memoryMb !== undefined || input.cpuPercent !== undefined || !!input.port;
      const parts = [
        input.name && `name ${input.name}`,
        input.description !== undefined && "description",
        input.startsWithComputer !== undefined && `start with the computer: ${input.startsWithComputer ? "yes" : "no"}`,
        input.image && `image ${input.image}`,
        ...Object.entries(input.env ?? {}).map(([k, v]) => `${k}=${v}`),
        ...(input.removeEnv ?? []).map((k) => `remove ${k}`),
        ...(input.generateSecrets ?? []).map((k) => `new value for ${k}`),
        input.memoryMb !== undefined && `memory ${input.memoryMb} MB`,
        input.cpuPercent !== undefined && `CPU ${input.cpuPercent} %`,
        input.port && `port ${input.port.container} ${{ internal: "internal only", local: "on this computer", network: "open to the network" }[input.port.exposure]}`,
      ].filter(Boolean);
      if (!parts.length) throw new AppError(400, "validation_error", "Nothing to change");
      return {
        title: `Change ${app.name}: ${parts.join(", ")}`,
        risk: input.image || input.port?.exposure === "network" || input.generateSecrets?.length ? "risky" : "change",
        run: async () => {
          const at = await backend(env, app);
          const secrets: Record<string, string> = {};
          let definition: ApplicationDefinition | undefined;
          if (perService) {
            const now = structuredClone((await at.detail(app.id)).definition);
            const names = now.services.map((s) => s.name);
            const service = input.service ? now.services.find((s) => s.name === input.service) : now.services.length === 1 ? now.services[0] : undefined;
            if (!service) throw new AppError(400, "validation_error", `Say which service: ${names.join(", ")}`);
            if (input.image) service.image = input.image;
            for (const [k, v] of Object.entries(input.env ?? {})) service.env[k] = literalValue(v);
            for (const k of input.removeEnv ?? []) delete service.env[k];
            for (const k of input.generateSecrets ?? []) {
              service.env[k] = reference(k);
              secrets[k] = newSecret();
            }
            if (input.memoryMb !== undefined) service.memoryMb = input.memoryMb;
            if (input.cpuPercent !== undefined) service.cpuPercent = input.cpuPercent;
            if (input.port) {
              const wish = input.port;
              const i = service.ports.findIndex((p) => p.container === wish.container && p.protocol === (wish.protocol ?? "tcp"));
              const old = service.ports[i];
              const next = { label: old?.label ?? "", ...(await publish(env, { ...wish, port: wish.port ?? old?.host ?? undefined, web: wish.web ?? old?.web }, app.id)) };
              if (old) service.ports[i] = next;
              else service.ports.push(next);
            }
            definition = parseDefinition(now);
          }
          const d = await at.update(
            app.id,
            { ...(input.name ? { name: input.name } : {}), ...(input.description === undefined ? {} : { description: input.description }), ...(input.startsWithComputer === undefined ? {} : { autoStart: input.startsWithComputer }), ...(definition ? { definition } : {}), ...(Object.keys(secrets).length ? { secrets } : {}) },
            env.actor,
          );
          return { ok: true, ...brief(d), ...(perService ? { note: "Applied in the background. Check application_status in a moment." } : {}) };
        },
      };
    },
  }),
  tool({
    name: "check_application_updates",
    group: "applications",
    description: "Look whether newer images are available for an application.",
    input: z.object({ application: applicationField }),
    async prepare(input, env) {
      await allow(env, "application.configure");
      const app = await resolve(env, input.application);
      return {
        title: `Look for updates of ${app.name}`,
        risk: "read",
        run: async () => {
          const at = await backend(env, app);
          await at.checkUpdates(app.id);
          return { updateAvailable: (await at.summary(app.id)).updateAvailable };
        },
      };
    },
  }),
  tool({
    name: "update_application",
    group: "applications",
    description: "Install the newer images of a running application. Its data is backed up first where possible, and the previous version comes back if the new one doesn't start.",
    input: z.object({ application: applicationField }),
    async prepare(input, env) {
      await allow(env, "application.configure");
      const app = await resolve(env, input.application);
      return {
        title: `Update ${app.name}`,
        risk: "risky",
        run: async () => {
          await (await backend(env, app)).startUpdate(app.id, env.actor);
          return { ok: true, note: "Updating in the background. Check application_status in a moment." };
        },
      };
    },
  }),
  tool({
    name: "list_application_backups",
    group: "applications",
    description: "Backups of an application's data, newest first.",
    input: z.object({ application: applicationField }),
    async prepare(input, env) {
      await allow(env, "application.view");
      const app = await resolve(env, input.application);
      return {
        title: `List backups of ${app.name}`,
        risk: "read",
        run: async () =>
          (await (await backend(env, app)).backups(app.id)).slice(0, 20).map((b) => ({ kind: b.kind, status: b.status, sizeBytes: b.size, error: b.error, created: new Date(b.createdAt).toISOString() })),
      };
    },
  }),
  tool({
    name: "create_application_backup",
    group: "applications",
    description: "Start a backup of an application's data. It runs in the background; list_application_backups shows when it is done.",
    input: z.object({ application: applicationField }),
    async prepare(input, env) {
      await allow(env, "application.backup");
      const app = await resolve(env, input.application);
      return {
        title: `Back up ${app.name}`,
        risk: "change",
        run: async () => {
          const at = await backend(env, app);
          const d = await at.detail(app.id);
          if (!d.capabilities.backupCreate || !volumesOf(d.definition).length) throw new AppError(409, "conflict", `${app.name} keeps no data that CraftPanel can back up`);
          void at.createBackup(app.id, "manual", env.actor).catch(() => undefined);
          return { ok: true, note: "Backup started." };
        },
      };
    },
  }),
];
