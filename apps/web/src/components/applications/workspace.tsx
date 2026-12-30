"use client";

import * as React from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpCircle, Clock, ExternalLink, Loader2, Play, RotateCw, Square } from "lucide-react";
import { Button, Callout, ConfirmDialog, EmptyState, Progress, Skeleton, cn, useCurrentInRow } from "@craftpanel/ui";
import type { ApplicationDetail, JobInfo } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useAction, useApplication, useApplicationLifecycle, useApplicationsState } from "@/lib/queries";
import { useApplicationStream, type ApplicationStream } from "@/lib/realtime";
import { ApplicationBadge } from "../status";
import { jobsKey } from "../jobs";
import { ScheduledTasks } from "../server/automation";
import { ApplicationsGate } from "./list";
import { ApplicationIcon, EngineProblem, HostProblem, webAddress } from "./parts";
import { OverviewTab } from "./overview";
import { LogsTab } from "./logs";
import { NetworkTab } from "./network";
import { BackupsTab } from "./backups";
import { SettingsTab } from "./settings";

export function ApplicationWorkspace() {
  return <ApplicationsGate><Workspace /></ApplicationsGate>;
}

function Workspace() {
  const params = useSearchParams();
  const id = params.get("id");
  const application = useApplication(id);
  const stream = useApplicationStream(id);
  const back = <Link href="/applications/" className="text-sm underline">Back to applications</Link>;
  if (!id) return <EmptyState title="No application selected" action={back} />;
  if (application.isLoading) return <Skeleton className="h-40 rounded-lg" />;
  if (!application.data) return <EmptyState title="Application not found" description="It may have been deleted." action={back} />;
  return <Ready application={application.data} tab={params.get("tab") ?? "overview"} stream={stream} />;
}

/** Only tabs this application has a use for and this user may open. */
function useTabs(a: ApplicationDetail): [string, string][] {
  const logs = useCan("application.logs");
  const expose = useCan("application.expose");
  const configure = useCan("application.configure");
  const tabs: [string, string, boolean][] = [
    ["overview", "Overview", true],
    ["logs", "Logs", logs && a.capabilities.logs],
    ["network", "Network", a.capabilities.network && expose],
    ["backups", "Backups", a.capabilities.backups],
    ["automation", "Automation", true],
    ["settings", "Settings", configure],
  ];
  return tabs.filter((t) => t[2]).map(([id, label]) => [id, label]);
}

function Ready({ application: a, tab: wanted, stream }: { application: ApplicationDetail; tab: string; stream: ApplicationStream }) {
  const tabs = useTabs(a);
  const tab = tabs.some(([t]) => t === wanted) ? wanted : "overview";
  const row = useCurrentInRow<HTMLElement>(tab);
  return (
    <div className="space-y-6">
      <Header application={a} />
      <Banners application={a} />
      <nav ref={row} className="cp-swipe relative -mx-1 flex gap-1 px-1 shadow-[inset_0_-1px_0_var(--color-border)]" aria-label="Application sections">
        {tabs.map(([t, label]) => (
          <Link
            key={t}
            href={`/application/?id=${a.id}${t === "overview" ? "" : `&tab=${t}`}`}
            scroll={false}
            className={cn(
              "relative shrink-0 whitespace-nowrap border-b-2 px-3 py-2.5 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              tab === t ? "border-foreground text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
            aria-current={tab === t ? "page" : undefined}
          >
            {label}
          </Link>
        ))}
      </nav>
      <div>
        {tab === "overview" && <OverviewTab application={a} stream={stream} />}
        {tab === "logs" && <LogsTab application={a} stream={stream} />}
        {tab === "network" && <NetworkTab application={a} />}
        {tab === "backups" && <BackupsTab application={a} />}
        {tab === "automation" && <ScheduledTasks target={{ applicationId: a.id, storage: a.capabilities.backups && a.capabilities.backupCreate }} />}
        {tab === "settings" && <SettingsTab key={a.id} application={a} />}
      </div>
    </div>
  );
}

function Header({ application: a }: { application: ApplicationDetail }) {
  const life = useApplicationLifecycle(a.id);
  const canControl = useCan("application.control") && a.capabilities.control;
  const up = ["running", "unhealthy", "starting"].includes(a.status);
  const pages = (a.host ? a.endpoints.map((e) => (e.open ? e.url : null)) : a.ports.map(webAddress)).filter((u) => u !== null && up);
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 items-start gap-4">
        <ApplicationIcon blueprint={a.blueprint} size={56} className="mt-0.5" />
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="line-clamp-2 text-2xl [overflow-wrap:anywhere] sm:line-clamp-1 font-medium tracking-tight">{a.name}</h1>
            <ApplicationBadge status={a.status} />
          </div>
          <p className="break-words text-[13px] text-muted-foreground">
            {a.host && <>Runs on {a.host.name}{a.host.node && ` (${a.host.node})`} · </>}{a.images[0]}{a.images.length > 1 && ` + ${a.images.length - 1} more`}{a.statusDetail && ` · ${a.capabilities.services && a.statusService ? `${a.statusService}: ` : ""}${a.statusDetail}`}
          </p>
          {a.description && <p className="line-clamp-2 max-w-2xl whitespace-pre-line text-[13px] text-muted-foreground">{a.description}</p>}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {pages.slice(0, 1).map((url) => (
          <Button key={url} asChild variant="secondary">
            <a href={url!} target="_blank" rel="noreferrer"><ExternalLink /> Open</a>
          </Button>
        ))}
        {canControl && (
          <>
            {(a.status === "stopped" || a.status === "failed") && !a.pending && <Button onClick={() => life.start.mutate()} loading={life.start.isPending}><Play /> Start</Button>}
            {up && <Button variant="secondary" onClick={() => life.restart.mutate()} loading={life.restart.isPending}><RotateCw /> Restart</Button>}
            {(up || (a.status === "failed" && a.desiredRunning && a.services.some((s) => s.state !== "missing"))) && <Button variant="secondary" onClick={() => life.stop.mutate()} loading={life.stop.isPending}><Square /> Stop</Button>}
          </>
        )}
      </div>
    </div>
  );
}

const WAITS = { create: "The setup waits", configure: "The change waits", update: "The update waits" } as const;

function Banners({ application: a }: { application: ApplicationDetail }) {
  const state = useApplicationsState();
  const canConfigure = useCan("application.configure");
  const [confirm, setConfirm] = React.useState(false);
  const jobs = useQuery({ queryKey: jobsKey(a.id), queryFn: () => api.get<JobInfo[]>(`/api/jobs?limit=50&applicationId=${a.id}`) });
  const job = jobs.data?.find((j) => j.state === "running");
  const update = useAction(() => api.post(`/api/applications/${a.id}/update`), { invalidate: [["application", a.id]] });
  const takeBack = useAction(() => api.del(`/api/applications/${a.id}/pending`), { success: "Taken back", invalidate: [["application", a.id], ["applications"]] });
  const host = a.host && state.data?.hosts.find((h) => h.id === a.host!.id);
  return (
    <div className="space-y-3 empty:hidden">
      {host ? <HostProblem host={host} /> : !a.host && <EngineProblem state={state.data} />}
      {!job && a.pending?.approval && (
        <Callout icon={<Clock />} title={`${WAITS[a.pending.kind]} for approval on ${a.host?.name}`}>
          An administrator there decides about it. After that it goes on by itself{a.pending.kind === "create" ? "" : "; until then nothing changes"}.
          {canConfigure && <Button size="xs" variant="secondary" className="ml-2" loading={takeBack.isPending} onClick={() => takeBack.mutate()}>Take back</Button>}
        </Callout>
      )}
      {!job && a.drifted && !a.pending && <Callout variant="warning" title={`Changed on ${a.host?.name}`}>Somebody changed this application there, so its settings may differ from the ones shown here. Applying the settings here replaces that change.</Callout>}
      {job && (
        <Callout icon={<Loader2 className="animate-spin" />} title={job.title}>
          <p className="break-words">{job.stage ?? "Starting"}</p>
          <Progress value={job.percent} className="mt-2 w-full max-w-md" />
        </Callout>
      )}
      {!job && a.lastError && (
        <Callout variant={a.pending ? "warning" : "danger"} icon={<AlertTriangle />} title={a.pending ? "Not sent yet" : a.status === "running" ? (a.host ? "The last change didn't work" : "The last change was undone") : "Something went wrong"}>
          <p className="break-words">{a.lastError}</p>
        </Callout>
      )}
      {!job && a.updateAvailable && !a.pending && (
        <Callout icon={<ArrowUpCircle />} title="An update is available">
          The images of this application have a newer version.
          {canConfigure && a.capabilities.updates && <Button size="xs" variant="secondary" className="ml-2" disabled={!["running", "unhealthy"].includes(a.status)} onClick={() => setConfirm(true)}>Update…</Button>}
        </Callout>
      )}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Update ${a.name}?`}
        description={a.host ? `The application is unavailable for a moment. ${a.host.name} looks after the update${a.capabilities.storage ? ", including a backup of the data before it," : ""} and goes back to the previous version if the new one doesn't work.${host?.features.includes("approval") ? " An administrator there may have to approve the new version first." : ""}` : `The application is unavailable for a moment. ${a.capabilities.storage ? "Its data is backed up first. " : ""}If the new version doesn't start properly, the previous one comes back${a.capabilities.storage ? " with the data it had" : ""}.`}
        confirmLabel="Update"
        onConfirm={() => update.mutateAsync()}
      >
        <ul className="space-y-1 text-[13px]">{a.images.map((i) => <li key={i} className="break-all font-mono text-muted-foreground">{i}</li>)}</ul>
      </ConfirmDialog>
    </div>
  );
}
