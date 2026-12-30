"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { Badge, Button, ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, Field, Input, Panel, Section, Switch, Textarea } from "@craftpanel/ui";
import type { ApplicationDetail, ApplicationRevisionInfo, ComposeImport, HostVersionInfo } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useAction, useApplicationsState } from "@/lib/queries";
import { formatDateTime, timeAgo } from "@/lib/format";
import { ComposeReader } from "./create";
import { DefinitionEditor, fromDraft, PasswordInput, toDraft } from "./editor";
import { Advanced, StoredValue } from "./parts";
import { Issues, useIssues } from "./place";

const keys = (id: string) => [["application", id], ["applications"], ["application-revisions", id], ["application-network", id]];

export function SettingsTab({ application: a }: { application: ApplicationDetail }) {
  return (
    <div className="max-w-3xl space-y-12">
      <General application={a} />
      {a.capabilities.configure && <Definition application={a} />}
      {a.capabilities.configure && <OtherValues application={a} />}
      {a.capabilities.rollback && <Versions application={a} />}
      <History application={a} />
      <Danger application={a} />
    </div>
  );
}

function General({ application: a }: { application: ApplicationDetail }) {
  const [name, setName] = React.useState(a.name);
  const [description, setDescription] = React.useState(a.description);
  const save = useAction(() => api.put(`/api/applications/${a.id}`, { name, description }), { success: "Saved", invalidate: keys(a.id) });
  const start = useAction((autoStart: boolean) => api.put(`/api/applications/${a.id}`, { autoStart }), { invalidate: keys(a.id) });
  return (
    <Section title="General">
      <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <Field label="Name" htmlFor="a-name"><Input id="a-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={48} /></Field>
        <Field label="Note" htmlFor="a-note"><Textarea id="a-note" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} /></Field>
        <Button type="submit" size="sm" variant="secondary" loading={save.isPending} disabled={!name.trim() || (name === a.name && description === a.description)}>Save</Button>
      </form>
      {a.capabilities.autoStart && <div className="flex items-start justify-between gap-4 border-t border-border pt-4">
        <div>
          <p className="text-[13px] font-medium">Start with this computer</p>
          <p className="text-xs text-muted-foreground">Also starts it again after a crash. Changing this restarts a running application.</p>
        </div>
        <Switch checked={a.autoStart} disabled={start.isPending || a.status === "deploying"} onCheckedChange={(v) => start.mutate(v)} aria-label="Start with this computer" />
      </div>}
    </Section>
  );
}

/** Ports, storage, variables and limits. Applying replaces the containers; if that fails, the old state returns. */
function Definition({ application: a }: { application: ApplicationDetail }) {
  const state = useApplicationsState();
  const revision = a.revision?.number ?? 0;
  const [draft, setDraft] = React.useState(() => toDraft(a.definition));
  const [touched, setTouched] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [importing, setImporting] = React.useState(false);
  const text = JSON.stringify(a.definition);
  // Someone else's change, an update or a rollback: show the new state unless there are edits here.
  React.useEffect(() => { if (!touched) setDraft(toDraft(JSON.parse(text))); }, [text, revision, touched]);
  const save = useAction((body: object) => api.put(`/api/applications/${a.id}`, body as Record<string, unknown>), { success: a.host ? `Sent to ${a.host.name}` : a.desiredRunning ? "Applying the changes…" : "Saved for the next start", invalidate: keys(a.id), onSuccess: () => { setTouched(false); setImporting(false); } });
  const read = React.useMemo(() => (a.host && touched ? fromDraft(draft, a.secrets) : null), [a.host, a.secrets, touched, draft]);
  const issues = useIssues(a.host, read && "definition" in read ? read.definition : null);
  const apply = () => {
    const r = fromDraft(draft, a.secrets);
    if ("error" in r) return setError(r.error);
    setError(null);
    save.mutate({ definition: r.definition, ...(Object.keys(r.secrets).length ? { secrets: r.secrets } : {}) });
  };
  return (
    <Section title="Configuration" actions={a.source === "compose" && <Button size="sm" variant="secondary" onClick={() => setImporting(true)}>Replace from Compose…</Button>}>
      <DefinitionEditor draft={draft} onChange={(d) => { setDraft(d); setTouched(true); }} applicationId={a.id} platform={a.host?.name} limits={state.data?.engine.limits} hostFolders={state.data?.engine.hostFolders} />
      <div className="space-y-3 border-t border-border pt-5">
        {error && <p role="alert" className="text-[13px] text-destructive">{error}</p>}
        {a.host && <Issues host={a.host.name} issues={issues} />}
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={apply} loading={save.isPending} disabled={!touched || a.status === "deploying" || issues.length > 0}>{a.host ? "Apply" : a.desiredRunning ? "Apply and restart" : "Save"}</Button>
          {touched && <Button variant="ghost" onClick={() => { setTouched(false); setError(null); setDraft(toDraft(a.definition)); }}>Discard</Button>}
          <p className="text-xs text-muted-foreground">{a.host ? (a.pending?.approval ? "Replaces the change that waits for approval." : `An administrator of ${a.host.name} may have to approve the change. Then the application restarts.`) : "If the application doesn't start with the changes, they are undone."}</p>
        </div>
      </div>
      {importing && <ReplaceFromCompose application={a} saving={save.isPending} onApply={(body) => save.mutate(body)} onClose={() => setImporting(false)} />}
    </Section>
  );
}

function ReplaceFromCompose({ application: a, saving, onApply, onClose }: { application: ApplicationDetail; saving: boolean; onApply: (body: object) => void; onClose: () => void }) {
  const [read, setRead] = React.useState<ComposeImport | null>(null);
  const [values, setValues] = React.useState<Record<string, string>>({});
  const missing = (read?.needs ?? []).filter((n) => !a.secrets.includes(n));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent wide>
        <DialogHeader title="Replace from a Compose file" description="Ports, variables and images are taken from the file. Storage with the same name keeps its data, and stored values keep their content." />
        <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
          <ComposeReader onRead={setRead} />
          {missing.map((n) => (
            <Field key={n} label={<span className="font-mono">{n}</span>} htmlFor={`r-${n}`}><PasswordInput id={`r-${n}`} value={values[n] ?? ""} onChange={(v) => setValues((o) => ({ ...o, [n]: v }))} /></Field>
          ))}
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button loading={saving} disabled={!read?.definition || missing.some((n) => !values[n])} onClick={() => onApply({ definition: read!.definition, ...(missing.length ? { secrets: Object.fromEntries(missing.map((n) => [n, values[n]!])) } : {}) })}>Apply</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Stored values that are not simply one variable: files, or parts of a longer text. */
function OtherValues({ application: a }: { application: ApplicationDetail }) {
  const direct = new Set(a.definition.services.flatMap((s) => Object.values(s.env)));
  const others = a.secrets.filter((n) => !direct.has(`\${${n}}`));
  const [editing, setEditing] = React.useState<string | null>(null);
  const [value, setValue] = React.useState("");
  const save = useAction(() => api.put(`/api/applications/${a.id}`, { secrets: { [editing!]: value } }), { success: "Value replaced", invalidate: keys(a.id), onSuccess: () => { setEditing(null); setValue(""); } });
  if (!others.length) return null;
  return (
    <Section title="Stored values" description={a.host ? `Kept by ${a.host.name}, and used inside other settings.` : "Encrypted, and used inside other settings or as files."}>
      <Panel>
        <ul className="divide-y divide-border text-[13px]">
          {others.map((n) => (
            <li key={n} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
              <span className="font-mono">{n}</span>
              <span className="flex min-w-0 flex-wrap items-center gap-2">{a.capabilities.reveal && <StoredValue applicationId={a.id} name={n} />}<Button size="xs" variant="ghost" onClick={() => { setEditing(n); setValue(""); }}>Replace…</Button></span>
            </li>
          ))}
        </ul>
      </Panel>
      {editing && (
        <Dialog open onOpenChange={() => setEditing(null)}>
          <DialogContent>
            <DialogHeader title={`Replace ${editing}`} description={a.blueprint ? "Most databases keep the password they were created with. Change it inside the database too, or connections will be refused." : "A running application restarts to use the new value."} />
            <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
              <Field label="New value" htmlFor="new-value"><PasswordInput id="new-value" value={value} onChange={setValue} /></Field>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
                <Button type="submit" loading={save.isPending} disabled={!value}>Replace</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </Section>
  );
}

/** Images that a platform still has; the data stays as it is. */
function Versions({ application: a }: { application: ApplicationDetail }) {
  const q = useQuery({ queryKey: ["application-versions", a.id, a.revision?.number, a.status], queryFn: () => api.get<HostVersionInfo[]>(`/api/applications/${a.id}/versions`), staleTime: 0 });
  const [to, setTo] = React.useState<HostVersionInfo | null>(null);
  const back = useAction((version: string) => api.post(`/api/applications/${a.id}/rollback`, { version }), { success: "Going back…", invalidate: keys(a.id) });
  if (!q.data?.length) return null;
  return (
    <Section title="Earlier versions" description={`${a.host?.name} keeps them for a while after an update.`}>
      <Panel>
        <ul className="divide-y divide-border text-[13px]">
          {q.data.map((v) => (
            <li key={v.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                {Object.values(v.images).map((i) => <p key={i} className="break-all font-mono text-xs">{i}</p>)}
                <p className="mt-0.5 text-xs text-muted-foreground">Kept until {formatDateTime(v.until)}</p>
              </div>
              <Button size="xs" variant="secondary" disabled={!!a.pending || a.status === "deploying"} onClick={() => setTo(v)}>Go back…</Button>
            </li>
          ))}
        </ul>
      </Panel>
      <ConfirmDialog open={!!to} onOpenChange={(o) => !o && setTo(null)} title="Go back to this version?" description="The application restarts with the earlier images and today's data. For older data, restore the backup from before the update." confirmLabel="Go back" onConfirm={() => back.mutateAsync(to!.id)} />
    </Section>
  );
}

const REASON: Record<ApplicationRevisionInfo["reason"], string> = { create: "Created", configure: "Settings changed", update: "Updated", restore: "Restored from a backup", rollback: "Previous version restored" };
const REVISION: Record<ApplicationRevisionInfo["state"], { label: string; variant: "success" | "warning" | "danger" | "default" }> = { deploying: { label: "Setting up", variant: "warning" }, active: { label: "In use", variant: "success" }, replaced: { label: "Replaced", variant: "default" }, failed: { label: "Failed", variant: "danger" } };

function History({ application: a }: { application: ApplicationDetail }) {
  // A change that is undone leads back to the same key: always ask again, or the entry stays at "Setting up".
  const q = useQuery({ queryKey: ["application-revisions", a.id, a.revision?.number, a.status], queryFn: () => api.get<ApplicationRevisionInfo[]>(`/api/applications/${a.id}/revisions`), staleTime: 0 });
  return (
    <Advanced label="History">
      <ul className="divide-y divide-border text-[13px]">
        {q.data?.map((r) => (
          <li key={r.id} className="space-y-1 py-3 first:pt-0 last:pb-0">
            <p className="flex flex-wrap items-center gap-2"><span className="font-medium">{REASON[r.reason]}</span><Badge variant={REVISION[r.state].variant}>{REVISION[r.state].label}</Badge><span className="text-xs text-muted-foreground" title={formatDateTime(r.createdAt)}>{timeAgo(r.createdAt)}{r.actor && ` · ${r.actor}`}</span></p>
            {r.error && <p className="break-words text-destructive">{r.error}</p>}
            {Object.values(r.images).map((i) => <p key={i} className="break-all font-mono text-xs text-muted-foreground">{i}</p>)}
          </li>
        ))}
      </ul>
    </Advanced>
  );
}

function Danger({ application: a }: { application: ApplicationDetail }) {
  const router = useRouter();
  const can = useCan("application.delete");
  const [open, setOpen] = React.useState(false);
  const backs = !a.host && a.capabilities.storage && !!a.revision;
  const [forget, setForget] = React.useState(false);
  const [backup, setBackup] = React.useState(true);
  const remove = useAction(() => api.del(`/api/applications/${a.id}${forget ? "?forget=1" : backs && backup ? "" : "?backup=0"}`), { success: forget ? `${a.name} removed from CraftPanel` : `${a.name} deleted`, invalidate: [["applications"], ["application-backups"]], onSuccess: () => router.push("/applications/") });
  if (!can) return null;
  return (
    <Section title="Delete">
      <Panel className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-[13px] text-muted-foreground">Removes the application and its stored data from {a.host?.name ?? "this computer"}.</p>
        <Button variant="destructive-ghost" onClick={() => setOpen(true)}><Trash2 /> Delete application</Button>
      </Panel>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={forget ? `Remove ${a.name} from CraftPanel?` : `Delete ${a.name}?`}
        description={a.host ? (forget ? `It stays on ${a.host.name} with its data, and CraftPanel no longer shows or manages it.` : `${a.host.name} deletes the application with its data and its backups. This can't be undone.`) : backs && backup ? "A last backup is created first; from it you can bring the application back. Existing backups are kept." : "The stored data is gone for good. Existing backups are kept."}
        destructive
        confirmLabel={forget ? "Remove" : "Delete"}
        confirmText={a.name}
        onConfirm={() => remove.mutateAsync()}
      >
        {a.host && (
          <label className="flex items-center gap-2 text-[13px]">
            <Switch checked={forget} onCheckedChange={setForget} aria-label="Only remove it from CraftPanel" /> Only remove it from CraftPanel
          </label>
        )}
        {backs && (
          <label className="flex items-center gap-2 text-[13px]">
            <Switch checked={backup} onCheckedChange={setBackup} aria-label="Create a last backup" /> Create a last backup
          </label>
        )}
      </ConfirmDialog>
    </Section>
  );
}
