"use client";

import * as React from "react";
import { AlertTriangle, CheckCircle2, ExternalLink, HelpCircle, Satellite, XCircle } from "lucide-react";
import { Button, Field, NativeSelect, Panel, Section } from "@craftpanel/ui";
import type { ExternalCheck, ExternalCheckTarget, PublicAddress } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { formatTime } from "@/lib/format";
import { useAction } from "@/lib/queries";

const ICONS = {
  online: <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />,
  offline: <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" />,
  other: <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />,
  unknown: <HelpCircle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />,
};
const RESULTS = { online: "Online", offline: "Offline", unavailable: "Not available" };

/** Lets independent services on the internet look for the server. */
export function OutsideCheck({ serverId, addresses, ownName }: { serverId: string; addresses: PublicAddress[]; ownName: string | null }) {
  const [picked, setPicked] = React.useState<ExternalCheckTarget | null>(null);
  const [result, setResult] = React.useState<ExternalCheck | null>(null);
  const target = picked && (picked === "public" || addresses.some((a) => a.provider === picked)) ? picked : (addresses[0]?.provider ?? "public");
  const chosen = addresses.find((a) => a.provider === target)?.address;
  React.useEffect(() => setResult(null), [target, chosen]);
  const check = useAction(() => api.post<ExternalCheck>(`/api/servers/${serverId}/network/check-from-outside`, { target }), { onSuccess: setResult });
  const id = React.useId();
  const nextAt = Math.min(...(result?.services.flatMap((s) => s.nextAt ?? []) ?? []));

  return (
    <Section title="Check from outside" description="Independent services on the internet look for your server, as a friend's game would. They get the address you check: mcstatus.io first, mcsrvstat.us for a second opinion.">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Address" htmlFor={id} className="min-w-0 flex-1 basis-56">
          <NativeSelect id={id} value={target} onChange={(e) => setPicked(e.target.value as ExternalCheckTarget)} disabled={check.isPending}>
            {addresses.map((a) => (
              <option key={a.provider} value={a.provider}>
                {a.address}
              </option>
            ))}
            <option value="public">{ownName ? `${ownName} (dynamic DNS)` : "Your public IP address (port forwarding)"}</option>
          </NativeSelect>
        </Field>
        <Button variant="secondary" onClick={() => check.mutate()} loading={check.isPending}>
          <Satellite /> Check now
        </Button>
      </div>
      <div role="status">
        {result && (
          <Panel className="divide-y divide-border text-[13px]">
            <div className="flex gap-3 px-4 py-3">
              {ICONS[result.state]}
              <div className="min-w-0 space-y-1">
                <p className="break-words font-medium">{result.message}</p>
                {result.hint && <p className="text-muted-foreground">{result.hint}</p>}
              </div>
            </div>
            {(result.version || result.players || result.motd) && (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 px-4 py-3 [&_dd]:break-words [&_dt]:text-muted-foreground">
                {result.version && (
                  <>
                    <dt>Version</dt>
                    <dd>{result.version}</dd>
                  </>
                )}
                {result.players && (
                  <>
                    <dt>Players</dt>
                    <dd>
                      {result.players.online} of {result.players.max}
                    </dd>
                  </>
                )}
                {result.motd && (
                  <>
                    <dt>Message</dt>
                    <dd className="whitespace-pre-line">{result.motd}</dd>
                  </>
                )}
              </dl>
            )}
            {result.services.map((s) => (
              <div key={s.name} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2.5">
                <p>
                  {s.name}: {RESULTS[s.result]}
                  {s.checkedAt && <span className="text-muted-foreground">, asked at {formatTime(s.checkedAt)}</span>}
                </p>
                <a href={s.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">
                  Open report <ExternalLink aria-hidden className="size-3.5" />
                </a>
              </div>
            ))}
          </Panel>
        )}
      </div>
      {Number.isFinite(nextAt) && <p className="text-xs text-muted-foreground">The services repeat an answer for a while. The next new one is possible from {formatTime(nextAt)}.</p>}
    </Section>
  );
}
