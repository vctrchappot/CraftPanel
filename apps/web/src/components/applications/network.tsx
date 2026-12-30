"use client";

import * as React from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Globe } from "lucide-react";
import { Badge, Button, Callout, ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, Field, Input, Panel, Section, Skeleton } from "@craftpanel/ui";
import type { ApplicationDetail, ApplicationPort, ApplicationTunnelInfo } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useAction } from "@/lib/queries";
import { CopyButton } from "../copy-button";
import { EXPOSURE_LABEL, portText } from "./parts";

interface Network { tunnels: ApplicationTunnelInfo[]; relay: boolean }
type Provider = ApplicationTunnelInfo["provider"];

const PROVIDER: Record<Provider, { name: string; help: string }> = {
  vps: { name: "Your own server", help: "Goes through the server with a public address that you set up for your game servers." },
  upnp: { name: "Router port forwarding", help: "Asks your router (UPnP) to pass the port on to this computer." },
  manual: { name: "Address set up elsewhere", help: "For a domain, reverse proxy or tunnel you manage yourself. CraftPanel only shows it." },
};
const STATE: Record<ApplicationTunnelInfo["state"], { label: string; variant: "success" | "warning" | "danger" | "default" }> = {
  off: { label: "Off", variant: "default" }, starting: { label: "Connecting", variant: "warning" }, online: { label: "On", variant: "success" }, error: { label: "Not working", variant: "danger" },
};

export function NetworkTab({ application: a }: { application: ApplicationDetail }) {
  const q = useQuery({ queryKey: ["application-network", a.id], queryFn: () => api.get<Network>(`/api/applications/${a.id}/tunnels`), refetchInterval: (s) => (s.state.data?.tunnels.some((t) => t.state === "starting" || t.state === "error") ? 3000 : 30_000) });
  const published = a.ports.filter((p) => p.host !== null);
  const internal = a.ports.filter((p) => p.host === null);
  return (
    <div className="max-w-3xl space-y-10">
      <Section title="Ports" description={<>Change them under <Link href={`/application/?id=${a.id}&tab=settings`} className="underline underline-offset-2">Settings</Link>.</>}>
        <Panel className="divide-y divide-border">
          {[...published, ...internal].map((p) => (
            <div key={`${p.service}${p.protocol}${p.container}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-[13px]">
              <span className="w-24 font-mono">{p.host === null ? `${p.container}${p.protocol === "udp" ? "/udp" : ""}` : portText(p)}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{p.label || (a.capabilities.services ? p.service : p.web ? "Web page" : "")}</span>
              <Badge>{EXPOSURE_LABEL[p.exposure]}</Badge>
            </div>
          ))}
        </Panel>
        {published.some((p) => p.exposure === "network") && <p className="text-xs text-muted-foreground">Docker opens network ports past this computer&apos;s own firewall (ufw). Everyone in your network can reach them.</p>}
      </Section>
      {published.length > 0 && (
        <Section title="Internet" description="Only for applications that people elsewhere need. Databases don't belong here.">
          {q.data ? <div className="space-y-4">{published.map((p) => <PortAccess key={portText(p)} application={a} port={p} network={q.data} />)}</div> : <Skeleton className="h-32 rounded-lg" />}
        </Section>
      )}
    </div>
  );
}

function PortAccess({ application: a, port: p, network }: { application: ApplicationDetail; port: ApplicationPort; network: Network }) {
  const qc = useQueryClient();
  const key = `${p.protocol}:${p.host}`;
  const set = useAction((o: { provider: Provider; enabled: boolean; publicPort?: number; address?: string }) => api.put<Network>(`/api/applications/${a.id}/tunnels`, { port: key, ...o }), { onSuccess: (n) => qc.setQueryData(["application-network", a.id], n) });
  const [opening, setOpening] = React.useState<Provider | null>(null);
  const [value, setValue] = React.useState("");
  const providers: { id: Provider; blocked: string | null }[] = [
    ...(p.protocol === "tcp" ? [{ id: "vps" as const, blocked: network.relay ? null : "Set it up first on the Network tab of any game server." }] : []),
    { id: "upnp", blocked: p.exposure === "network" ? null : "The port must be reachable from the network first." },
    { id: "manual", blocked: null },
  ];
  const open = (provider: Provider) => { setValue(provider === "vps" ? String(p.host) : ""); setOpening(provider); };
  const enable = () => set.mutateAsync({ provider: opening!, enabled: true, ...(opening === "vps" ? { publicPort: Number(value) } : opening === "manual" ? { address: value.trim() } : {}) }).then(() => setOpening(null), () => undefined);
  return (
    <Panel>
      <p className="border-b border-border px-4 py-3 text-[13px] font-medium">Port <span className="font-mono">{portText(p)}</span>{p.label && ` · ${p.label}`}</p>
      <ul className="divide-y divide-border">
        {providers.map(({ id, blocked }) => {
          const t = network.tunnels.find((x) => x.port === key && x.provider === id);
          return (
            <li key={id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-[13px]">
              <div className="min-w-0 flex-1 basis-60 space-y-1">
                <p className="flex items-center gap-2 font-medium">{PROVIDER[id].name}{t && <Badge variant={STATE[t.state].variant}>{STATE[t.state].label}</Badge>}</p>
                {t?.address ? <p className="flex flex-wrap items-center gap-1"><span className="break-all font-mono">{t.address}</span><CopyButton value={t.address} /></p> : !t && <p className="text-muted-foreground">{blocked ?? PROVIDER[id].help}</p>}
                {t?.message && <p className={t.state === "error" ? "text-destructive" : "text-muted-foreground"}>{t.message}</p>}
                {t?.hint && <p className="text-muted-foreground">{t.hint}</p>}
              </div>
              {t
                ? <Button size="sm" variant="secondary" loading={set.isPending} onClick={() => set.mutate({ provider: id, enabled: false })}>Turn off</Button>
                : <Button size="sm" variant="secondary" disabled={!!blocked} onClick={() => open(id)} aria-label={`Turn on ${PROVIDER[id].name} for port ${portText(p)}`}>Turn on</Button>}
            </li>
          );
        })}
      </ul>
      {opening === "upnp" && (
        <ConfirmDialog open onOpenChange={() => setOpening(null)} title={`Open port ${portText(p)} to the internet?`} confirmLabel="Open port" onConfirm={() => set.mutateAsync({ provider: "upnp", enabled: true })}><Warning port={p} /></ConfirmDialog>
      )}
      {(opening === "vps" || opening === "manual") && (
        <Dialog open onOpenChange={() => setOpening(null)}>
          <DialogContent>
            <DialogHeader title={opening === "vps" ? `Open port ${portText(p)} to the internet?` : "Address people use"} description={PROVIDER[opening].help} />
            <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void enable(); }}>
              {opening === "vps" && <Warning port={p} />}
              <Field label={opening === "vps" ? "Port on your server" : "Address"} htmlFor="tunnel-value">
                <Input id="tunnel-value" type={opening === "vps" ? "number" : "text"} min={1} max={65535} value={value} onChange={(e) => setValue(e.target.value)} placeholder={opening === "manual" ? "app.example.com" : undefined} className="font-mono text-[13px]" />
              </Field>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setOpening(null)}>Cancel</Button>
                <Button type="submit" loading={set.isPending} disabled={!value.trim()}>{opening === "vps" ? "Open port" : "Save"}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </Panel>
  );
}

function Warning({ port }: { port: ApplicationPort }) {
  return (
    <Callout variant="warning" icon={port.web ? <AlertTriangle /> : <Globe />} title="Anyone on the internet can then try to connect">
      {port.web ? "The page is not encrypted: passwords typed into it could be read on the way. Use a reverse proxy with HTTPS for anything with a sign-in." : "Make sure the application itself asks for a password, and keep it up to date."}
    </Callout>
  );
}
