"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Plus, Trash2 } from "lucide-react";
import { Button, ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, Field, Input, Panel, Section, Skeleton, Switch } from "@craftpanel/ui";
import type { ApplicationsState, RegistryInfo } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useAction, useApplications, useApplicationsState } from "@/lib/queries";
import { formatDate } from "@/lib/format";
import { EngineProblem } from "./parts";
import { Platforms } from "./platforms";

/** Settings → Applications: switch the section on, see whether Docker is there, sign in to registries. */
export function ApplicationSettings() {
  const state = useApplicationsState();
  const applications = useApplications();
  const [confirmOff, setConfirmOff] = React.useState(false);
  const inv = [["applications-state"], ["applications"], ["application"], ["application-backups"]];
  const toggle = useAction((enabled: boolean) => api.put<ApplicationsState>("/api/applications/state", { enabled }), { invalidate: inv });
  if (state.isLoading) return <Skeleton className="h-40 max-w-2xl rounded-lg" />;
  const on = !!state.data?.enabled;
  const engine = state.data?.engine;
  const running = (applications.data ?? []).filter((a) => a.status !== "stopped" && a.status !== "failed");
  return (
    <div className="max-w-2xl space-y-8">
      <Section title="Applications">
        <Panel>
          <div className="flex items-start justify-between gap-6 p-4">
            <div>
              <p className="text-[13px] font-medium">Host applications next to your servers</p>
              <p className="mt-0.5 text-[13px] text-muted-foreground">Databases for plugins, bots, status pages or other game servers, from container images. Needs Docker on this computer, or a connected platform. Your Minecraft servers keep running without it.</p>
            </div>
            <Switch checked={on} disabled={toggle.isPending} onCheckedChange={(v) => (v || !running.length ? toggle.mutate(v) : setConfirmOff(true))} aria-label="Applications" />
          </div>
          {on && engine?.connected && (
            <p className="flex items-center gap-2 border-t border-border px-4 py-3 text-[13px] text-muted-foreground"><CheckCircle2 className="size-4 shrink-0 text-success" /> Docker {engine.version} answers{engine.limits ? "" : ", but can't enforce memory and CPU limits"}.</p>
          )}
        </Panel>
        {on && <EngineProblem state={state.data} />}
      </Section>
      {on && <Platforms />}
      {on && <Registries />}
      <ConfirmDialog
        open={confirmOff}
        onOpenChange={setConfirmOff}
        title="Switch applications off?"
        description="The section disappears, together with its schedules and internet access. Applications that run now keep running, and everything is back when you switch it on again. Stop them first if you don't need them."
        confirmLabel="Switch off"
        onConfirm={() => toggle.mutateAsync(false)}
      >
        <p className="text-[13px]">Running: {running.map((a) => a.name).join(", ")}</p>
      </ConfirmDialog>
    </div>
  );
}

function Registries() {
  const q = useQuery({ queryKey: ["registries"], queryFn: () => api.get<RegistryInfo[]>("/api/applications/registries") });
  const [adding, setAdding] = React.useState(false);
  const [removing, setRemoving] = React.useState<RegistryInfo | null>(null);
  const remove = useAction((id: string) => api.del(`/api/applications/registries/${id}`), { success: "Sign-in removed", invalidate: [["registries"]] });
  return (
    <Section title="Private registries" description="Sign-ins for images that aren't public. Public images need none." actions={<Button size="sm" variant="secondary" onClick={() => setAdding(true)}><Plus /> Add</Button>}>
      {!!q.data?.length && (
        <Panel>
          <ul className="divide-y divide-border">
            {q.data.map((r) => (
              <li key={r.id} className="flex items-center gap-3 px-4 py-3 text-[13px]">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono">{r.host}</p>
                  <p className="truncate text-xs text-muted-foreground">{r.username} · added {formatDate(r.createdAt)}</p>
                </div>
                <Button variant="ghost" size="icon-sm" aria-label={`Remove ${r.host}`} onClick={() => setRemoving(r)}><Trash2 /></Button>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {adding && <AddRegistry onClose={() => setAdding(false)} />}
      <ConfirmDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)} title={`Remove the sign-in for ${removing?.host}?`} description="Applications keep running. Private images from there can't be downloaded or updated any more." destructive confirmLabel="Remove" onConfirm={() => remove.mutateAsync(removing!.id)} />
    </Section>
  );
}

function AddRegistry({ onClose }: { onClose: () => void }) {
  const [f, setF] = React.useState({ host: "", username: "", token: "" });
  const save = useAction(() => api.post("/api/applications/registries", f), { success: "Sign-in saved", invalidate: [["registries"]], onSuccess: onClose });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader title="Add a private registry" description="Use an access token that may only read, not your password." />
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
          <Field label="Registry" htmlFor="reg-host" help="docker.io for Docker Hub"><Input id="reg-host" value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder="ghcr.io" className="font-mono text-[13px]" autoComplete="off" /></Field>
          <Field label="Username" htmlFor="reg-user"><Input id="reg-user" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} autoComplete="off" /></Field>
          <Field label="Access token" htmlFor="reg-token"><Input id="reg-token" type="password" value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} autoComplete="new-password" /></Field>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={save.isPending} disabled={!f.host.trim() || !f.username.trim() || !f.token}>Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
