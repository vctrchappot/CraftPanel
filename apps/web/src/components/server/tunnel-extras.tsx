"use client";

import * as React from "react";
import { AlertTriangle, RotateCw } from "lucide-react";
import { Button, Callout, ConfirmDialog, Panel, Section, Switch } from "@craftpanel/ui";
import type { ServerDetail, ServerTunnels } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useAction } from "@/lib/queries";
import { AddressBox, Code, Ext, StatusLine, ToggleButton, TryAgain, tunnelKeys, useTunnelToggle } from "./tunnel-parts";
import { CopyButton } from "../copy-button";

/** Players' real addresses through playit.gg and Pinggy, so IP bans work. */
export function RealAddresses({ server: s, t }: { server: ServerDetail; t: ServerTunnels }) {
  const toggle = useTunnelToggle(s.id, "real-ips");
  const { enabled, restart } = t.realIps;
  const id = React.useId();
  return (
    <Panel className="flex items-start justify-between gap-4 p-5 text-[13px]">
      <div className="space-y-1.5">
        <label htmlFor={id} className="font-medium">
          Show players&apos; real IP addresses
        </label>
        <p className="text-muted-foreground">
          {enabled
            ? "IP bans and plugins see where players come from. The server only accepts players from playit.gg or a quick link, so people at home use that address too."
            : "Without this every player appears with this computer's own IP address, and an IP ban would lock out everyone who uses the tunnel. While it is on, people at home also have to join through the tunnel's address."}
        </p>
        {restart && (
          <p className="flex items-center gap-1.5 text-warning">
            <RotateCw className="size-3.5" /> Restart the server to apply it.
          </p>
        )}
      </div>
      <Switch id={id} checked={enabled} disabled={toggle.isPending} onCheckedChange={(v) => toggle.mutate({ enabled: v })} />
    </Panel>
  );
}

/** Phones, consoles and Windows players through Geyser and Floodgate. */
export function BedrockPlayers({ server: s, t, forwardTarget }: { server: ServerDetail; t: ServerTunnels; forwardTarget: string | null }) {
  const b = t.bedrock;
  const mayInstall = useCan("plugins.manage");
  const toggle = useTunnelToggle(s.id, "bedrock");
  const velocity = s.software === "velocity";
  return (
    <Section title="Bedrock players" description="Let people on phones, tablets, consoles and Minecraft for Windows join this Java server.">
      {t.behindProxy ? (
        <Panel className="p-5 text-[13px] text-muted-foreground">
          Switch this on for the proxy{" "}
          <a className="text-foreground underline underline-offset-2" href={`/server/?id=${t.behindProxy.id}&tab=network`}>
            {t.behindProxy.name}
          </a>
          . Bedrock players then reach every server behind it.
        </Panel>
      ) : b.unsupported ? (
        <Panel className="p-5 text-[13px] text-muted-foreground">{b.unsupported}, and Bedrock players need Geyser. Switch the server to Paper, Fabric or NeoForge under Software to use it.</Panel>
      ) : (
        <Panel className="divide-y divide-border text-[13px]">
          <div className="space-y-3 p-5 text-muted-foreground">
            {b.enabled ? (
              <p>
                Geyser translates between the two editions, and Floodgate lets players in with their Xbox account instead of a Java one. Their names start with a dot.
                {b.port === null && " Geyser was installed by hand, so CraftPanel doesn't know its port. Turn it off and on here to let CraftPanel look after it."}
              </p>
            ) : (
              <p>
                CraftPanel installs Geyser and Floodgate{velocity ? "" : `, and ViaVersion if your Minecraft version needs it`}. Bedrock players sign in with their Xbox account and don&apos;t have to buy the Java edition.
              </p>
            )}
            {b.enabled && b.restart && (
              <p className="flex items-center gap-1.5 text-warning">
                <RotateCw className="size-3.5" /> Restart the server to apply it.
              </p>
            )}
            {mayInstall ? <ToggleButton toggle={toggle} on={b.enabled} /> : <p>You need the permission to manage plugins for this.</p>}
          </div>
          {b.enabled && b.port !== null && (
            <>
              <BedrockAddresses server={s} t={t} port={b.port} forwardTarget={forwardTarget} />
              <div className="space-y-2 p-5 text-muted-foreground">
                <p className="font-medium text-foreground">Good to know</p>
                <ul className="list-disc space-y-1.5 pl-5">
                  <li>In Minecraft: Play → Servers → Add Server, then enter address and port separately. The game may ask once whether to trust the server.</li>
                  <li>
                    Consoles only list featured servers, so friends on a console need a workaround. <Ext href="https://geysermc.org/wiki/geyser/using-geyser-with-consoles/">Geyser&apos;s guide</Ext> explains it.
                  </li>
                  <li>
                    With a whitelist, add Bedrock players in the console with <Code>fwhitelist add Name</Code>.
                  </li>
                  {!velocity && (
                    <li>
                      If their chat messages don&apos;t arrive, set <Code>enforce-secure-profile</Code> to <Code>false</Code> in the server&apos;s settings.
                    </li>
                  )}
                </ul>
              </div>
            </>
          )}
        </Panel>
      )}
    </Section>
  );
}

function BedrockAddresses({ server: s, t, port, forwardTarget }: { server: ServerDetail; t: ServerTunnels; port: number; forwardTarget: string | null }) {
  const p = t.bedrock.playit;
  const toggle = useTunnelToggle(s.id, "playit-bedrock");
  const remove = useAction(() => api.del(`/api/servers/${s.id}/tunnels/playit-bedrock`), { success: "Tunnel removed", invalidate: tunnelKeys(s.id) });
  const [confirm, setConfirm] = React.useState(false);
  const router = t.upnp.state === "online" && t.upnp.address ? withoutPort(t.upnp.address) : null;
  const linked = t.playit.account.linked && !t.playit.account.unsupported;
  return (
    <>
      <div className="space-y-3 p-5 text-muted-foreground">
        <p className="font-medium text-foreground">At home</p>
        {forwardTarget ? <HostAndPort host={forwardTarget} port={port} /> : <p>This computer&apos;s local address and port {port}.</p>}
        <p>
          If nobody can join, allow port {port} for TCP and UDP in this computer&apos;s firewall.
          {t.tailscale?.state === "running" && t.tailscale.ip && (
            <>
              {" "}
              Over Tailscale the address is <Code>{t.tailscale.ip}</Code>, with the same port.
            </>
          )}
        </p>
      </div>
      <div className="space-y-3 p-5 text-muted-foreground">
        <p className="font-medium text-foreground">Over the internet</p>
        {router && (
          <>
            <p>Your router forwards the Bedrock port too:</p>
            <HostAndPort host={router} port={port} />
          </>
        )}
        {linked ? (
          <>
            {p.state === "off" && <p>Bedrock players need their own playit.gg tunnel, next to the one for Java players.</p>}
            <StatusLine status={p} />
            {p.state === "online" && p.address && <SplitAddress address={p.address} />}
            <div className="flex flex-wrap gap-2">
              <ToggleButton toggle={toggle} on={p.state !== "off"} labels={["Turn on playit.gg for Bedrock", "Turn off"]} />
              <TryAgain toggle={toggle} status={p} />
              {p.exists && (
                <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>
                  Remove tunnel
                </Button>
              )}
            </div>
          </>
        ) : (
          !router && <p>Link playit.gg above, or turn on port forwarding there; it then covers the Bedrock port too. Quick links, ngrok, e4mc and your own server only carry Java players.{t.minekube && " Minekube Connect brings its own Bedrock support and needs nothing here."}</p>
        )}
        {t.realIps.enabled && (
          <Callout variant="warning" icon={<AlertTriangle />} title="Real IP addresses are on">
            Bedrock players can&apos;t join while the server only accepts players from the tunnel. Switch that off above.
          </Callout>
        )}
      </div>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Remove the Bedrock tunnel?"
        description="The tunnel is deleted at playit.gg and its address stops working. To pause it and keep the address, turn it off instead."
        confirmLabel="Remove tunnel"
        destructive
        onConfirm={() => remove.mutateAsync()}
      />
    </>
  );
}

const withoutPort = (address: string) => (/^\[.*\]/.exec(address)?.[0].slice(1, -1) ?? (address.split(":").length === 2 ? address.split(":")[0]! : address));

function SplitAddress({ address }: { address: string }) {
  const port = /:(\d+)$/.exec(address)?.[1];
  return port ? <HostAndPort host={withoutPort(address)} port={Number(port)} /> : <AddressBox value={address} />;
}

/** Minecraft Bedrock asks for the two in separate fields. */
function HostAndPort({ host, port }: { host: string; port: number }) {
  return (
    <dl className="grid max-w-xl gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
      {[["Address", host], ["Port", String(port)]].map(([label, value]) => (
        <div key={label} className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
          <div className="min-w-0">
            <dt className="text-xs">{label}</dt>
            <dd className="break-all font-mono text-foreground">{value}</dd>
          </div>
          <CopyButton value={value!} />
        </div>
      ))}
    </dl>
  );
}
