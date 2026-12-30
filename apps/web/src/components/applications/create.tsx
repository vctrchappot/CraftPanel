"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, ExternalLink, FileUp, Search } from "lucide-react";
import { Button, Callout, ChoiceCard, Field, Input, PageHeader, SegmentedControl, Textarea } from "@craftpanel/ui";
import { applicationDefinitionSchema, BLUEPRINTS, fromBlueprint, LOCAL_HOST, parseImage, type ApplicationCreateInput, type ApplicationDetail, type Blueprint, type ComposeImport, type HostIssue, type ImageInfo } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useAction, useApplications, useApplicationsState } from "@/lib/queries";
import { ApplicationsGate } from "./list";
import { DefinitionEditor, fromDraft, newService, PasswordInput, toDraft, type Draft } from "./editor";
import { Advanced, ApplicationIcon, freePort, randomPassword } from "./parts";
import { Issues, PlacePicker, useIssues, usePlace, type Place } from "./place";

type Way = "template" | "image" | "compose";

export function CreateApplication() {
  return <ApplicationsGate><Create /></ApplicationsGate>;
}

function Create() {
  const [way, setWay] = React.useState<Way>("template");
  const state = useApplicationsState();
  const can = useCan("application.create");
  const [place, setPlace] = usePlace(state.data);
  if (!can) return <Callout variant="warning" title="Only administrators can create applications" />;
  return (
    <div className="mx-auto max-w-3xl space-y-8">
      <PageHeader title="New application" description="It runs in a container of its own, separate from your game servers and their files." />
      <PlacePicker state={state.data} place={place} onChange={setPlace} />
      <div className="max-w-full overflow-x-auto">
        <SegmentedControl aria-label="Start from" value={way} onValueChange={setWay} options={[{ value: "template", label: "For your servers" }, { value: "image", label: "From an image" }, { value: "compose", label: "From Compose" }]} />
      </div>
      {way === "template" && <FromTemplate place={place} />}
      {way === "image" && <FromImage place={place} />}
      {way === "compose" && <FromCompose place={place} />}
    </div>
  );
}

function useCreate() {
  const router = useRouter();
  return useAction((input: Partial<ApplicationCreateInput>) => api.post<ApplicationDetail>("/api/applications", input), {
    invalidate: [["applications"]],
    onSuccess: (a) => router.push(`/application/?id=${a.id}`),
  });
}

/** A name nobody uses yet. */
function useName(wish: string) {
  const applications = useApplications();
  const [typed, setTyped] = React.useState<string | null>(null);
  let free = wish;
  for (let n = 2; applications.data?.some((a) => a.name.toLowerCase() === free.toLowerCase()); n++) free = `${wish} ${n}`;
  return [typed ?? free, setTyped] as const;
}

function NameField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return <Field label="Name" htmlFor="app-name"><Input id="app-name" value={value} onChange={(e) => onChange(e.target.value)} maxLength={48} /></Field>;
}

const at = (place: Place) => ({ host: place.host?.id ?? LOCAL_HOST, node: place.node });

function Submit({ create, place, issues, disabled, error }: { create: ReturnType<typeof useCreate>; place: Place; issues: HostIssue[]; disabled?: boolean; error?: string | null }) {
  return (
    <div className="space-y-3 border-t border-border pt-5">
      {place.host && <Issues host={place.host.name} issues={issues} />}
      {place.host?.features.includes("approval") && !issues.length && <p className="text-xs text-muted-foreground">If {place.host.name} doesn&apos;t know this application yet, an administrator there has to approve it before it starts.</p>}
      {error && <p role="alert" className="text-[13px] text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button asChild variant="secondary"><Link href="/applications/">Cancel</Link></Button>
        <Button type="submit" loading={create.isPending} disabled={disabled || !place.ready || issues.length > 0}>Create application</Button>
      </div>
    </div>
  );
}

// ---- templates -----------------------------------------------------------------

function FromTemplate({ place }: { place: Place }) {
  const [id, setId] = React.useState(BLUEPRINTS[0]!.id);
  const b = BLUEPRINTS.find((x) => x.id === id)!;
  return (
    <div className="space-y-8">
      <div role="group" aria-label="Template" className="grid gap-3 sm:grid-cols-2">
        {BLUEPRINTS.map((x) => (
          <ChoiceCard key={x.id} selected={x.id === id} onClick={() => setId(x.id)} className="flex items-start gap-3">
            <ApplicationIcon blueprint={x.id} size={32} />
            <span className="min-w-0">
              <span className="block text-[13px] font-medium">{x.name}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">{x.description}</span>
            </span>
          </ChoiceCard>
        ))}
      </div>
      <TemplateForm key={id} blueprint={b} place={place} />
    </div>
  );
}

function TemplateForm({ blueprint: b, place }: { blueprint: Blueprint; place: Place }) {
  const create = useCreate();
  const [name, setName] = useName(b.name);
  const [answers, setAnswers] = React.useState<Record<string, string>>(() => Object.fromEntries(b.fields.map((f) => [f.key, f.generate ? randomPassword() : (f.default ?? "")])));
  const [memory, setMemory] = React.useState(String(b.definition.services[0]?.memoryMb ?? ""));
  const set = (key: string, value: string) => setAnswers((a) => ({ ...a, [key]: value }));
  // The usual port may be taken, by another database for example.
  React.useEffect(() => {
    for (const f of b.fields) if (f.type === "port" && f.default) void freePort(Number(f.default), f.protocol ?? "tcp").then((p) => setAnswers((a) => (a[f.key] === f.default ? { ...a, [f.key]: String(p) } : a)));
  }, [b]);
  // A platform decides itself where a port answers.
  const fields = b.fields.filter((f) => !place.host || f.type !== "port");
  const wrong = fields.find((f) => !answers[f.key] || (f.pattern && !new RegExp(f.pattern).test(answers[f.key]!)));
  const { definition, secrets } = fromBlueprint(b, place.host ? { ...answers, ...Object.fromEntries(b.fields.filter((f) => f.type === "port").map((f) => [f.key, f.default ?? ""])) } : answers, !!place.host);
  if (memory.trim()) definition.services[0]!.memoryMb = Number(memory);
  const issues = useIssues(place.host, wrong ? null : definition);
  const submit = () => {
    create.mutate({ ...at(place), name, source: "blueprint", blueprint: b.id, definition: definition as ApplicationCreateInput["definition"], secrets });
  };
  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <NameField value={name} onChange={setName} />
      <div className="grid gap-5 sm:grid-cols-2">
        {fields.map((f) => (
          <Field key={f.key} label={f.label} htmlFor={`f-${f.key}`} help={f.hint ?? (f.type === "secret" ? (place.host ? `Keep a copy: only ${place.host.name} stores it, and it can't be looked up later.` : "You can look it up later.") : undefined)} className={f.type === "secret" ? "sm:col-span-2" : undefined}>
            {f.type === "secret"
              ? <PasswordInput id={`f-${f.key}`} value={answers[f.key] ?? ""} onChange={(v) => set(f.key, v)} />
              : <Input id={`f-${f.key}`} type={f.type === "port" ? "number" : "text"} min={1} max={65535} pattern={f.pattern?.replace(/^\^|\$$/g, "")} value={answers[f.key] ?? ""} onChange={(e) => set(f.key, e.target.value)} />}
          </Field>
        ))}
      </div>
      <Advanced>
        <Field label="Memory limit (MB)" htmlFor="t-mem" help="Empty for the default of 512 MB, 0 for no limit."><Input id="t-mem" type="number" min={0} step={128} value={memory} onChange={(e) => setMemory(e.target.value)} className="max-w-48" /></Field>
        <p className="text-[13px] text-muted-foreground">Image <code className="break-all font-mono">{b.definition.services[0]!.image}</code> · <a href={b.website} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">Website <ExternalLink className="size-3" /></a></p>
      </Advanced>
      <Submit create={create} place={place} issues={issues} disabled={!name.trim() || !!wrong} />
    </form>
  );
}

// ---- image ---------------------------------------------------------------------

/** What an image says about itself as a first draft. Its ports stay on this computer until somebody decides otherwise. */
async function draftOf(info: ImageInfo, remote: boolean): Promise<Draft> {
  const service = newService(info.image, serviceName(info.image));
  const volumes = info.volumes.filter((v) => v !== "/").slice(0, 20).map((path, i) => ({ name: i ? `data${i + 1}` : "data", path, readOnly: false }));
  const ports = await Promise.all(info.ports.slice(0, 10).map(async (p) => ({ ...p, host: remote ? p.container : await freePort(p.container, p.protocol), exposure: "local" as const, label: "", web: false })));
  // Two ports may be offered the same free one.
  const used = new Set<string>();
  for (const p of ports) { while (used.has(`${p.protocol}:${p.host}`)) p.host++; used.add(`${p.protocol}:${p.host}`); }
  return toDraft({ services: [{ ...service, volumes, ports }] });
}
const serviceName = (image: string) => parseImage(image).repository.split("/").pop()!.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 40) || "app";

function FromImage({ place }: { place: Place }) {
  const [image, setImage] = React.useState("");
  const [found, setFound] = React.useState<{ info: ImageInfo; draft: Draft } | null>(null);
  const lookup = useAction(async () => {
    const info = await api.post<ImageInfo>("/api/applications/image", { image: image.trim(), host: place.host?.id ?? LOCAL_HOST });
    return { info, draft: await draftOf(info, !!place.host) };
  }, { onSuccess: setFound });
  return (
    <div className="space-y-8">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); lookup.mutate(); }}>
        <Field label="Image" htmlFor="image" help={`From Docker Hub, or with its registry: ghcr.io/owner/app:1.2. CraftPanel ${place.host ? "asks there for" : "downloads it and reads"} its ports, folders and variables.`}>
          <div className="flex gap-2">
            <Input id="image" value={image} onChange={(e) => setImage(e.target.value)} placeholder="nginx:1.29" autoComplete="off" spellCheck={false} className="font-mono text-[13px]" />
            <Button type="submit" variant={found ? "secondary" : "default"} loading={lookup.isPending} disabled={!image.trim()}>{!lookup.isPending && <Search />} Look up</Button>
          </div>
        </Field>
      </form>
      {found
        ? <DraftForm key={`${found.info.image}@${found.info.digest}`} source="image" place={place} wish={serviceName(found.info.image)} start={found.draft} suggestions={Object.keys(found.info.env)} />
        : <p className="text-[13px] text-muted-foreground">An image is a program somebody else built. Use images from authors you trust, just like plugins.</p>}
    </div>
  );
}

const NONE: string[] = [];

function DraftForm({ source, place, wish, start, suggestions, needs = NONE }: { source: "image" | "compose"; place: Place; wish: string; start: Draft; suggestions?: string[]; needs?: string[] }) {
  const create = useCreate();
  const state = useApplicationsState();
  const [name, setName] = useName(wish);
  const [draft, setDraft] = React.useState(start);
  const [values, setValues] = React.useState<Record<string, string>>({});
  const [error, setError] = React.useState<string | null>(null);
  const read = React.useMemo(() => (place.host ? fromDraft(draft, needs) : null), [place.host, draft, needs]);
  const issues = useIssues(place.host, read && "definition" in read ? read.definition : null);
  const submit = () => {
    const r = fromDraft(draft, needs);
    if ("error" in r) return setError(r.error);
    setError(null);
    create.mutate({ ...at(place), name, source, definition: r.definition, secrets: { ...values, ...r.secrets } });
  };
  return (
    <form className="space-y-8" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <NameField value={name} onChange={setName} />
      {needs.length > 0 && (
        <div className="space-y-4">
          <div>
            <h2 className="text-[13px] font-medium">Values this file asks for</h2>
            <p className="text-xs text-muted-foreground">{place.host ? `Keep a copy: only ${place.host.name} stores them, and they can't be looked up later.` : "Stored encrypted. You can look them up later."}</p>
          </div>
          {needs.map((n) => (
            <Field key={n} label={<span className="font-mono">{n}</span>} htmlFor={`need-${n}`}>
              <PasswordInput id={`need-${n}`} value={values[n] ?? ""} onChange={(v) => setValues((o) => ({ ...o, [n]: v }))} />
            </Field>
          ))}
        </div>
      )}
      <DefinitionEditor draft={draft} onChange={setDraft} suggestions={suggestions} platform={place.host?.name} limits={state.data?.engine.limits} hostFolders={state.data?.engine.hostFolders} />
      <Submit create={create} place={place} issues={issues} disabled={!name.trim() || needs.some((n) => !values[n])} error={error} />
    </form>
  );
}

// ---- compose ---------------------------------------------------------------------

/** Paste or open a Compose file and see what CraftPanel makes of it. Also used to replace an application's definition. */
export function ComposeReader({ onRead }: { onRead: (r: ComposeImport | null) => void }) {
  const [text, setText] = React.useState("");
  const [result, setResult] = React.useState<ComposeImport | null>(null);
  const file = React.useRef<HTMLInputElement>(null);
  const show = (r: ComposeImport | null) => { setResult(r); onRead(r); };
  const read = useAction(() => api.post<ComposeImport>("/api/applications/import", { text }), { onSuccess: show });
  const change = (t: string) => { setText(t); if (result) show(null); };
  return (
    <div className="space-y-4">
      <Field
        label="Compose file"
        htmlFor="compose"
        help="Nothing starts yet: CraftPanel first shows what it understood."
        aside={
          <Button type="button" variant="ghost" size="xs" onClick={() => file.current?.click()}><FileUp /> Open file</Button>
        }
      >
        <Textarea id="compose" rows={12} value={text} onChange={(e) => change(e.target.value)} spellCheck={false} placeholder={"services:\n  web:\n    image: nginx:1.29\n    ports:\n      - \"8081:80\""} className="font-mono text-[13px]" />
      </Field>
      <input ref={file} type="file" accept=".yml,.yaml,text/yaml" className="hidden" aria-hidden tabIndex={-1} onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) change(await f.text()); }} />
      {!result?.definition && <Button type="button" onClick={() => read.mutate()} loading={read.isPending} disabled={!text.trim()}>Check file</Button>}
      {!!result?.problems.length && (
        <Callout variant="danger" icon={<AlertTriangle />} title={result.problems.length === 1 ? "One thing needs changing" : `${result.problems.length} things need changing`}>
          <ul className="space-y-2">
            {result.problems.map((p, i) => (
              <li key={i} className="break-words">
                {p.line !== null && <span className="mr-1.5 font-mono text-xs">Line {p.line}</span>}
                <span className="text-foreground">{p.message}</span>{p.hint && <span className="block">{p.hint}</span>}
              </li>
            ))}
          </ul>
        </Callout>
      )}
      {result?.definition && result.notes.length > 0 && (
        <Callout title="Different from the file">
          <ul className="list-disc space-y-1 pl-4">{result.notes.map((n) => <li key={n}>{n}</li>)}</ul>
        </Callout>
      )}
    </div>
  );
}

function FromCompose({ place }: { place: Place }) {
  const [read, setRead] = React.useState<{ n: number; result: ComposeImport } | null>(null);
  return (
    <div className="space-y-8">
      <ComposeReader onRead={(result) => setRead((r) => (result?.definition ? { n: (r?.n ?? 0) + 1, result } : null))} />
      {read && <DraftForm key={read.n} source="compose" place={place} wish={read.result.name ?? read.result.definition!.services[0]!.name} start={toDraft(applicationDefinitionSchema.parse(read.result.definition))} needs={read.result.needs} />}
    </div>
  );
}
