"use client";

import * as React from "react";
import { AlertTriangle, Check, CheckCircle2, Loader2, Radar } from "lucide-react";
import { Button, Callout, cn } from "@craftpanel/ui";
import type { ServerTunnels, TunnelProviderId, TunnelStatus, TunnelTest } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useAction } from "@/lib/queries";
import { CopyButton } from "../copy-button";

/** Everything that shows this server's addresses. */
export const tunnelKeys = (id: string) => [["tunnels", id], ["network", id], ["overview", id], ["server", id]];

/** Switches one way on or off. */
export function useTunnelToggle(id: string, name: string) {
  return useAction((body: { enabled: boolean; port?: number; address?: string }) => api.put(`/api/servers/${id}/tunnels/${name}`, body), { invalidate: tunnelKeys(id) });
}

/** The button for a way that is either on (whatever its state) or off. */
export function ToggleButton({ toggle, on, labels = ["Turn on", "Turn off"], disabled, port }: { toggle: ReturnType<typeof useTunnelToggle>; on: boolean; labels?: [string, string]; disabled?: boolean; port?: number }) {
  return (
    <Button size="sm" variant={on ? "secondary" : "default"} onClick={() => toggle.mutate({ enabled: !on, ...(on ? {} : { port }) })} loading={toggle.isPending} disabled={!on && disabled}>
      {on ? labels[1] : labels[0]}
    </Button>
  );
}

export const hostPort = (t: ServerTunnels) => `${t.target.host.includes(":") ? `[${t.target.host}]` : t.target.host}:${t.target.port}`;

/** Asks for the server through its public address, like a player's game would. */
export function TestAddress({ serverId, provider, address }: { serverId: string; provider: TunnelProviderId; address: string }) {
  const [result, setResult] = React.useState<TunnelTest | null>(null);
  React.useEffect(() => setResult(null), [address]);
  const test = useAction(() => api.post<TunnelTest>(`/api/servers/${serverId}/tunnels/test`, { provider }), { onSuccess: setResult });
  return (
    <div className="space-y-2">
      <Button size="sm" variant="secondary" onClick={() => test.mutate()} loading={test.isPending}>
        <Radar /> Test address
      </Button>
      <div role="status">
        {result &&
          (result.ok ? (
            <p className="flex items-start gap-2">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
              <span className="min-w-0 break-words">
                {result.message}
                {result.latencyMs !== null && `, in ${result.latencyMs} ms`}. {result.hint ?? "Friends can join."}
              </span>
            </p>
          ) : (
            <Callout variant="warning" icon={<AlertTriangle />} title={<span className="break-words">{result.message}</span>} className="max-w-xl">
              {result.hint}
            </Callout>
          ))}
      </div>
    </div>
  );
}

/** For a way that is on but was refused; switching it on again starts over. */
export function TryAgain({ toggle, status }: { toggle: ReturnType<typeof useTunnelToggle>; status: TunnelStatus }) {
  if (status.state !== "error") return null;
  return (
    <Button size="sm" onClick={() => toggle.mutate({ enabled: true })} loading={toggle.isPending}>
      Try again
    </Button>
  );
}

export function Steps({ children }: { children: React.ReactNode }) {
  return <ol className="space-y-5">{children}</ol>;
}

export function Step({ n, title, done, disabled, children }: { n: number; title: string; done?: boolean; disabled?: boolean; children?: React.ReactNode }) {
  return (
    <li className={cn("flex gap-3", disabled && "opacity-50")}>
      <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium", done ? "border-success/40 text-success" : "border-border text-muted-foreground")}>{done ? <Check className="size-3.5" aria-label="Done" /> : n}</span>
      <div className="min-w-0 flex-1 space-y-2 pt-0.5 text-[13px] text-muted-foreground">
        <p className="font-medium text-foreground">{title}</p>
        {children}
      </div>
    </li>
  );
}

export function StatusLine({ status }: { status: TunnelStatus }) {
  if (status.state === "error")
    return (
      <Callout variant="danger" icon={<AlertTriangle />} title={status.message}>
        {status.hint}
      </Callout>
    );
  if (status.state === "starting") return <Waiting>{status.message ?? "Connecting"}</Waiting>;
  return status.message ? <p>{status.message}</p> : null;
}

export function Waiting({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" className="flex items-center gap-2">
      <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> {children}…
    </p>
  );
}

export function ShareAddress({ address, running }: { address: string; running: boolean }) {
  return (
    <>
      <AddressBox value={address} />
      <p>In Minecraft: Multiplayer → Add Server → paste the address.{running ? "" : " Start the server first; until then nobody can join."}</p>
    </>
  );
}

export function AddressBox({ value }: { value: string }) {
  return (
    <div className="flex max-w-xl items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
      <span className="min-w-0 break-all font-mono text-foreground">{value}</span>
      <CopyButton value={value} />
    </div>
  );
}

export function Command({ children }: { children: string }) {
  const long = children.includes("\n");
  return (
    <div className={cn("flex justify-between gap-2 rounded-lg border border-border bg-muted/50 px-3 py-1.5", long ? "max-w-3xl items-start" : "max-w-xl items-center")}>
      <code tabIndex={long ? 0 : undefined} className={cn("scrollbar-thin min-w-0 overflow-auto font-mono text-xs [font-variant-ligatures:none] text-foreground", long ? "max-h-56 whitespace-pre py-1" : "whitespace-nowrap")}>{children}</code>
      <CopyButton value={children} />
    </div>
  );
}

export function Code({ children }: { children: React.ReactNode }) {
  return <code className="font-mono text-foreground">{children}</code>;
}

export function Ext({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-2">
      {children}
    </a>
  );
}
