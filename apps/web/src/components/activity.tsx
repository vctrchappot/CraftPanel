"use client";

import * as React from "react";
import Link from "next/link";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  CalendarClock,
  CircleAlert,
  CircleArrowUp,
  CircleCheck,
  CirclePlay,
  CirclePlus,
  CircleStop,
  CircleX,
  Coffee,
  Download,
  Earth,
  Gauge,
  Globe,
  Info,
  KeyRound,
  Map,
  Network,
  OctagonX,
  Puzzle,
  RefreshCw,
  RotateCw,
  SlidersHorizontal,
  Square,
  Trash2,
  TriangleAlert,
  Unplug,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import { Button, EmptyState, NativeSelect, PageHeader, Panel, Skeleton, cn } from "@craftpanel/ui";
import type { ActivityEvent } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { eventStyle, type EventIcon, type EventTone } from "@/lib/activity";
import { formatDateTime, timeAgo } from "@/lib/format";
import { useApplications, useServers } from "@/lib/queries";
import { JobList } from "./jobs";

const EVENT_ICONS: Record<EventIcon, LucideIcon> = {
  online: CircleCheck,
  start: CirclePlay,
  restart: RotateCw,
  stop: Square,
  stopped: CircleStop,
  kill: OctagonX,
  lost: Unplug,
  crashed: CircleX,
  error: CircleAlert,
  warning: TriangleAlert,
  created: CirclePlus,
  deleted: Trash2,
  install: Download,
  software: RefreshCw,
  update: CircleArrowUp,
  backup: Archive,
  restore: ArchiveRestore,
  config: SlidersHorizontal,
  performance: Gauge,
  player: UserRound,
  world: Earth,
  pregen: Map,
  plugin: Puzzle,
  proxy: Network,
  secret: KeyRound,
  schedule: CalendarClock,
  network: Globe,
  java: Coffee,
  info: Info,
};

const TONE_CLASS: Record<EventTone, string> = {
  running: "text-status-running",
  starting: "text-status-starting",
  stopped: "text-status-stopped",
  crashed: "text-status-crashed",
  warning: "text-status-starting",
  neutral: "text-muted-foreground",
};

function EventIconBadge({ event }: { event: ActivityEvent }) {
  const { tone, icon } = eventStyle(event);
  const Icon = EVENT_ICONS[icon];
  return (
    <span className={cn("mt-0.5 shrink-0 [&_svg]:size-4", TONE_CLASS[tone])}>
      <Icon aria-hidden />
    </span>
  );
}

export function EventList({ events, showServer, compact }: { events: ActivityEvent[]; showServer?: boolean; compact?: boolean }) {
  if (!events.length) return <p className="p-6 text-center text-[13px] text-muted-foreground">No activity yet.</p>;
  return (
    <ul className="divide-y divide-border">
      {events.map((e) => (
        <li key={e.id} className={cn("flex items-start gap-3 text-[13px]", compact ? "px-4 py-2.5" : "px-4 py-3")}>
          <EventIconBadge event={e} />
          <div className="min-w-0 flex-1">
            <p className="break-words">{e.message}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {showServer && e.serverName && (
                <>
                  <Link href={`/server/?id=${e.serverId}`} className="hover:text-foreground hover:underline">
                    {e.serverName}
                  </Link>
                  {" · "}
                </>
              )}
              {showServer && e.applicationName && (
                <>
                  <Link href={`/application/?id=${e.applicationId}`} className="hover:text-foreground hover:underline">
                    {e.applicationName}
                  </Link>
                  {" · "}
                </>
              )}
              {e.actor && <>{e.actor} · </>}
              <span title={formatDateTime(e.createdAt)}>{timeAgo(e.createdAt)}</span>
            </p>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function ActivityView() {
  const servers = useServers();
  const applications = useApplications();
  // "server:<id>", "application:<id>" or everything.
  const [scope, setScope] = React.useState("");
  const [kind, id] = scope.split(":");
  const serverId = kind === "server" ? id : undefined;
  const applicationId = kind === "application" ? id : undefined;
  const q = useInfiniteQuery({
    queryKey: ["activity", "all", scope],
    queryFn: ({ pageParam }) => api.get<ActivityEvent[]>(`/api/activity?limit=50${id ? `&${kind}Id=${id}` : ""}${pageParam ? `&before=${pageParam}` : ""}`),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.length === 50 ? last[last.length - 1].id : undefined),
  });
  const events = q.data?.pages.flat() ?? [];
  return (
    <div className="space-y-6">
      <PageHeader
        title="Activity"
        description="Server lifecycle events, backups, configuration changes and scheduled tasks."
        actions={
          <NativeSelect value={scope} onChange={(e) => setScope(e.target.value)} className="w-48" aria-label="Filter by server">
            <option value="">{applications.data?.length ? "Everything" : "All servers"}</option>
            {servers.data?.map((s) => (
              <option key={s.id} value={`server:${s.id}`}>
                {s.name}
              </option>
            ))}
            {!!applications.data?.length && (
              <optgroup label="Applications">
                {applications.data.map((a) => (
                  <option key={a.id} value={`application:${a.id}`}>
                    {a.name}
                  </option>
                ))}
              </optgroup>
            )}
          </NativeSelect>
        }
      />
      <section aria-labelledby="tasks" className="space-y-3">
        <div className="space-y-1">
          <h2 id="tasks" className="text-sm font-medium">Tasks</h2>
          <p className="text-[13px] text-muted-foreground">Installs, backups and restores with their progress. A task that a restart of CraftPanel cut short says what to do next.</p>
        </div>
        <JobList serverId={serverId} applicationId={applicationId} showServer={!scope} />
      </section>
      <h2 className="text-sm font-medium">Events</h2>
      {q.isLoading ? (
        <Skeleton className="h-64 rounded-lg" />
      ) : events.length ? (
        <Panel>
          <EventList events={events} showServer={!scope} />
          {q.hasNextPage && (
            <div className="border-t border-border p-3 text-center">
              <Button variant="ghost" size="sm" onClick={() => q.fetchNextPage()} loading={q.isFetchingNextPage}>
                Load more
              </Button>
            </div>
          )}
        </Panel>
      ) : (
        <EmptyState title="No activity yet" description="Events appear here as you create, start and manage servers." />
      )}
    </div>
  );
}
