"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Cpu, MemoryStick, Network, RefreshCw } from "lucide-react";
import { Badge, Button, Panel, Section, SegmentedControl, Skeleton } from "@craftpanel/ui";
import { DEFAULT_APP_MEMORY_MB, type ActivityEvent, type ApplicationDetail, type ApplicationMetricHistory, type ApplicationMetrics, type ServiceState } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useAction } from "@/lib/queries";
import type { ApplicationStream } from "@/lib/realtime";
import { formatBytes, formatDuration, timeAgo } from "@/lib/format";
import { EventList } from "../activity";
import { MetricChart } from "../charts";
import { CopyButton } from "../copy-button";
import { Unavailable } from "../status";
import { endpointText, EXPOSURE_LABEL, portText, publishedPortsOf, SCOPE_LABEL, StoredValue, webAddress } from "./parts";

export function OverviewTab({ application: a, stream }: { application: ApplicationDetail; stream: ApplicationStream }) {
  const activity = useQuery({ queryKey: ["activity", "application", a.id], queryFn: () => api.get<ActivityEvent[]>(`/api/activity?limit=8&applicationId=${a.id}`) });
  const ports = a.host ? [] : publishedPortsOf(a.ports);
  return (
    <div className="grid gap-10 lg:grid-cols-3">
      <div className="min-w-0 space-y-10 lg:col-span-2">
        {a.capabilities.connect && <Connection application={a} />}
        {a.capabilities.metrics && a.status !== "waiting" && <Load application={a} stream={stream} />}
        {a.capabilities.services && <Services services={a.services} />}
        <Section title="Recent activity">
          <Panel>{activity.data ? <EventList events={activity.data} compact /> : <Skeleton className="m-4 h-16" />}</Panel>
        </Section>
      </div>
      <div className="min-w-0 space-y-10">
        {ports.length > 0 && !a.capabilities.connect && (
          <Section title="Addresses">
            <Panel className="divide-y divide-border text-[13px]">
              {ports.map((p) => {
                const url = webAddress(p);
                return (
                  <div key={`${p.protocol}${p.host}`} className="space-y-0.5 px-4 py-3">
                    <p className="text-xs text-muted-foreground">{[p.label || (a.capabilities.services ? p.service : ""), EXPOSURE_LABEL[p.exposure]].filter(Boolean).join(" · ")}</p>
                    {url ? <a href={url} target="_blank" rel="noreferrer" className="break-all font-mono underline underline-offset-2">{url}</a> : <p className="font-mono">Port {portText(p)}</p>}
                  </div>
                );
              })}
            </Panel>
          </Section>
        )}
        {a.host && a.endpoints.length > 0 && <Endpoints application={a} />}
        <Version application={a} />
      </div>
    </div>
  );
}

/** Where a platform makes the application reachable. It decides that; here it can only be read. */
function Endpoints({ application: a }: { application: ApplicationDetail }) {
  return (
    <Section title="Addresses">
      <Panel className="divide-y divide-border text-[13px]">
        {a.endpoints.map((e) => (
          <div key={`${e.name}${e.protocol}${e.port}`} className="space-y-0.5 px-4 py-3">
            <p className="text-xs text-muted-foreground">{e.name} · {SCOPE_LABEL[e.scope]}</p>
            <div className="flex items-center justify-between gap-2">
              {e.url && e.open ? <a href={e.url} target="_blank" rel="noreferrer" className="min-w-0 break-all font-mono underline underline-offset-2">{e.url}</a> : <span className="min-w-0 break-all font-mono">{endpointText(e)}</span>}
              {e.host && <CopyButton value={endpointText(e)} />}
            </div>
            {(!e.open || e.message) && <p className="break-words text-xs text-muted-foreground">{e.message ?? "Not open"}</p>}
          </div>
        ))}
      </Panel>
    </Section>
  );
}

/** What a plugin's configuration asks for, ready to copy. */
function Connection({ application: a }: { application: ApplicationDetail }) {
  const canReveal = useCan("application.configure");
  return (
    <Section title="Use with a Minecraft server" description={a.host ? `Enter these values in the plugin's configuration. The computer of the server has to reach ${a.host.name}'s network.` : "Enter these values in the plugin's configuration, for a server on this computer."}>
      <Panel>
        <dl className="divide-y divide-border text-[13px]">
          {a.connection.map((c) => (
            <div key={c.label} className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2">
              <dt className="w-24 shrink-0 text-muted-foreground">{c.label}</dt>
              <dd className="flex min-w-0 flex-1 items-center justify-between gap-2">
                {c.value !== null ? <><span className="min-w-0 break-all font-mono">{c.value}</span><CopyButton value={c.value} /></> : !a.capabilities.reveal ? <span className="text-muted-foreground">Kept by {a.host?.name}</span> : canReveal ? <StoredValue applicationId={a.id} name={c.secret!} /> : <span className="text-muted-foreground">Ask an administrator</span>}
              </dd>
            </div>
          ))}
        </dl>
      </Panel>
    </Section>
  );
}

const SERVICE_LABEL: Record<ServiceState["state"], string> = { missing: "Not created", created: "Waiting", running: "Running", paused: "Paused", restarting: "Restarting", exited: "Stopped", dead: "Failed" };

function Services({ services }: { services: ServiceState[] }) {
  return (
    <Section title="Services">
      <Panel>
        <ul className="divide-y divide-border">
          {services.map((s) => {
            const bad = s.health === "unhealthy" || s.state === "dead" || s.outOfMemory || (s.state === "exited" && !!s.exitCode);
            return (
              <li key={s.name} className="flex items-center gap-3 px-4 py-3 text-[13px]">
                <span className="min-w-0 flex-1 truncate font-medium">{s.name}</span>
                <span className="text-xs text-muted-foreground">
                  {s.outOfMemory ? "Memory limit reached" : s.state === "running" && s.startedAt ? `for ${formatDuration(Date.now() - s.startedAt)}` : s.state === "exited" && s.exitCode !== null ? (s.exitCode === 0 ? "Finished" : `Exit code ${s.exitCode}`) : ""}
                </span>
                <Badge variant={bad ? "danger" : s.state === "running" ? (s.health === "starting" ? "warning" : "success") : "default"}>{s.health === "unhealthy" ? "Not healthy" : SERVICE_LABEL[s.state]}</Badge>
              </li>
            );
          })}
        </ul>
      </Panel>
    </Section>
  );
}

function Version({ application: a }: { application: ApplicationDetail }) {
  const canConfigure = useCan("application.configure");
  const check = useAction(() => api.post<ApplicationDetail>(`/api/applications/${a.id}/updates/check`), { invalidate: [["application", a.id], ["applications"]], success: (d) => (d.updateAvailable ? "An update is available" : "Everything is up to date") });
  return (
    <Section title={a.images.length > 1 ? "Images" : "Image"}>
      <Panel className="text-[13px]">
        <ul className="divide-y divide-border">{a.images.map((i) => <li key={i} className="break-all px-4 py-3 font-mono">{i}</li>)}</ul>
        {a.capabilities.updates && (
          <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-2.5">
            <p className="text-xs text-muted-foreground">{a.updatesCheckedAt ? `Checked ${timeAgo(a.updatesCheckedAt)}` : "Not checked for updates yet"}</p>
            {canConfigure && <Button variant="ghost" size="xs" onClick={() => check.mutate()} loading={check.isPending} disabled={!a.revision}>{!check.isPending && <RefreshCw />} Check now</Button>}
          </div>
        )}
      </Panel>
    </Section>
  );
}

// ---- load ------------------------------------------------------------------------------

type Range = ApplicationMetricHistory["range"];
const RANGES: { value: Range; label: string }[] = [{ value: "1h", label: "1 h" }, { value: "24h", label: "24 h" }, { value: "7d", label: "7 d" }, { value: "30d", label: "30 d" }];
const LENGTH: Record<Range, number> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };
const pct = (v: number) => `${v.toFixed(v < 10 ? 1 : 0)}%`;
const rate = (v: number) => `${formatBytes(Math.round(v))}/s`;

function Load({ application: a, stream }: { application: ApplicationDetail; stream: ApplicationStream }) {
  const [range, setRange] = React.useState<Range>("1h");
  const [live, setLive] = React.useState<ApplicationMetrics[]>([]);
  const now = stream.metrics;
  React.useEffect(() => { if (now) setLive((l) => (l.at(-1)?.ts === now.ts ? l : [...l.slice(-999), now])); }, [now]);
  // gcTime 0: a cached history would hide what was sampled while this page was closed.
  const q = useQuery({ queryKey: ["application-metrics", a.id, range], queryFn: () => api.get<ApplicationMetricHistory>(`/api/applications/${a.id}/metrics?range=${range}`), gcTime: 0, refetchOnWindowFocus: false, refetchInterval: range === "1h" ? false : 60_000 });
  const points = React.useMemo(() => {
    if (!q.data) return [];
    if (q.data.range !== "1h") { const half = q.data.resolutionMs / 2; return q.data.buckets.map((b) => ({ ts: b.ts + half, cpu: b.cpuAvg, memory: b.memoryAvg, net: b.rxAvg + b.txAvg })); }
    const last = q.data.samples.at(-1)?.ts ?? 0;
    return [...q.data.samples, ...live.filter((m) => m.ts > last)].map((m) => ({ ts: m.ts, cpu: m.cpuPercent, memory: m.memoryBytes, net: m.rxPerSecond === null && m.txPerSecond === null ? null : (m.rxPerSecond ?? 0) + (m.txPerSecond ?? 0) }));
  }, [q.data, live]);
  const to = Math.max(points.at(-1)?.ts ?? 0, q.dataUpdatedAt || 0) || Date.now();
  // A window much longer than the data would squeeze the line against the right edge.
  const from = Math.max(to - LENGTH[range], Math.min(points[0]?.ts ?? 0, to - 5 * 60_000));
  const peak = (k: "cpu" | "memory" | "net") => points.reduce((m, p) => Math.max(m, p[k] ?? 0), 0);
  const mean = (k: "cpu" | "memory" | "net") => { const v = points.map((p) => p[k]).filter((x) => x !== null); return v.length ? v.reduce((n, x) => n + x, 0) / v.length : null; };
  const detail = (k: "cpu" | "memory" | "net", f: (v: number) => string) => { const m = mean(k); return m === null ? "—" : `avg ${f(m)} · peak ${f(peak(k))}`; };
  const series = (k: "cpu" | "memory" | "net") => points.map((p) => ({ ts: p.ts, v: p[k] }));
  const limit = a.definition.services.some((s) => s.memoryMb === 0) ? null : a.definition.services.reduce((n, s) => n + (s.memoryMb ?? DEFAULT_APP_MEMORY_MB), 0) * 1024 ** 2;
  const none = <Unavailable reason="The application is not running" />;
  const empty = a.status === "stopped" ? "The application is stopped" : "No readings yet";
  const common = { from, to, empty, gapMs: range === "1h" ? (a.host ? 3 * 60_000 : undefined) : range === "24h" ? 3 * 60_000 : 3 * 3_600_000 };
  return (
    <Section title="Load" actions={<SegmentedControl aria-label="Time range" value={range} onValueChange={setRange} options={a.host ? RANGES.filter((r) => r.value !== "30d") : RANGES} />}>
      <div className="grid gap-4 md:grid-cols-2">
        <MetricChart title="CPU" {...common} points={series("cpu")} max={Math.max(10, Math.ceil(peak("cpu") / 10) * 10)} format={pct} axisFormat={(v) => `${Math.round(v)}%`} stat={{ value: now?.cpuPercent != null ? pct(now.cpuPercent) : none, detail: detail("cpu", pct), hint: "100% equals one fully used core", icon: <Cpu /> }} />
        <MetricChart title="Memory" {...common} points={series("memory")} max={Math.max(limit ?? 0, peak("memory"), 64 * 1024 ** 2)} reference={limit && a.capabilities.limits ? { value: limit, label: "limit" } : undefined} format={(v) => formatBytes(v)} stat={{ value: now?.memoryBytes != null ? formatBytes(now.memoryBytes) : none, detail: detail("memory", formatBytes), hint: limit && a.capabilities.limits ? `Limit ${formatBytes(limit)}` : "No limit", icon: <MemoryStick /> }} />
        {(a.capabilities.network || a.host) && <MetricChart title="Network" className="md:col-span-2" {...common} points={series("net")} max={Math.max(1024, peak("net"))} format={rate} stat={{ value: now?.rxPerSecond != null ? rate((now.rxPerSecond ?? 0) + (now.txPerSecond ?? 0)) : none, detail: detail("net", rate), hint: "Received and sent together", icon: <Network /> }} />}
      </div>
    </Section>
  );
}
