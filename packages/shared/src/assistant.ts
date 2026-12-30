import { z } from "zod";
import { ROLES, type Role } from "./roles";

// The optional AI assistant: the owner brings an API key for a model provider, and users ask in plain language.
// The assistant acts through tools with the asking user's own permissions; changes wait for approval.

/**
 * Anthropic speaks its Messages API; every other provider speaks Chat Completions at its own address.
 * "openai-compatible" is any other Chat Completions API, at a base URL the owner enters.
 */
export const ASSISTANT_PROVIDERS = ["anthropic", "openai", "deepseek", "gemini", "openrouter", "mistral", "groq", "ollama", "lmstudio", "openai-compatible"] as const;
export type AssistantProvider = (typeof ASSISTANT_PROVIDERS)[number];

export interface AssistantProviderInfo {
  label: string;
  /** One line under the name in the provider picker. */
  note: string;
  /** "" = pick one from the provider's model list. */
  defaultModel: string;
  /** "" = the owner has to enter one. */
  defaultBaseUrl: string;
  keyRequired: boolean;
  /** Runs on the owner's own machine: no key, nothing leaves the network. */
  local: boolean;
  /** Where to create an API key. */
  keyUrl: string | null;
  keyPlaceholder: string;
}

export const ASSISTANT_PROVIDER_INFO: Record<AssistantProvider, AssistantProviderInfo> = {
  anthropic: { label: "Anthropic", note: "Claude", defaultModel: "claude-opus-5-5", defaultBaseUrl: "https://api.anthropic.com", keyRequired: true, local: false, keyUrl: "https://console.anthropic.com/settings/keys", keyPlaceholder: "sk-ant-…" },
  openai: { label: "OpenAI", note: "GPT models", defaultModel: "", defaultBaseUrl: "https://api.openai.com/v1", keyRequired: true, local: false, keyUrl: "https://platform.openai.com/api-keys", keyPlaceholder: "sk-…" },
  deepseek: { label: "DeepSeek", note: "DeepSeek chat and reasoner", defaultModel: "deepseek-chat", defaultBaseUrl: "https://api.deepseek.com/v1", keyRequired: true, local: false, keyUrl: "https://platform.deepseek.com/api_keys", keyPlaceholder: "sk-…" },
  gemini: { label: "Google Gemini", note: "Gemini via its OpenAI endpoint", defaultModel: "", defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyRequired: true, local: false, keyUrl: "https://aistudio.google.com/apikey", keyPlaceholder: "AIza…" },
  openrouter: { label: "OpenRouter", note: "Many models, one key", defaultModel: "", defaultBaseUrl: "https://openrouter.ai/api/v1", keyRequired: true, local: false, keyUrl: "https://openrouter.ai/settings/keys", keyPlaceholder: "sk-or-…" },
  mistral: { label: "Mistral", note: "Mistral and Codestral", defaultModel: "", defaultBaseUrl: "https://api.mistral.ai/v1", keyRequired: true, local: false, keyUrl: "https://console.mistral.ai/api-keys", keyPlaceholder: "API key" },
  groq: { label: "Groq", note: "Fast open models", defaultModel: "", defaultBaseUrl: "https://api.groq.com/openai/v1", keyRequired: true, local: false, keyUrl: "https://console.groq.com/keys", keyPlaceholder: "gsk_…" },
  ollama: { label: "Ollama", note: "On this computer, no key", defaultModel: "", defaultBaseUrl: "http://localhost:11434/v1", keyRequired: false, local: true, keyUrl: null, keyPlaceholder: "" },
  lmstudio: { label: "LM Studio", note: "On this computer, no key", defaultModel: "", defaultBaseUrl: "http://localhost:1234/v1", keyRequired: false, local: true, keyUrl: null, keyPlaceholder: "" },
  "openai-compatible": { label: "Other", note: "Any OpenAI-compatible API", defaultModel: "", defaultBaseUrl: "", keyRequired: false, local: false, keyUrl: null, keyPlaceholder: "Optional" },
};

/** Tool groups the owner can switch on or off. Each tool still checks the user's permission. */
export const ASSISTANT_TOOL_GROUPS = ["servers", "console", "players", "plugins", "backups", "schedules", "settings", "files", "applications"] as const;
export type AssistantToolGroup = (typeof ASSISTANT_TOOL_GROUPS)[number];

export const ASSISTANT_TOOL_GROUP_INFO: Record<AssistantToolGroup, { label: string; description: string }> = {
  servers: { label: "Servers", description: "Status, performance, start, stop and restart" },
  console: { label: "Console", description: "Read the console and send commands" },
  players: { label: "Players", description: "Online players, whitelist, operators, kicks and bans" },
  plugins: { label: "Plugins and mods", description: "List installed add-ons, search and install from Modrinth" },
  backups: { label: "Backups", description: "List backups and create new ones" },
  schedules: { label: "Automation", description: "List and create scheduled tasks" },
  settings: { label: "Server settings", description: "Read and change server.properties" },
  files: { label: "Files", description: "List, read and write text files in a server folder" },
  applications: { label: "Applications", description: "Status, logs, start and stop, new applications, settings, updates and backups" },
};

/**
 * "always": every change waits for the user's approval. "risky": routine changes (start, restart, a backup,
 * adding someone to the whitelist) run at once; anything that can lose data, lock people out or run code still asks.
 */
export const ASSISTANT_APPROVAL_MODES = ["always", "risky"] as const;
export type AssistantApprovalMode = (typeof ASSISTANT_APPROVAL_MODES)[number];

export interface AssistantSettings {
  enabled: boolean;
  provider: AssistantProvider;
  model: string;
  /** "" = the provider's default endpoint. */
  baseUrl: string;
  apiKey: string;
  approval: AssistantApprovalMode;
  toolGroups: AssistantToolGroup[];
  /** Lowest role that may use the assistant (on any server). */
  minRole: Role;
  /** Model calls per request before the assistant has to stop and answer. */
  maxSteps: number;
  /** Show what the model thought between its steps, for models that tell. */
  showThoughts: boolean;
  /** Extra guidance added to the system prompt, e.g. house rules for the community. */
  instructions: string;
}

export const ASSISTANT_DEFAULTS: AssistantSettings = {
  enabled: false,
  provider: "anthropic",
  model: ASSISTANT_PROVIDER_INFO.anthropic.defaultModel,
  baseUrl: "",
  apiKey: "",
  approval: "always",
  toolGroups: [...ASSISTANT_TOOL_GROUPS].filter((g) => g !== "files"),
  minRole: "operator",
  maxSteps: 10,
  showThoughts: true,
  instructions: "",
};

/**
 * Stored settings with everything newer versions added. Settings from before the assistant knew applications get that
 * area too, unless the owner had taken away one of the usual ones.
 */
export function withAssistantDefaults(stored: Partial<AssistantSettings> | undefined): AssistantSettings {
  const s = { ...ASSISTANT_DEFAULTS, ...stored };
  const older = !!stored?.toolGroups && stored.showThoughts === undefined;
  if (older && ASSISTANT_DEFAULTS.toolGroups.every((g) => g === "applications" || s.toolGroups.includes(g)) && !s.toolGroups.includes("applications")) s.toolGroups = [...s.toolGroups, "applications"];
  return s;
}

export const assistantSettingsSchema = z.object({
  enabled: z.boolean(),
  provider: z.enum(ASSISTANT_PROVIDERS),
  model: z.string().trim().max(200),
  baseUrl: z
    .string()
    .trim()
    .max(500)
    .refine((s) => s === "" || /^https?:\/\/[^\s]+$/i.test(s), "Enter an http(s) URL"),
  apiKey: z.string().trim().max(500),
  approval: z.enum(ASSISTANT_APPROVAL_MODES),
  toolGroups: z.array(z.enum(ASSISTANT_TOOL_GROUPS)).max(ASSISTANT_TOOL_GROUPS.length),
  minRole: z.enum(ROLES),
  maxSteps: z.number().int().min(1).max(30),
  showThoughts: z.boolean().default(true),
  instructions: z.string().max(4000),
});

export const assistantMessageSchema = z.object({
  /** Omit to start a new conversation. */
  conversationId: z.string().max(64).optional(),
  /** The server the user has open; the assistant treats it as "this server". */
  serverId: z.string().max(64).nullable().optional(),
  message: z.string().trim().min(1).max(4000),
});

export const assistantDecisionSchema = z.object({
  toolCallId: z.string().max(200),
  approve: z.boolean(),
});

/** Live cards the assistant can put into the conversation; the dashboard fills them with current data. */
export const ASSISTANT_CARDS = ["status", "performance", "players", "console", "backups"] as const;
export type AssistantCard = (typeof ASSISTANT_CARDS)[number];

/** A live card about an application instead of a server. */
export interface AssistantApplicationEmbed {
  card: "application";
  applicationId: string;
  name: string;
}

export interface AssistantServerEmbed {
  card: AssistantCard;
  serverId: string;
  serverName: string;
  /** Console card: only lines containing this text. */
  filter?: string;
}

export type AssistantEmbed = AssistantServerEmbed | AssistantApplicationEmbed;

export type AssistantRisk = "read" | "change" | "risky";
export type AssistantToolState = "waiting" | "running" | "done" | "failed" | "rejected";

export type AssistantItem =
  | { kind: "user"; text: string; at: number }
  /** `streaming`: the model is still writing this answer. */
  | { kind: "assistant"; text: string; at: number; streaming?: boolean }
  /** What the model thought, as far as it tells: a summary, or nothing but the time it took. */
  | { kind: "thought"; text: string; at: number; ms?: number; streaming?: boolean }
  | {
      kind: "tool";
      id: string;
      name: string;
      /** Plain-language description of what the call does, e.g. "Restart survival". */
      title: string;
      input: Record<string, unknown>;
      risk: AssistantRisk;
      state: AssistantToolState;
      /** The result, or what went wrong; shown when the step is opened. */
      result?: string;
      /** The result in a few words, e.g. "TPS 19.8". */
      brief?: string;
      /** How long it took. */
      ms?: number;
      /** A live card the dashboard draws in the conversation (the show_card tool). */
      embed?: AssistantEmbed;
      at: number;
    }
  | { kind: "error"; text: string; at: number };

export interface AssistantConversationView {
  id: string;
  serverId: string | null;
  /** "awaiting": a change waits for approval; "running": the model or a tool is working. */
  status: "idle" | "running" | "awaiting";
  items: AssistantItem[];
  updatedAt: number;
  /** Number of the last event this view contains; see AssistantEvent. */
  seq: number;
}

/**
 * What changed in a conversation, in order. Items are only added or replaced, never removed, so `index` stays valid.
 */
export type AssistantChange =
  | { type: "item.add" | "item.update"; index: number; item: AssistantItem }
  /** More text of an answer or a thought. */
  | { type: "item.delta"; index: number; text: string };

/** The changes of a short moment. `seq` counts up by one; whoever misses a number loads the conversation again. */
export interface AssistantEvent {
  id: string;
  seq: number;
  status: AssistantConversationView["status"];
  updatedAt: number;
  changes: AssistantChange[];
}

/** The conversation with an event applied; null when events in between are missing. */
export function applyAssistantEvent(view: AssistantConversationView, event: AssistantEvent): AssistantConversationView | null {
  if (event.id !== view.id || event.seq <= view.seq) return view;
  if (event.seq !== view.seq + 1) return null;
  const items = [...view.items];
  for (const c of event.changes) {
    if (c.type !== "item.delta") { items[c.index] = c.item; continue; }
    const item = items[c.index];
    if (item?.kind !== "assistant" && item?.kind !== "thought") return null;
    items[c.index] = { ...item, text: item.text + c.text };
  }
  return { ...view, items, status: event.status, updatedAt: event.updatedAt, seq: event.seq };
}

/** What the dashboard needs to know to show (or hide) the assistant. */
export interface AssistantStatus {
  enabled: boolean;
  /** Configured and allowed for this user. */
  available: boolean;
  provider: AssistantProvider;
  model: string;
  approval: AssistantApprovalMode;
  reason: string | null;
}

/** The dashboard page where people do themselves what a tool does. */
export const ASSISTANT_TOOL_PAGES: Record<string, string> = {
  list_servers: "Servers", server_status: "Overview", show_card: "Overview", server_power: "Overview",
  read_console: "Console", run_command: "Console",
  list_players: "Players", player_action: "Players",
  list_plugins: "Plugins", search_plugins: "Plugins", install_plugin: "Plugins",
  list_backups: "Backups", create_backup: "Backups",
  list_schedules: "Automation", create_schedule: "Automation",
  read_properties: "Settings", update_properties: "Settings",
  list_files: "Files", read_file: "Files", write_file: "Files",
  list_applications: "Applications", application_status: "Applications", show_application: "Applications", read_application_logs: "Applications",
  application_power: "Applications", list_application_templates: "Applications", create_application: "Applications", update_application_settings: "Applications",
  check_application_updates: "Applications", update_application: "Applications", list_application_backups: "Applications", create_application_backup: "Applications",
};

const TOOL_NAME = new RegExp(`(\`?)/?\\b(${Object.keys(ASSISTANT_TOOL_PAGES).join("|")})\\b(?:\\(\\))?\\1`, "g");

/** Smaller models recommend the assistant's internal tools as if they were commands; people get the page's name instead. */
export const withoutToolNames = (text: string) => text.replace(TOOL_NAME, (_, _tick, name: string) => `“${ASSISTANT_TOOL_PAGES[name]}”`);
