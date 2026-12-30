"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal, Pause, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { Badge, Button, ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Field, Input, NativeSelect, Panel, Section, Textarea } from "@craftpanel/ui";
import type { ApplicationHostInfo, HostQuota } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useAction } from "@/lib/queries";
import { formatBytes, formatDate } from "@/lib/format";
import { Advanced } from "./parts";

interface Hosts { hosts: ApplicationHostInfo[]; kinds: { kind: string; name: string }[] }
const inv = [["application-hosts"], ["applications-state"], ["applications"], ["application"]];
const SOON_MS = 14 * 86_400_000;

const used = (q: HostQuota | null, f: (n: number) => string) => (q?.limit != null ? `${q.used === null ? "up to " : `${f(q.used)} of `}${f(q.limit)}` : null);
function about(h: ApplicationHostInfo): string {
  const memory = used(h.quota?.memoryBytes ?? null, formatBytes);
  const count = used(h.quota?.workloads ?? null, String);
  return [h.applications === 1 ? "1 application" : `${h.applications} applications`, count && `${count} allowed there`, memory && `${memory} memory`, h.version && `version ${h.version}`].filter(Boolean).join(" · ");
}

/** Settings → Applications → Platforms: other places where applications may run. Optional; owners only, because each holds a credential. */
export function Platforms() {
  const can = useCan("application.hosts");
  const q = useQuery({ queryKey: ["application-hosts"], queryFn: () => api.get<Hosts>("/api/application-hosts"), enabled: can, refetchInterval: (s) => (s.state.data?.hosts.length ? 15_000 : false) });
  const [editing, setEditing] = React.useState<ApplicationHostInfo | "new" | null>(null);
  const [removing, setRemoving] = React.useState<ApplicationHostInfo | null>(null);
  const pause = useAction((h: ApplicationHostInfo) => api.put(`/api/application-hosts/${h.id}`, { paused: !h.paused }), { invalidate: inv });
  const remove = useAction((h: ApplicationHostInfo) => api.del(`/api/application-hosts/${h.id}${h.applications ? "?forget=1" : ""}`), { success: "Platform disconnected", invalidate: inv });
  if (!can) return null;
  const kinds = q.data?.kinds ?? [];
  return (
    <Section title="Platforms" description={`Optional: run applications on another platform instead of this computer${kinds.length ? `, such as ${kinds.map((k) => k.name).join(" or ")}` : ""}. It looks after them itself, also while CraftPanel is off.`} actions={<Button size="sm" variant="secondary" disabled={!kinds.length} onClick={() => setEditing("new")}><Plus /> Connect</Button>}>
      {!!q.data?.hosts.length && (
        <Panel>
          <ul className="divide-y divide-border">
            {q.data.hosts.map((h) => (
              <li key={h.id} className="flex items-start gap-3 px-4 py-3 text-[13px]">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="flex flex-wrap items-center gap-2"><span className="font-medium">{h.name}</span>{h.paused ? <Badge>Paused</Badge> : h.connected ? <Badge variant="success">Connected</Badge> : <Badge variant="warning">No connection</Badge>}</p>
                  <p className="break-all font-mono text-xs text-muted-foreground">{h.url}</p>
                  <p className="text-xs text-muted-foreground">{about(h)}</p>
                  {!h.paused && h.problem && <p className="break-words text-xs text-destructive">{h.problem}{h.hint && ` ${h.hint}`}</p>}
                  {h.credentialExpiresAt !== null && h.credentialExpiresAt - Date.now() < SOON_MS && <p className="text-xs text-destructive">{h.credentialExpiresAt < Date.now() ? "The credential has expired" : `The credential expires on ${formatDate(h.credentialExpiresAt)}`}. Create a new one there and enter it under Edit.</p>}
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={`Actions for ${h.name}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem onSelect={() => setEditing(h)}><Pencil /> Edit…</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => pause.mutate(h)}>{h.paused ? <><Play /> Resume</> : <><Pause /> Pause</>}</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem destructive onSelect={() => setRemoving(h)}><Trash2 /> Disconnect…</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {editing && <Connect host={editing === "new" ? null : editing} kinds={kinds} onClose={() => setEditing(null)} />}
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Disconnect ${removing?.name}?`}
        description={removing?.applications ? `Its ${removing.applications === 1 ? "application keeps" : `${removing.applications} applications keep`} running there with all data, but CraftPanel no longer shows or manages ${removing.applications === 1 ? "it" : "them"}.` : "CraftPanel forgets the address and the credential. Revoke the credential on the platform too."}
        destructive
        confirmLabel="Disconnect"
        confirmText={removing?.applications ? removing.name : undefined}
        onConfirm={() => remove.mutateAsync(removing!)}
      />
    </Section>
  );
}

function Connect({ host: h, kinds, onClose }: { host: ApplicationHostInfo | null; kinds: Hosts["kinds"]; onClose: () => void }) {
  const [f, setF] = React.useState({ kind: h?.kind ?? kinds[0]!.kind, name: h?.name ?? kinds[0]!.name, url: h?.url ?? "", credential: "", ca: "" });
  const set = (patch: Partial<typeof f>) => setF((o) => ({ ...o, ...patch }));
  const save = useAction(() => {
    const { kind, name, url, credential } = f;
    const ca = f.ca.trim() ? { ca: f.ca } : {};
    return h ? api.put(`/api/application-hosts/${h.id}`, { name, ...(url === h.url ? {} : { url }), ...(credential ? { credential } : {}), ...ca }) : api.post("/api/application-hosts", { kind, name, url, credential, ...ca });
  }, { success: h ? "Saved" : "Platform connected", invalidate: inv, onSuccess: onClose });
  // A credential belongs to its address: it is never sent to a new one unseen.
  const moved = !!h && f.url !== h.url;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader title={h ? `Edit ${h.name}` : "Connect a platform"} description="Create a credential for CraftPanel on the platform, with only the permissions it needs. CraftPanel stores it encrypted." />
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          {!h && kinds.length > 1 && <Field label="Kind" htmlFor="host-kind"><NativeSelect id="host-kind" value={f.kind} onChange={(e) => set({ kind: e.target.value })}>{kinds.map((k) => <option key={k.kind} value={k.kind}>{k.name}</option>)}</NativeSelect></Field>}
          <Field label="Name" htmlFor="host-name"><Input id="host-name" value={f.name} onChange={(e) => set({ name: e.target.value })} maxLength={48} autoComplete="off" /></Field>
          <Field label="Address" htmlFor="host-url" help="With https://. This computer has to reach it."><Input id="host-url" value={f.url} onChange={(e) => set({ url: e.target.value })} placeholder="https://platform.example" className="font-mono text-[13px]" autoComplete="off" spellCheck={false} /></Field>
          <Field label="Credential" htmlFor="host-credential" help={moved ? "Enter it again for the new address." : undefined}><Input id="host-credential" type="password" value={f.credential} onChange={(e) => set({ credential: e.target.value })} placeholder={h && !moved ? "Stored. Type to replace it" : undefined} autoComplete="new-password" /></Field>
          <Advanced>
            <Field label="Certificate authority" htmlFor="host-ca" help={h?.customCa ? "Stored. Paste another one to replace it." : "Only if the platform uses its own: the certificate in PEM format."}><Textarea id="host-ca" rows={4} value={f.ca} onChange={(e) => set({ ca: e.target.value })} placeholder="-----BEGIN CERTIFICATE-----" className="font-mono text-xs" spellCheck={false} /></Field>
          </Advanced>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={save.isPending} disabled={!f.name.trim() || !f.url.trim() || ((!h || moved) && !f.credential)}>{h ? "Save" : "Connect"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
