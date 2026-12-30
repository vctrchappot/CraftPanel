"use client";

import * as React from "react";
import { Database, Gamepad2, Package, Wrench } from "lucide-react";
import { Button, Callout, cn } from "@craftpanel/ui";
import { blueprint, type ApplicationEndpoint, type ApplicationHostRef, type ApplicationPort, type ApplicationsState, type ApplicationSummary, type Blueprint } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useAction } from "@/lib/queries";
import { CopyButton } from "../copy-button";

const CATEGORY_ICON: Record<Blueprint["category"], React.ReactNode> = { database: <Database />, tool: <Wrench />, game: <Gamepad2 /> };

/** What kind of application it is, not whose: no logos. */
export function ApplicationIcon({ blueprint: id, size = 40, className }: { blueprint: string | null; size?: number; className?: string }) {
  const b = blueprint(id);
  return (
    <span
      aria-hidden
      style={{ width: size, height: size }}
      className={cn("flex shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50 text-muted-foreground [&_svg]:size-[45%]", className)}
    >
      {b ? CATEGORY_ICON[b.category] : <Package />}
    </span>
  );
}

/** The first image; further ones are counted. */
export function applicationKind(a: Pick<ApplicationSummary, "images">): string {
  const first = a.images[0] ?? "";
  return a.images.length > 1 ? `${first} + ${a.images.length - 1} more` : first;
}

export const publishedPortsOf = (ports: ApplicationSummary["ports"]) => ports.filter((p) => p.host !== null);
export const portText = (p: Pick<ApplicationPort, "host" | "protocol">) => `${p.host}${p.protocol === "udp" ? "/udp" : ""}`;

export const EXPOSURE_LABEL: Record<ApplicationPort["exposure"], string> = { internal: "Only the application itself", local: "This computer", network: "Network" };

/** Where a page of the application opens: the host this dashboard was opened with, or null when only the computer itself reaches it. */
export function webAddress(p: ApplicationPort): string | null {
  if (!p.web || p.protocol !== "tcp" || p.host === null || typeof window === "undefined") return null;
  const here = window.location.hostname;
  const local = here === "localhost" || here === "[::1]" || here.startsWith("127.");
  if (p.exposure === "local" && !local) return null;
  return `http://${p.exposure === "local" ? "127.0.0.1" : here}:${p.host}/`;
}

/** Docker is missing or doesn't answer; says what to do. */
export function EngineProblem({ state, className }: { state: ApplicationsState | undefined; className?: string }) {
  if (!state || state.engine.connected) return null;
  return (
    <Callout variant="warning" title={state.engine.problem ?? "Docker doesn't answer"} className={className}>
      {state.engine.hint}
    </Callout>
  );
}

/** A platform is paused or doesn't answer. Silence says nothing about what runs there. */
export function HostProblem({ host: h, className }: { host: ApplicationHostRef | undefined; className?: string }) {
  if (!h || (h.connected && !h.paused)) return null;
  return h.paused
    ? <Callout title={`${h.name} is paused`} className={className}>CraftPanel doesn&apos;t talk to it until an owner resumes it under Settings. What runs there keeps running.</Callout>
    : <Callout variant="warning" title={`No connection to ${h.name}`} className={className}>{[h.problem && `${h.problem.replace(/\.$/, "")}.`, h.hint].filter(Boolean).join(" ")} What runs there keeps running.</Callout>;
}

/** An address of a connected platform, ready to copy; a path-less host is still being assigned. */
export const endpointText = (e: ApplicationEndpoint) => (e.url ?? (e.host ? `${e.host.includes(":") ? `[${e.host}]` : e.host}:${e.port}` : `Port ${e.port}`));
export const SCOPE_LABEL: Record<ApplicationEndpoint["scope"], string> = { private: "Private network", network: "Network", public: "Internet" };

/** A stored value: hidden until asked for. Asking is recorded in the audit log. */
export function StoredValue({ applicationId, name }: { applicationId: string; name: string }) {
  const [value, setValue] = React.useState<string | null>(null);
  const reveal = useAction(() => api.post<{ value: string }>(`/api/applications/${applicationId}/secrets/reveal`, { name }), { onSuccess: (r) => setValue(r.value) });
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      <span className={cn("min-w-0 break-all font-mono", value === null && "text-muted-foreground")}>{value ?? "••••••••"}</span>
      {value === null ? (
        <Button variant="ghost" size="xs" onClick={() => reveal.mutate()} loading={reveal.isPending} aria-label={`Show ${name}`}>Show</Button>
      ) : (
        <>
          <CopyButton value={value} />
          <Button variant="ghost" size="xs" onClick={() => setValue(null)}>Hide</Button>
        </>
      )}
    </span>
  );
}

/** A random password that is safe to type into any configuration file. */
export function randomPassword(length = 24): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  let out = "";
  while (out.length < length) for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) if (byte < alphabet.length * 4 && out.length < length) out += alphabet[byte % alphabet.length];
  return out;
}

/** The nearest free port on this computer, or the wish itself when that can't be found out. */
export async function freePort(port: number, protocol: "tcp" | "udp", application?: string): Promise<number> {
  return api.get<{ port: number }>(`/api/applications/port?port=${port}&protocol=${protocol}${application ? `&application=${application}` : ""}`).then((r) => r.port, () => port);
}

/** Settings most people never need. */
export function Advanced({ label = "Advanced", children }: { label?: string; children: React.ReactNode }) {
  return (
    <details className="group rounded-lg border border-border">
      <summary className="cursor-pointer select-none rounded-lg px-4 py-3 text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">{label}</summary>
      <div className="space-y-5 border-t border-border p-4">{children}</div>
    </details>
  );
}
