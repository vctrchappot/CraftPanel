"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { AppWindow, ArrowRight, Plus } from "lucide-react";
import { Badge, Button, EmptyState, PageHeader, Panel, Section, Skeleton } from "@craftpanel/ui";
import type { ApplicationBackupInfo, ApplicationSummary } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useApplications, useApplicationsState } from "@/lib/queries";
import { ApplicationBadge } from "../status";
import { ApplicationBackupTable } from "./backups";
import { applicationKind, ApplicationIcon, EngineProblem, EXPOSURE_LABEL, HostProblem, portText, publishedPortsOf, SCOPE_LABEL } from "./parts";

/** What to show while the section is off or not for this user; null when it can be used. */
export function ApplicationsGate({ children }: { children: React.ReactNode }) {
  const state = useApplicationsState();
  const can = useCan("application.view");
  const owner = useCan("app.configure");
  if (!can) return <EmptyState icon={<AppWindow />} title="Applications aren't available for your account" description="They are visible to people who can see all servers." />;
  if (state.isLoading) return <Skeleton className="h-40 rounded-lg" />;
  if (!state.data?.enabled)
    return (
      <EmptyState
        icon={<AppWindow />}
        title="Applications are switched off"
        description="Host databases, bots and other programs next to your game servers."
        action={owner && <Button asChild variant="secondary"><Link href="/settings/?tab=applications">Open settings</Link></Button>}
      />
    );
  return <>{children}</>;
}

export function ApplicationsView() {
  return <ApplicationsGate><List /></ApplicationsGate>;
}

function List() {
  const state = useApplicationsState();
  const applications = useApplications();
  const hosts = state.data?.hosts ?? [];
  const router = useRouter();
  const canCreate = useCan("application.create");
  const canRestore = useCan("application.restore");
  const create = canCreate && (
    <Button asChild>
      <Link href="/applications/new/"><Plus /> New application</Link>
    </Button>
  );
  return (
    <div className="space-y-6">
      <PageHeader title="Applications" description="Databases, bots and other programs next to your game servers." actions={!!applications.data?.length && create} />
      {/* Without Docker, platforms may still be all somebody uses. */}
      {(!hosts.length || applications.data?.some((a) => !a.host)) && <EngineProblem state={state.data} />}
      {hosts.filter((h) => !h.paused && applications.data?.some((a) => a.host?.id === h.id)).map((h) => <HostProblem key={h.id} host={h} />)}
      {applications.isLoading ? (
        <Skeleton className="h-48 rounded-lg" />
      ) : !applications.data?.length ? (
        <EmptyState icon={<AppWindow />} title="No applications yet" description="Start with a database for your plugins, or bring any program as a container image." action={create} />
      ) : (
        <Panel className="overflow-x-auto">
          <table className="cp-table w-full min-w-[560px] text-[13px]">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="px-4 py-2.5 font-medium">Name</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                {hosts.length > 0 && <th className="px-4 py-2.5 font-medium">Runs on</th>}
                <th className="px-4 py-2.5 font-medium">Port</th>
                <th className="px-4 py-2.5 font-medium">Reachable from</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {applications.data.map((a) => {
                const published = publishedPortsOf(a.ports);
                const ports = a.host ? a.endpoints.map((e) => portText({ host: e.port, protocol: e.protocol })) : published.map(portText);
                const reach = a.host ? a.endpoints[0] && SCOPE_LABEL[a.endpoints[0].scope] : published.length ? EXPOSURE_LABEL[published.some((p) => p.exposure === "network") ? "network" : "local"] : null;
                return (
                  <tr key={a.id} className="cursor-pointer transition-colors hover:bg-muted/40" onClick={() => router.push(`/application/?id=${a.id}`)}>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3">
                        <ApplicationIcon blueprint={a.blueprint} size={32} />
                        <div className="min-w-0">
                          <Link href={`/application/?id=${a.id}`} onClick={(e) => e.stopPropagation()} className="font-medium hover:underline">{a.name}</Link>
                          <p className="max-w-64 truncate text-xs text-muted-foreground">{applicationKind(a)}</p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <ApplicationBadge status={a.status} />
                        {a.updateAvailable && <Badge variant="outline">Update</Badge>}
                      </span>
                    </td>
                    {hosts.length > 0 && <td className="px-4 py-3 text-muted-foreground">{a.host ? <>{a.host.name}{a.host.node && <span className="block text-xs">{a.host.node}</span>}</> : "This computer"}</td>}
                    <td data-label="Port" className="px-4 py-3 font-mono tabular-nums">{ports.join(", ") || "—"}</td>
                    <td className="px-4 py-3 text-muted-foreground">{reach ?? "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Panel>
      )}
      {canRestore && <DeletedApplications />}
    </div>
  );
}

/** Backups that outlived their application; restoring one brings it back. */
function DeletedApplications() {
  const q = useQuery({ queryKey: ["application-backups", "deleted"], queryFn: () => api.get<ApplicationBackupInfo[]>("/api/application-backups") });
  if (!q.data?.length) return null;
  return (
    <Section title="Backups of deleted applications" description="Restoring one brings the application back with its settings and data.">
      <ApplicationBackupTable backups={q.data} showApplication />
    </Section>
  );
}

/** One compact row on the overview, only when there is something to show. */
export function ApplicationsRow() {
  const applications = useApplications();
  if (!applications.data?.length) return null;
  return (
    <Section title="Applications" actions={<Link href="/applications/" className="flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground">All applications <ArrowRight className="size-3.5" /></Link>}>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {applications.data.slice(0, 6).map((a: ApplicationSummary) => (
          <Link key={a.id} href={`/application/?id=${a.id}`} className="flex items-center gap-3 rounded-lg border border-border bg-surface px-4 py-3 transition-colors hover:border-foreground/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <ApplicationIcon blueprint={a.blueprint} size={32} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px] font-medium">{a.name}</p>
              <p className="truncate text-xs text-muted-foreground">{applicationKind(a)}</p>
            </div>
            <ApplicationBadge status={a.status} />
          </Link>
        ))}
      </div>
    </Section>
  );
}
