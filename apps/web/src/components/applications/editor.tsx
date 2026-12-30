"use client";

import * as React from "react";
import { Dices, Plus, Trash2 } from "lucide-react";
import { Button, cn, Field, Input, NativeSelect, SegmentedControl, Switch, Textarea, Tooltip } from "@craftpanel/ui";
import {
  applicationDefinitionSchema, applicationServiceSchema, DEFAULT_APP_MEMORY_MB, DEFAULT_APP_PROCESSES, literalValue, plainValue, SECRET_NAME,
  type ApplicationDefinition, type ApplicationDefinitionInput, type ApplicationPort, type ApplicationService,
} from "@craftpanel/shared";
import { Advanced, EXPOSURE_LABEL, freePort, randomPassword, StoredValue } from "./parts";

/** One variable as a form row. `reference`: a text that contains stored values and is edited as written. */
interface EnvRow { id: number; name: string; kind: "text" | "secret" | "reference"; value: string; secret: string | null }
/** A service while it is edited: only what needs another shape than the definition. */
export interface ServiceDraft { base: ApplicationService; env: EnvRow[]; command: string; entrypoint: string }
export type Draft = ServiceDraft[];

let nextRow = 1;
const REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]{0,63})\}$/;

export function toDraft(d: ApplicationDefinition): Draft {
  return d.services.map((s) => ({
    base: s, command: (s.command ?? []).join("\n"), entrypoint: (s.entrypoint ?? []).join("\n"),
    env: Object.entries(s.env).map(([name, value]) => {
      const secret = REFERENCE.exec(value)?.[1] ?? null;
      const plain = plainValue(value);
      return { id: nextRow++, name, secret, kind: secret ? "secret" as const : plain === null ? "reference" as const : "text" as const, value: secret ? "" : (plain ?? value) };
    }),
  }));
}

/** An empty service for an image. */
export const newService = (image: string, name: string): ApplicationService => applicationServiceSchema.parse({ image, name });

const lines = (text: string, was: string[] | null) => {
  // Arguments with line breaks can't be edited line by line; untouched ones stay as they are.
  if (was && was.join("\n") === text) return was;
  const out = text.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "");
  return out.length ? out : null;
};

/** The definition and the newly typed secret values, or what is wrong with the form. */
export function fromDraft(draft: Draft, stored: string[] = []): { definition: ApplicationDefinition; secrets: Record<string, string> } | { error: string } {
  const secrets: Record<string, string> = {};
  const taken = new Set([...stored, ...draft.flatMap((s) => s.env.map((e) => e.secret ?? ""))]);
  for (const s of draft) {
    const names = s.env.map((e) => e.name.trim()).filter(Boolean);
    const twice = names.find((n, i) => names.indexOf(n) !== i);
    if (twice) return { error: `The variable ${twice} is listed twice` };
  }
  const services: ApplicationDefinitionInput["services"] = [];
  for (const s of draft) {
    const env: Record<string, string> = {};
    for (const e of s.env) {
      const name = e.name.trim();
      if (!name && !e.value) continue;
      if (!name) return { error: "A variable has no name" };
      if (e.kind === "text") env[name] = literalValue(e.value);
      else if (e.kind === "reference") env[name] = e.value;
      else {
        let key = e.secret;
        if (!key) {
          if (!e.value) return { error: `Enter a value for ${name}` };
          const wish = name.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 56);
          key = SECRET_NAME.test(wish) ? wish : `V_${wish}`;
          for (let n = 2; taken.has(key); n++) key = `${wish}_${n}`;
          taken.add(key);
        }
        if (e.value) secrets[key] = e.value;
        env[name] = `\${${key}}`;
      }
    }
    services.push({ ...s.base, env, command: lines(s.command, s.base.command), entrypoint: lines(s.entrypoint, s.base.entrypoint) });
  }
  const parsed = applicationDefinitionSchema.safeParse({ services });
  if (parsed.success) return { definition: parsed.data, secrets };
  const issue = parsed.error.issues[0]!;
  const where = issue.path.filter((p): p is string => typeof p === "string" && p !== "services").map((p) => WORDS[p] ?? p).join(", ");
  return { error: where ? `${issue.message} (${where})` : issue.message };
}
const WORDS: Record<string, string> = { env: "variables", ports: "ports", host: "port on this computer", container: "port", volumes: "storage", image: "image", memoryMb: "memory", cpuPercent: "CPU", path: "folder", name: "name", stopGraceSeconds: "stop time", user: "user" };

/** The form for everything an application consists of. Several services are edited one at a time. */
export function DefinitionEditor({ draft, onChange, applicationId, platform, limits = true, hostFolders = [], suggestions = [] }: {
  draft: Draft;
  onChange: (d: Draft) => void;
  applicationId?: string;
  /** The connected platform it runs on, by name; that one decides about ports on its side and keeps the secrets. */
  platform?: string;
  limits?: boolean;
  /** Folders of this computer the administrator allows. */
  hostFolders?: string[];
  /** Variables the image knows. */
  suggestions?: string[];
}) {
  const [at, setAt] = React.useState(0);
  const i = Math.min(at, draft.length - 1);
  const service = draft[i]!;
  const set = (next: ServiceDraft) => onChange(draft.map((s, j) => (j === i ? next : s)));
  return (
    <div className="space-y-8">
      {draft.length > 1 && (
        <div className="space-y-2">
          <p id="which-service" className="text-[13px] font-medium">Service</p>
          {draft.length <= 4 ? (
            <SegmentedControl aria-labelledby="which-service" value={i} onValueChange={setAt} options={draft.map((s, j) => ({ value: j, label: s.base.name }))} className="max-w-full overflow-x-auto" />
          ) : (
            <NativeSelect aria-labelledby="which-service" value={i} onChange={(e) => setAt(Number(e.target.value))} className="max-w-xs">
              {draft.map((s, j) => <option key={s.base.name} value={j}>{s.base.name}</option>)}
            </NativeSelect>
          )}
        </div>
      )}
      <ServiceForm key={i} service={service} onChange={set} applicationId={applicationId} platform={platform} limits={limits || !!platform} hostFolders={platform ? [] : hostFolders} suggestions={suggestions} />
    </div>
  );
}

function Group({ title, help, action, children }: { title: string; help?: React.ReactNode; action?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <fieldset className="min-w-0 space-y-3">
      <div className="flex items-end justify-between gap-4">
        <div>
          <legend className="text-[13px] font-medium">{title}</legend>
          {help && <p className="text-xs text-muted-foreground">{help}</p>}
        </div>
        {action}
      </div>
      {children}
    </fieldset>
  );
}

const RemoveRow = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <Button type="button" variant="ghost" size="icon-sm" className="mt-0.5" aria-label={label} onClick={onClick}><Trash2 /></Button>
);

function ServiceForm({ service, onChange, applicationId, platform, limits, hostFolders, suggestions }: { service: ServiceDraft; onChange: (s: ServiceDraft) => void; applicationId?: string; platform?: string; limits: boolean; hostFolders: string[]; suggestions: string[] }) {
  const id = React.useId();
  const s = service.base;
  const ownCheck = React.useRef(s.healthcheck === "none" ? null : s.healthcheck);
  const latest = React.useRef(service);
  latest.current = service;
  const base = (patch: Partial<ApplicationService>) => onChange({ ...latest.current, base: { ...latest.current.base, ...patch } });
  const replace = <T,>(list: T[], at: number, patch: Partial<T>) => list.map((x, j) => (j === at ? { ...x, ...patch } : x));

  const setExposure = async (at: number, exposure: ApplicationPort["exposure"]) => {
    const p = s.ports[at]!;
    const host = exposure === "internal" ? null : (p.host ?? p.container);
    base({ ports: replace(s.ports, at, { exposure, host, web: exposure !== "internal" && p.web }) });
    if (platform || exposure === "internal" || p.host !== null) return;
    const free = await freePort(p.container, p.protocol, applicationId);
    const now = latest.current.base.ports;
    // Only if nobody typed something else meanwhile.
    if (now[at]?.container === p.container && now[at]?.host === host) base({ ports: replace(now, at, { host: free }) });
  };
  const env = (at: number, patch: Partial<EnvRow>) => onChange({ ...service, env: replace(service.env, at, patch) });

  return (
    <div className="space-y-8">
      <Group title="Ports" help={platform ? `Which ports can be reached. ${platform} decides where they answer.` : "Who can reach the application, and where."} action={<Button type="button" size="xs" variant="secondary" onClick={() => base({ ports: [...s.ports, { container: 8080, protocol: "tcp", host: null, exposure: "internal", label: "", web: false }] })}><Plus /> Add port</Button>}>
        {!s.ports.length && <p className="text-[13px] text-muted-foreground">No ports. Fine for programs that only connect outwards, such as a bot.</p>}
        <ul className="divide-y divide-border rounded-lg border border-border empty:hidden">
          {s.ports.map((p, j) => (
            <li key={j} className={cn("grid grid-cols-2 items-end gap-3 p-3", platform ? "sm:grid-cols-[6.5rem_5.5rem_minmax(0,1fr)_auto]" : "sm:grid-cols-[6.5rem_5.5rem_minmax(0,1fr)_7rem_auto]")}>
              <Field label="Port inside" htmlFor={`${id}-in-${j}`}>
                <Input id={`${id}-in-${j}`} type="number" min={1} max={65535} value={p.container || ""} onChange={(e) => { const container = Number(e.target.value); base({ ports: replace(s.ports, j, { container, ...(platform && p.host !== null ? { host: container } : {}) }) }); }} />
              </Field>
              <Field label="Type" htmlFor={`${id}-pr-${j}`}>
                <NativeSelect id={`${id}-pr-${j}`} value={p.protocol} onChange={(e) => base({ ports: replace(s.ports, j, { protocol: e.target.value as "tcp" | "udp", web: false }) })}>
                  <option value="tcp">TCP</option>
                  <option value="udp">UDP</option>
                </NativeSelect>
              </Field>
              <Field label="Reachable from" htmlFor={`${id}-ex-${j}`} className="col-span-2 sm:col-span-1">
                <NativeSelect id={`${id}-ex-${j}`} value={platform && p.exposure !== "internal" ? "local" : p.exposure} onChange={(e) => void setExposure(j, e.target.value as ApplicationPort["exposure"])}>
                  {platform
                    ? <><option value="internal">{EXPOSURE_LABEL.internal}</option><option value="local">{platform}&apos;s network</option></>
                    : (["internal", "local", "network"] as const).map((x) => <option key={x} value={x}>{EXPOSURE_LABEL[x]}</option>)}
                </NativeSelect>
              </Field>
              {!platform && <Field label="On port" htmlFor={`${id}-out-${j}`}>
                <Input id={`${id}-out-${j}`} type="number" min={1} max={65535} disabled={p.exposure === "internal"} value={p.host || ""} onChange={(e) => base({ ports: replace(s.ports, j, { host: Number(e.target.value) }) })} />
              </Field>}
              <div className={cn("flex justify-end", platform && "col-span-2 sm:col-span-1")}><RemoveRow label={`Remove port ${p.container}`} onClick={() => base({ ports: s.ports.filter((_, k) => k !== j) })} /></div>
              {p.protocol === "tcp" && p.exposure !== "internal" && (
                <label className="col-span-full flex items-center gap-2 text-[13px] text-muted-foreground">
                  <input type="checkbox" className="accent-foreground" checked={p.web} onChange={(e) => base({ ports: replace(s.ports, j, { web: e.target.checked }) })} />
                  This is a page to open in the browser
                </label>
              )}
            </li>
          ))}
        </ul>
        {!platform && s.ports.some((p) => p.exposure === "network") && <p className="text-xs text-muted-foreground">Docker opens network ports past this computer's own firewall (ufw). Choose “This computer” for anything that only your servers use, such as a database.</p>}
      </Group>

      <Group title="Storage" help="Folders that are kept when the application is updated, and that backups contain." action={<Button type="button" size="xs" variant="secondary" onClick={() => base({ volumes: [...s.volumes, { name: freeName(s.volumes.map((v) => v.name)), path: "", readOnly: false }] })}><Plus /> Add folder</Button>}>
        {!s.volumes.length && <p className="text-[13px] text-muted-foreground">Nothing is kept: whatever the application writes is gone after an update.</p>}
        {s.volumes.map((v, j) => (
          <div key={j} className="flex items-start gap-2">
            <Input aria-label="Folder inside the application" placeholder="/data" value={v.path} onChange={(e) => base({ volumes: replace(s.volumes, j, { path: e.target.value }) })} className="min-w-0 flex-1 font-mono text-[13px]" />
            <Input aria-label="Name of the storage" value={v.name} onChange={(e) => base({ volumes: replace(s.volumes, j, { name: e.target.value }) })} className="w-32 sm:w-44" />
            <RemoveRow label={`Remove ${v.path || v.name}`} onClick={() => base({ volumes: s.volumes.filter((_, k) => k !== j) })} />
          </div>
        ))}
      </Group>

      <Group title="Variables" help="Settings the image reads when it starts. Turn on “Secret” for passwords and tokens: they are stored encrypted." action={<Button type="button" size="xs" variant="secondary" onClick={() => onChange({ ...service, env: [...service.env, { id: nextRow++, name: "", kind: "text", value: "", secret: null }] })}><Plus /> Add variable</Button>}>
        <datalist id={`${id}-env`}>{suggestions.map((n) => <option key={n} value={n} />)}</datalist>
        {service.env.map((e, j) => (
          <div key={e.id} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-start gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto_auto]">
            <Input aria-label="Variable name" list={`${id}-env`} placeholder="NAME" value={e.name} onChange={(x) => env(j, { name: x.target.value })} className="font-mono text-[13px]" />
            <div className="order-last col-span-full min-w-0 sm:order-none sm:col-span-1">
              <Input
                aria-label={`Value of ${e.name || "the variable"}`}
                type={e.kind === "secret" ? "password" : "text"}
                autoComplete="off"
                placeholder={e.kind === "secret" && e.secret ? "Stored. Type to replace it" : "Value"}
                value={e.value}
                onChange={(x) => env(j, { value: x.target.value })}
                className="font-mono text-[13px]"
              />
              {e.kind === "secret" && e.secret && applicationId && !platform && <div className="mt-1 text-xs"><StoredValue applicationId={applicationId} name={e.secret} /></div>}
              {e.kind === "reference" && <p className="mt-1 text-xs text-muted-foreground">Contains stored values such as {"${NAME}"}.</p>}
            </div>
            {e.kind === "reference" ? <span /> : (
              <label className="flex h-9 items-center gap-2 text-xs text-muted-foreground">
                <Switch checked={e.kind === "secret"} disabled={!!e.secret} onCheckedChange={(on) => env(j, { kind: on ? "secret" : "text" })} aria-label={`${e.name || "Variable"} is secret`} />
                Secret
              </label>
            )}
            <RemoveRow label={`Remove ${e.name || "variable"}`} onClick={() => onChange({ ...service, env: service.env.filter((_, k) => k !== j) })} />
          </div>
        ))}
      </Group>

      <Group title="Limits" help={platform ? "The application can't use more than this." : limits ? "Protects your game servers: the application can't use more than this." : "This computer's Docker can't enforce limits."}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Memory (MB)" htmlFor={`${id}-mem`} help={s.memoryMb === 0 ? "No limit" : platform ? undefined : "0 for no limit"}>
            <Input id={`${id}-mem`} type="number" min={0} step={128} disabled={!limits} placeholder={String(DEFAULT_APP_MEMORY_MB)} value={s.memoryMb ?? ""} onChange={(e) => base({ memoryMb: e.target.value === "" ? null : Number(e.target.value) })} />
          </Field>
          <Field label="CPU cores" htmlFor={`${id}-cpu`} help={platform ? undefined : "Empty for no limit"}>
            <Input id={`${id}-cpu`} type="number" min={0.05} step={0.25} disabled={!limits} placeholder={platform ? "Default" : "No limit"} value={s.cpuPercent === null ? "" : s.cpuPercent / 100} onChange={(e) => base({ cpuPercent: e.target.value === "" ? null : Math.round(Number(e.target.value) * 100) })} />
          </Field>
        </div>
      </Group>

      <Advanced>
        <Field label="Image" htmlFor={`${id}-image`} help="With a tag such as mariadb:11.8, CraftPanel tells you when that tag has an update.">
          <Input id={`${id}-image`} value={s.image} onChange={(e) => base({ image: e.target.value.trim() })} className="font-mono text-[13px]" />
        </Field>
        <Field label="Command" htmlFor={`${id}-cmd`} help="One argument per line. Empty for what the image starts by itself.">
          <Textarea id={`${id}-cmd`} rows={2} value={service.command} onChange={(e) => onChange({ ...service, command: e.target.value })} className="font-mono text-[13px]" />
        </Field>
        {(!platform || service.entrypoint) && <Field label="Entrypoint" htmlFor={`${id}-entry`} help="One argument per line. Empty for the image's own.">
          <Textarea id={`${id}-entry`} rows={2} value={service.entrypoint} onChange={(e) => onChange({ ...service, entrypoint: e.target.value })} className="font-mono text-[13px]" />
        </Field>}
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="User" htmlFor={`${id}-user`} help="Such as 1000:1000">
            <Input id={`${id}-user`} value={s.user ?? ""} placeholder="Image's own" onChange={(e) => base({ user: e.target.value.trim() || null })} className="font-mono text-[13px]" />
          </Field>
          <Field label="Time to stop (s)" htmlFor={`${id}-stop`} help="Then it is ended by force">
            <Input id={`${id}-stop`} type="number" min={1} max={600} value={s.stopGraceSeconds || ""} onChange={(e) => base({ stopGraceSeconds: Number(e.target.value) })} />
          </Field>
          <Field label="Processes" htmlFor={`${id}-pids`} help={platform ? undefined : "0 for no limit"}>
            <Input id={`${id}-pids`} type="number" min={0} placeholder={String(DEFAULT_APP_PROCESSES)} value={s.processes ?? ""} onChange={(e) => base({ processes: e.target.value === "" ? null : Number(e.target.value) })} />
          </Field>
        </div>
        <SwitchRow label="Read-only file system" help="The application can write only to its storage." checked={s.readOnlyRoot} onChange={(readOnlyRoot) => base({ readOnlyRoot })} />
        <SwitchRow label="Health check" help="Tells CraftPanel whether the application really works, for example after an update." checked={s.healthcheck !== "none"} onChange={(on) => base({ healthcheck: on ? ownCheck.current : "none" })} />
        {(hostFolders.length > 0 || s.hostFolders.length > 0) && (
          <Group title="Folders of this computer" help={`Allowed below: ${hostFolders.join(", ") || "none"}. Not part of backups.`} action={<Button type="button" size="xs" variant="secondary" onClick={() => base({ hostFolders: [...s.hostFolders, { source: hostFolders[0] ?? "", path: "", readOnly: true }] })}><Plus /> Add</Button>}>
            {s.hostFolders.map((f, j) => (
              <div key={j} className="flex flex-wrap items-center gap-2">
                <Input aria-label="Folder on this computer" value={f.source} onChange={(e) => base({ hostFolders: replace(s.hostFolders, j, { source: e.target.value }) })} className="min-w-40 flex-1 font-mono text-[13px]" />
                <Input aria-label="Folder inside the application" placeholder="/media" value={f.path} onChange={(e) => base({ hostFolders: replace(s.hostFolders, j, { path: e.target.value }) })} className="min-w-40 flex-1 font-mono text-[13px]" />
                <label className="flex items-center gap-2 text-xs text-muted-foreground"><Switch checked={!f.readOnly} onCheckedChange={(w) => base({ hostFolders: replace(s.hostFolders, j, { readOnly: !w }) })} /> May write</label>
                <RemoveRow label={`Remove ${f.source}`} onClick={() => base({ hostFolders: s.hostFolders.filter((_, k) => k !== j) })} />
              </div>
            ))}
          </Group>
        )}
      </Advanced>
    </div>
  );
}

function SwitchRow({ label, help, checked, onChange }: { label: string; help: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <p className="text-[13px] font-medium">{label}</p>
        <p className="text-xs text-muted-foreground">{help}</p>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={label} />
    </div>
  );
}

function freeName(taken: string[]): string {
  let name = "data";
  for (let n = 2; taken.includes(name); n++) name = `data${n}`;
  return name;
}

/** A password field with a suggestion. */
export function PasswordInput({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="flex gap-2">
      <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono text-[13px]" />
      <Tooltip content="Suggest a password">
        <Button type="button" variant="secondary" size="icon" aria-label="Suggest a password" onClick={() => onChange(randomPassword())}><Dices /></Button>
      </Tooltip>
    </div>
  );
}
