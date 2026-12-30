"use client";

import * as React from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Callout, ChoiceCard, Field, NativeSelect } from "@craftpanel/ui";
import { LOCAL_HOST, type ApplicationDefinitionInput, type ApplicationHostNode, type ApplicationHostRef, type ApplicationsState, type HostIssue } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import { EngineProblem, HostProblem } from "./parts";

/** Where a new application runs. `host` is null for this computer. */
export interface Place { host: ApplicationHostRef | null; node: string | null; ready: boolean }

/** This computer, unless only a platform can take something now. */
export function usePlace(state: ApplicationsState | undefined) {
  const [choice, setChoice] = React.useState<{ host: string; node: string | null } | null>(null);
  const hosts = state?.hosts ?? [];
  const usual = state && !state.engine.connected ? (hosts.find((h) => h.connected && !h.paused)?.id ?? LOCAL_HOST) : LOCAL_HOST;
  const id = choice?.host ?? usual;
  const host = hosts.find((h) => h.id === id) ?? null;
  const place: Place = { host, node: host ? (choice?.node ?? null) : null, ready: host ? host.connected && !host.paused : !!state?.engine.connected };
  return [place, (to: string, node: string | null = null) => setChoice({ host: to, node })] as const;
}

/** The choice of where it runs. Without a connected platform there is nothing to choose, and nothing is shown. */
export function PlacePicker({ state, place, onChange }: { state: ApplicationsState | undefined; place: Place; onChange: (host: string, node?: string | null) => void }) {
  const hosts = (state?.hosts ?? []).filter((h) => !h.paused);
  if (!hosts.length) return <EngineProblem state={state} />;
  return (
    <div className="space-y-4">
      <div role="group" aria-labelledby="runs-on" className="space-y-2">
        <p id="runs-on" className="text-[13px] font-medium">Runs on</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <ChoiceCard selected={!place.host} onClick={() => onChange(LOCAL_HOST)}>
            <span className="block text-[13px] font-medium">This computer</span>
            <span className="mt-0.5 block text-xs text-muted-foreground">{state?.engine.connected ? "Docker, managed by CraftPanel" : "Docker doesn't answer"}</span>
          </ChoiceCard>
          {hosts.map((h) => (
            <ChoiceCard key={h.id} selected={place.host?.id === h.id} onClick={() => onChange(h.id)}>
              <span className="block truncate text-[13px] font-medium">{h.name}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">{h.connected ? `Managed by ${h.provider}` : "No connection"}</span>
            </ChoiceCard>
          ))}
        </div>
      </div>
      {place.host ? <HostProblem host={place.host} /> : <EngineProblem state={state} />}
      {place.host && place.ready && place.host.features.includes("nodes") && <Nodes host={place.host} node={place.node} onChange={(node) => onChange(place.host!.id, node)} />}
    </div>
  );
}

function Nodes({ host, node, onChange }: { host: ApplicationHostRef; node: string | null; onChange: (node: string | null) => void }) {
  const q = useQuery({ queryKey: ["application-host-nodes", host.id], queryFn: () => api.get<ApplicationHostNode[]>(`/api/application-hosts/${host.id}/nodes`) });
  const about = (n: ApplicationHostNode) => n.problem ?? (n.online ? (n.memoryFreeBytes === null ? null : `${formatBytes(n.memoryFreeBytes)} free`) : "offline");
  return (
    <Field label="Node" htmlFor="place-node" help={`Automatic lets ${host.name} choose.`}>
      <NativeSelect id="place-node" value={node ?? ""} onChange={(e) => onChange(e.target.value || null)} className="max-w-sm">
        <option value="">Automatic</option>
        {q.data?.map((n) => <option key={n.id} value={n.id} disabled={!n.online || !!n.problem}>{[n.name, about(n)].filter(Boolean).join(" · ")}</option>)}
      </NativeSelect>
    </Field>
  );
}

/** What of a definition a platform can't do, found out while it is edited. Empty for this computer. */
export function useIssues(host: Pick<ApplicationHostRef, "id"> | null, definition: ApplicationDefinitionInput | null): HostIssue[] {
  const text = React.useDeferredValue(definition ? JSON.stringify(definition) : null);
  const [settled, setSettled] = React.useState(text);
  React.useEffect(() => { const t = setTimeout(() => setSettled(text), 300); return () => clearTimeout(t); }, [text]);
  const q = useQuery({
    queryKey: ["application-host-check", host?.id, settled],
    queryFn: () => api.post<{ issues: HostIssue[] }>(`/api/application-hosts/${host!.id}/check`, { definition: JSON.parse(settled!) }),
    enabled: !!host && !!settled, placeholderData: keepPreviousData, staleTime: 5 * 60_000, retry: false,
  });
  return host && settled ? (q.data?.issues ?? []) : [];
}

export function Issues({ host, issues }: { host: string; issues: HostIssue[] }) {
  if (!issues.length) return null;
  return (
    <Callout variant="warning" title={`${host} can't run it like this`}>
      <ul className="space-y-2">
        {issues.map((i) => <li key={i.message} className="break-words"><span className="text-foreground">{i.message}</span>{i.hint && <span className="block">{i.hint}</span>}</li>)}
      </ul>
    </Callout>
  );
}
