"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Boxes, Cloud, ExternalLink, Globe, Link2, Puzzle, Router, Server, ShieldCheck, Timer, Waypoints, type LucideIcon } from "lucide-react";
import { Badge, Button, Callout, ChoiceCard, ConfirmDialog, Field, Input, Panel, Section, Skeleton, cn } from "@craftpanel/ui";
import type { ServerDetail, ServerTunnels, TunnelProviderId, TunnelStatus, VpsSettings } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useAction } from "@/lib/queries";
import { BedrockPlayers, RealAddresses } from "./tunnel-extras";
import { AddressBox, Code, Command, Ext, hostPort, ShareAddress, StatusLine, Step, Steps, TestAddress, ToggleButton, TryAgain, tunnelKeys, useTunnelToggle, Waiting } from "./tunnel-parts";
import { CopyButton } from "../copy-button";

type Method = "playit" | "pinggy" | "upnp" | "tailscale" | "vps" | "ngrok" | "e4mc" | "minekube" | "manual";

const METHODS: { id: Method; icon: LucideIcon; name: string; summary: string; badge?: string }[] = [
  { id: "playit", icon: Globe, name: "playit.gg", summary: "Permanent address. Free, needs an account. CraftPanel sets it up.", badge: "Recommended" },
  { id: "pinggy", icon: Timer, name: "Quick link", summary: "Works at once without an account. Ends after 60 minutes." },
  { id: "upnp", icon: Router, name: "Port forwarding", summary: "Direct and fast, no third party. CraftPanel can ask your router." },
  { id: "tailscale", icon: ShieldCheck, name: "Tailscale", summary: "Private network for a fixed group. Friends install an app." },
  { id: "vps", icon: Server, name: "Own server", summary: "Your own relay on a rented server. CraftPanel connects to it." },
  { id: "ngrok", icon: Cloud, name: "ngrok", summary: "Known tunnel service. Its free plan asks for a payment card." },
  { id: "e4mc", icon: Puzzle, name: "e4mc", summary: "A mod with its own address. New address at every start." },
  { id: "minekube", icon: Boxes, name: "Minekube Connect", summary: "A plugin with a permanent address. No account. Listed publicly." },
  { id: "manual", icon: Link2, name: "Something else", summary: "Your own frp, bore or another tunnel. CraftPanel shows its address." },
];

interface Props {
  server: ServerDetail;
  port: number;
  forwardTarget: string | null;
}

/** Ways CraftPanel runs itself, with their current state. */
function statusOf(t: ServerTunnels, m: Method): TunnelStatus | null {
  return m === "manual" || m === "tailscale" ? null : t[m];
}
const isOn = (t: ServerTunnels, m: Method) => (m === "manual" ? !!t.manual.address : m === "tailscale" ? t.tailscale?.state === "running" : statusOf(t, m)?.state === "online");

/** The last card takes the space left in its row (two columns, then four). */
const fillRow = (count: number) => cn(count % 2 === 1 && "sm:col-span-2", count % 4 === 0 ? "lg:col-span-1" : count % 4 === 3 ? "lg:col-span-2" : "");

/** Every way to let people outside the home network join, each with its complete instructions. */
export function InternetAccess(props: Props) {
  const { server: s } = props;
  const q = useQuery({
    queryKey: ["tunnels", s.id],
    queryFn: () => api.get<ServerTunnels>(`/api/servers/${s.id}/tunnels`),
    // Quick while something is being set up, so the next step shows up by itself.
    refetchInterval: ({ state: { data: d } }) => (d && (d.playit.account.claim || [d.playit, d.pinggy, d.ngrok, d.vps, d.upnp, d.bedrock.playit].some((x) => x.state === "starting")) ? 2000 : 10_000),
  });
  const [picked, setPicked] = React.useState<Method | null>(null);
  const t = q.data;
  useRefreshAddresses(s.id, t);
  const methods = METHODS.filter((m) => (m.id !== "e4mc" && m.id !== "minekube") || t?.[m.id]);
  const method = picked ?? (t && METHODS.find((m) => (statusOf(t, m.id)?.state ?? "off") !== "off")?.id) ?? "playit";
  const proxied = method !== "tailscale" && method !== "manual";
  const relayed = proxied && method !== "upnp" && method !== "minekube";

  return (
    <>
      <Section title="Play over the internet" description="Pick one way. Only this server's Minecraft port is opened, never the CraftPanel dashboard.">
        <div role="group" aria-label="Way to connect" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {methods.map((m, i) => (
            <ChoiceCard key={m.id} selected={method === m.id} aria-pressed={method === m.id} onClick={() => setPicked(m.id)} className={cn("flex items-start gap-3 p-4 text-left", i === methods.length - 1 && fillRow(methods.length))}>
              <m.icon className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 space-y-1">
                <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                  {m.name}
                  {t && isOn(t, m.id) ? <Badge variant="success">On</Badge> : t && statusOf(t, m.id)?.state === "error" ? <Badge variant="danger">Problem</Badge> : m.badge && <Badge>{m.badge}</Badge>}
                </span>
                <span className="block text-xs text-muted-foreground">{m.summary}</span>
              </span>
            </ChoiceCard>
          ))}
        </div>

        {q.isError ? (
          <Callout variant="danger" icon={<AlertTriangle />} title="The tunnel status could not be loaded">
            Reload the page to try again.
          </Callout>
        ) : !t ? (
          <Skeleton className="h-48 rounded-lg" />
        ) : (
          <div className="space-y-4">
            {t.behindProxy && proxied && (
              <Callout variant="warning" icon={<Waypoints />} title={`Players reach this server through the proxy "${t.behindProxy.name}"`}>
                Set up internet access on <a href={`/server/?id=${t.behindProxy.id}&tab=network`}>{t.behindProxy.name}</a> instead. This server refuses direct connections.
              </Callout>
            )}
            {t.offlineMode && !t.behindProxy && method !== "tailscale" && (
              <Callout variant="danger" icon={<AlertTriangle />} title="This server doesn't check Minecraft accounts">
                Online mode is off, so anyone with the address can join under any name, including an operator&apos;s. Turn online mode on in Settings, or at least use the whitelist, before you open the server.
              </Callout>
            )}
            <Panel className="p-5">
              {method === "playit" && <Playit server={s} t={t} />}
              {method === "pinggy" && <Pinggy server={s} t={t} />}
              {method === "upnp" && <PortForwarding {...props} t={t} />}
              {method === "tailscale" && <Tailscale {...props} t={t} />}
              {method === "vps" && <OwnServer server={s} t={t} />}
              {method === "ngrok" && <Ngrok server={s} t={t} />}
              {method === "e4mc" && t.e4mc && <E4mc server={s} t={t} />}
              {method === "minekube" && t.minekube && <Minekube server={s} t={t} />}
              {method === "manual" && <OwnTunnel server={s} t={t} />}
            </Panel>
            {(method === "playit" || method === "pinggy") && !t.behindProxy && !t.realIps.unsupported ? (
              <RealAddresses server={s} t={t} />
            ) : (
              (relayed || method === "manual") && <p className="text-xs text-muted-foreground">Through a tunnel every player appears with this computer&apos;s own IP address. Ban players by name: an IP ban would lock out everyone who uses the tunnel.</p>
            )}
            {!t.persistent && ["playit", "pinggy", "vps", "ngrok"].includes(method) && (
              <p className="text-xs text-muted-foreground">Here a tunnel closes for a moment when the dashboard restarts or updates. With an up-to-date runtime service it stays open.</p>
            )}
          </div>
        )}
      </Section>
      {t && <BedrockPlayers server={s} t={t} forwardTarget={props.forwardTarget} />}
    </>
  );
}

/** The address cards elsewhere on the page follow as soon as something opens or closes. */
function useRefreshAddresses(serverId: string, t: ServerTunnels | undefined) {
  const key = t && [t.playit, t.pinggy, t.ngrok, t.vps, t.upnp, t.e4mc, t.minekube].map((x) => (x?.state === "online" ? x.address : "")).join(" ");
  const refresh = useAction(async () => undefined, { invalidate: [["network", serverId], ["overview", serverId]] }).mutate;
  const last = React.useRef(key);
  React.useEffect(() => {
    if (last.current !== undefined && last.current !== key) refresh();
    last.current = key;
  }, [key, refresh]);
}

// ---- playit.gg ---------------------------------------------------------------

function Playit({ server: s, t }: { server: ServerDetail; t: ServerTunnels }) {
  const mayLink = useCan("app.configure");
  const p = t.playit;
  const { account } = p;
  const claim = account.claim;
  const invalidate = tunnelKeys(s.id);
  const link = useAction(() => api.post("/api/tunnels/playit/link"), { invalidate });
  const cancel = useAction(() => api.post("/api/tunnels/playit/link/cancel"), { invalidate });
  const unlink = useAction(() => api.del("/api/tunnels/playit/link"), { success: "playit.gg unlinked", invalidate: [["tunnels"], ["network"], ["overview"]] });
  const toggle = useTunnelToggle(s.id, "playit");
  const remove = useAction(() => api.del(`/api/servers/${s.id}/tunnels/playit`), { success: "Tunnel removed", invalidate });
  const [confirm, setConfirm] = React.useState<"unlink" | "remove" | null>(null);

  if (account.unsupported)
    return (
      <Callout variant="warning" icon={<AlertTriangle />} title="Not available on this computer">
        {account.unsupported}. Use one of the other ways.
      </Callout>
    );

  const pending = claim && claim.state !== "failed";
  return (
    <div className="space-y-5">
      <Steps>
        <Step n={1} done={account.linked} title={account.linked ? "playit.gg is linked" : "Link your playit.gg account"}>
          {!account.linked &&
            (!mayLink ? (
              <p>Only the owner of this panel can link an account. Ask them to open this page once.</p>
            ) : pending ? (
              <div className="space-y-3">
                <p>{claim.state === "approve" ? "Page opened. Approve CraftPanel there to continue." : "Open the page, sign in or continue as a guest, and approve CraftPanel. Then return to this page; it continues by itself."}</p>
                {claim.message && <p className="text-warning">{claim.message}. Still trying.</p>}
                <div className="flex flex-wrap items-center gap-2">
                  <Button asChild size="sm">
                    <a href={claim.url!} target="_blank" rel="noreferrer">
                      <ExternalLink /> Open playit.gg
                    </a>
                  </Button>
                  <CopyButton value={claim.url!} label="Copy link" />
                  <Button variant="ghost" size="sm" onClick={() => cancel.mutate()} loading={cancel.isPending}>
                    Cancel
                  </Button>
                </div>
                <Waiting>Waiting for your approval</Waiting>
              </div>
            ) : (
              <div className="space-y-3">
                <p>playit.gg relays players to this computer, so your router needs no changes and your home IP address stays private. You link it once for all servers.</p>
                {claim?.message && <p className="text-destructive">{claim.message}. Start again.</p>}
                <Button size="sm" onClick={() => link.mutate()} loading={link.isPending}>
                  Link playit.gg
                </Button>
              </div>
            ))}
        </Step>
        <Step n={2} done={p.state === "online"} disabled={!account.linked} title={p.state === "online" ? "The tunnel is open" : "Turn on the tunnel for this server"}>
          {account.linked && (
            <div className="space-y-3">
              {p.state === "off" && <p>{p.exists ? "The tunnel is switched off. Its address is kept for you." : "CraftPanel downloads the playit agent (about 10 MB), creates the tunnel and keeps it running."}</p>}
              <StatusLine status={p} />
              <div className="flex flex-wrap gap-2">
                <ToggleButton toggle={toggle} on={p.state !== "off"} disabled={!!t.behindProxy} />
                <TryAgain toggle={toggle} status={p} />
                {p.exists && (
                  <Button size="sm" variant="ghost" onClick={() => setConfirm("remove")}>
                    Remove tunnel
                  </Button>
                )}
              </div>
            </div>
          )}
        </Step>
        <SendAddress n={3} status={p} server={s} provider="playit" />
      </Steps>

      {account.linked && account.guest && (
        <Callout variant="warning" icon={<AlertTriangle />} title="You are using a playit.gg guest account">
          Register at <a href="https://playit.gg/account" target="_blank" rel="noreferrer">playit.gg</a> so you don&apos;t lose access to your tunnels.
        </Callout>
      )}
      {account.notices.map((n) => (
        <Callout key={n.message} icon={<Globe />} title="Notice from playit.gg">
          {n.message} {n.url && <a href={n.url} target="_blank" rel="noreferrer">Open</a>}
        </Callout>
      ))}
      {account.linked && mayLink && (
        <button className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => setConfirm("unlink")}>
          Unlink playit.gg
        </button>
      )}
      <ConfirmDialog
        open={confirm === "remove"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title="Remove this tunnel?"
        description="The tunnel is deleted at playit.gg and its address stops working. A new tunnel gets a different address. To pause it and keep the address, turn it off instead."
        confirmLabel="Remove tunnel"
        destructive
        onConfirm={() => remove.mutateAsync()}
      />
      <ConfirmDialog
        open={confirm === "unlink"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title="Unlink playit.gg?"
        description="The playit.gg tunnels of all servers close. They stay in your playit.gg account; delete them and the CraftPanel agent there if you no longer need them."
        confirmLabel="Unlink"
        destructive
        onConfirm={() => unlink.mutateAsync()}
      />
    </div>
  );
}

// ---- Pinggy ------------------------------------------------------------------

function Pinggy({ server: s, t }: { server: ServerDetail; t: ServerTunnels }) {
  const p = t.pinggy;
  const toggle = useTunnelToggle(s.id, "pinggy");
  const open = p.state === "online" || p.state === "starting";
  return (
    <Steps>
      <Step n={1} done={p.state === "online"} title={p.state === "online" ? "The link is open" : "Open a temporary link"}>
        <div className="space-y-3">
          {!open && <p>Good for a quick game or a test. CraftPanel connects to pinggy.io over SSH; there is nothing to install or sign up for. The free service ends after 60 minutes, disconnects players and gives you a new address next time.</p>}
          {!open && <p>The address contains your public IP address, so share it only with people you trust.</p>}
          <StatusLine status={p} />
          {p.expiresAt && <p>Ends at {new Date(p.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</p>}
          <ToggleButton toggle={toggle} on={open} labels={["Open link", "Close link"]} disabled={!!t.behindProxy} />
        </div>
      </Step>
      <SendAddress n={2} status={p} server={s} provider="pinggy" />
    </Steps>
  );
}

// ---- router ------------------------------------------------------------------

function PortForwarding({ server: s, t, port, forwardTarget }: Props & { t: ServerTunnels }) {
  const u = t.upnp;
  const toggle = useTunnelToggle(s.id, "upnp");
  const target = forwardTarget ? <Code>{forwardTarget}</Code> : "this computer's local address";
  const bedrock = t.bedrock.enabled ? t.bedrock.port : null;
  return (
    <div className="space-y-6">
      <Steps>
        <Step n={1} done={u.state === "online"} title={u.state === "online" ? "Your router forwards the port" : "Let CraftPanel ask your router"}>
          <div className="space-y-3">
            {u.state === "off" && (
              <p>
                Most home routers can open a port on request (UPnP). CraftPanel asks yours to forward port {port}{bedrock && <> and the Bedrock port {bedrock}</>} to this computer, and nothing else. The router drops the rule by itself about an hour after CraftPanel stops. CraftPanel never touches your router unless you turn this on.
              </p>
            )}
            <StatusLine status={u} />
            <div className="flex flex-wrap gap-2">
              <ToggleButton toggle={toggle} on={u.state !== "off"} disabled={!!t.behindProxy} />
              <TryAgain toggle={toggle} status={u} />
            </div>
          </div>
        </Step>
        <Step n={2} title="Allow it in this computer's firewall">
          <p>
            On Windows, allow inbound TCP port {port}
            {bedrock && <> and port {bedrock} for TCP and UDP</>}. On Linux with ufw:
          </p>
          <Command>{`sudo ufw allow ${port}/tcp`}</Command>
          {bedrock && <Command>{`sudo ufw allow ${bedrock}`}</Command>}
        </Step>
        <SendAddress n={3} status={u} server={s} provider="upnp">
          <p>Your public IP address may change from time to time. A free name under Settings → Dynamic DNS always points to the current one.</p>
        </SendAddress>
      </Steps>
      {u.state !== "online" && (
        <div className="space-y-4 border-t border-border pt-5">
          <p className="text-[13px] font-medium">Or add the rule yourself</p>
          <ol className="list-decimal space-y-2 pl-5 text-[13px] text-muted-foreground">
            <li>Run &quot;Check public IP &amp; CGNAT&quot; above. If it reports carrier-grade NAT, port forwarding can&apos;t work with your provider; use playit.gg instead.</li>
            <li>
              Open your router&apos;s settings (often <Code>192.168.1.1</Code> or <Code>192.168.0.1</Code>) and reserve {target} for this computer under DHCP.
            </li>
            <li>
              Add a rule under Port forwarding (also called NAT or virtual server): protocol TCP, external port <Code>{port}</Code>, to {target}, internal port <Code>{port}</Code>.{bedrock && <> For Bedrock players add the same for port <Code>{bedrock}</Code>, TCP and UDP.</>} Never forward the dashboard&apos;s port.
            </li>
            <li>Friends join with your public IP address{port === 25565 ? "" : ` followed by :${port}`}.</li>
          </ol>
        </div>
      )}
    </div>
  );
}

// ---- Tailscale ---------------------------------------------------------------

function Tailscale({ port, t }: Props & { t: ServerTunnels }) {
  const ts = t.tailscale;
  const suffix = port === 25565 ? "" : `:${port}`;
  const up = ts?.state === "running";
  const daysLeft = ts?.expiresAt ? Math.ceil((ts.expiresAt - Date.now()) / 86_400_000) : null;
  const machine = `https://login.tailscale.com/admin/machines${ts?.ip && !ts.ip.includes(":") ? `/${ts.ip}` : ""}`;
  return (
    <Steps>
      <Step n={1} done={up} title={up ? "Tailscale is running on this computer" : !ts ? "Install Tailscale on this computer" : ts.state === "login" ? "Sign in to Tailscale" : ts.state === "starting" ? "Tailscale is starting" : "Turn Tailscale on"}>
        {!ts ? (
          <p>
            Download it from <Ext href="https://tailscale.com/download">tailscale.com/download</Ext> and sign in. The Personal plan is free for private use. This page notices when it runs.
          </p>
        ) : up ? (
          <>
            {ts.devices === 0 ? (
              <p>No other devices yet.</p>
            ) : (
              <ul aria-label="Other devices in your Tailscale network" className="flex flex-wrap gap-x-4 gap-y-1.5">
                {ts.peers.map((d, i) => (
                  <li key={i} className="flex min-w-0 items-center gap-1.5">
                    <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", d.online ? "bg-success" : "bg-muted-foreground/40")} />
                    <span className="break-all">{d.name}</span>
                    {!d.online && <span className="text-xs">(offline)</span>}
                  </li>
                ))}
                {ts.devices > ts.peers.length && <li>and {ts.devices - ts.peers.length} more</li>}
              </ul>
            )}
            {daysLeft !== null && daysLeft <= 21 && (
              <Callout variant="warning" icon={<AlertTriangle />} title={daysLeft <= 0 ? "Tailscale has signed this computer out" : `Tailscale signs this computer out in ${daysLeft} ${daysLeft === 1 ? "day" : "days"}`} className="max-w-xl">
                Friends lose access then. <a href={machine} target="_blank" rel="noreferrer">Open this computer at Tailscale</a> and choose Disable key expiry.
              </Callout>
            )}
          </>
        ) : ts.state === "starting" ? (
          <Waiting>Waiting for Tailscale</Waiting>
        ) : (
          <>
            <p>
              It is installed but {ts.state === "login" ? "nobody is signed in" : "switched off"}. {ts.loginUrl ? "Sign in here, or run this on this computer:" : "Open the Tailscale app, or run this on this computer:"}
            </p>
            {ts.loginUrl && (
              <Button asChild size="sm">
                <a href={ts.loginUrl} target="_blank" rel="noreferrer">
                  <ExternalLink /> Sign in to Tailscale
                </a>
              </Button>
            )}
            <Command>tailscale up</Command>
          </>
        )}
      </Step>
      <Step n={2} title="Share this computer with your friends">
        <p>
          Open <Ext href={machine}>this computer in the Tailscale admin console</Ext>, choose Share and send each friend the link. They only see this one computer, not your network.
        </p>
      </Step>
      <Step n={3} title="Friends install Tailscale too">
        <p>They sign in with their own free account and open your link.</p>
      </Step>
      <Step n={4} disabled={!up} title="They join with this computer's Tailscale address">
        {up && ts.ip && (
          <>
            <AddressBox value={ts.ip + suffix} />
            {ts.name && (
              <>
                <p>Or by name, which is easier to remember:</p>
                <AddressBox value={ts.name + suffix} />
              </>
            )}
          </>
        )}
      </Step>
    </Steps>
  );
}

// ---- own server --------------------------------------------------------------

function OwnServer({ server: s, t }: { server: ServerDetail; t: ServerTunnels }) {
  const mayConfigure = useCan("app.configure");
  const v = t.vps;
  const toggle = useTunnelToggle(s.id, "vps");
  const [port, setPort] = React.useState(String(v.port));
  React.useEffect(() => setPort(String(v.port)), [v.port]);
  const [edit, setEdit] = React.useState(false);
  const portId = React.useId();
  const n = Number(port);
  const validPort = Number.isInteger(n) && n >= 1024 && n <= 65535;
  if (!v.config && !mayConfigure)
    return <p className="text-[13px] text-muted-foreground">Players connect to a rented Linux server that passes them on to this computer. Only the owner of this panel can set one up; ask them to open this page once.</p>;
  return (
    <Steps>
      <Step n={1} done={!!v.config} title={v.config ? `Relay: ${v.config.host}` : "Rent a small Linux server and prepare it"}>
        {v.config && !edit ? (
          mayConfigure && (
            <Button size="sm" variant="ghost" className="-ml-2" onClick={() => setEdit(true)}>
              Change or show the setup again
            </Button>
          )
        ) : (
          <div className="space-y-3">
            <p>Any server with a public address works; the cheapest plan is enough. Sign in to it and paste this. It creates a user that can only open tunnels, for CraftPanel&apos;s key. You set it up once for all servers.</p>
            <Command>{t.ssh.vpsSetup}</Command>
          </div>
        )}
      </Step>
      {(!v.config || edit) && (
        <Step n={2} title="Tell CraftPanel where it is">
          <VpsForm config={v.config} onDone={() => setEdit(false)} cancel={edit ? () => setEdit(false) : undefined} />
        </Step>
      )}
      <Step n={v.config && !edit ? 2 : 3} done={v.state === "online"} disabled={!v.config} title={v.state === "online" ? "The tunnel is open" : "Open the port there and turn on the tunnel"}>
        {v.config && (
          <div className="space-y-3">
            {v.state === "off" && (
              <>
                <Field label="Port on your relay" htmlFor={portId} className="max-w-48" error={validPort ? null : "1024 to 65535"} help="25565 lets players leave the port out.">
                  <Input id={portId} type="number" min={1024} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
                </Field>
                <p>Allow it in the relay&apos;s firewall and, if there is one, in the hosting provider&apos;s:</p>
                <Command>{`sudo ufw allow ${validPort ? n : v.port}/tcp`}</Command>
              </>
            )}
            <StatusLine status={v} />
            <ToggleButton toggle={toggle} on={v.state !== "off"} port={n} disabled={!!t.behindProxy || !validPort} />
          </div>
        )}
      </Step>
      <SendAddress n={v.config && !edit ? 3 : 4} status={v} server={s} provider="vps" />
    </Steps>
  );
}

function VpsForm({ config, onDone, cancel }: { config: VpsSettings | null; onDone: () => void; cancel?: () => void }) {
  const [f, setF] = React.useState<VpsSettings>(config ?? { host: "", sshPort: 22, user: "craftpanel-tunnel", address: "" });
  const save = useAction(() => api.put("/api/tunnels/vps", { ...f }), { success: "Relay saved", invalidate: [["tunnels"], ["network"], ["overview"]], onSuccess: onDone });
  const remove = useAction(() => api.del("/api/tunnels/vps"), { success: "Relay removed", invalidate: [["tunnels"], ["network"], ["overview"]], onSuccess: onDone });
  const [confirm, setConfirm] = React.useState(false);
  const id = React.useId();
  return (
    <form
      className="max-w-xl space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_7rem]">
        <Field label="Address of the server" htmlFor={`${id}h`}>
          <Input id={`${id}h`} required value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder="203.0.113.10" className="font-mono" />
        </Field>
        <Field label="SSH port" htmlFor={`${id}p`}>
          <Input id={`${id}p`} type="number" min={1} max={65535} value={f.sshPort} onChange={(e) => setF({ ...f, sshPort: Number(e.target.value) })} />
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name for players (optional)" htmlFor={`${id}a`} help="A domain that points to the server.">
          <Input id={`${id}a`} value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} placeholder="play.example.com" className="font-mono" />
        </Field>
        <Field label="User" htmlFor={`${id}u`} help="Keep it if you used the commands above.">
          <Input id={`${id}u`} required value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} className="font-mono" />
        </Field>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" loading={save.isPending} disabled={!f.host.trim()}>
          Save
        </Button>
        {cancel && (
          <Button type="button" size="sm" variant="ghost" onClick={cancel}>
            Cancel
          </Button>
        )}
        {config && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setConfirm(true)}>
            Remove relay
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Remove this relay?"
        description="The tunnels of all servers through it close. On the relay itself nothing changes; delete the user craftpanel-tunnel there if you no longer need it."
        confirmLabel="Remove relay"
        destructive
        onConfirm={() => remove.mutateAsync()}
      />
    </form>
  );
}

// ---- ngrok -------------------------------------------------------------------

function Ngrok({ server: s, t }: { server: ServerDetail; t: ServerTunnels }) {
  const p = t.ngrok;
  const toggle = useTunnelToggle(s.id, "ngrok");
  const saved = p.reserved ?? "";
  const [address, setAddress] = React.useState(saved);
  React.useEffect(() => setAddress(saved), [saved]);
  const addressId = React.useId();
  return (
    <Steps>
      <Step n={1} title="Create an ngrok account">
        <p>
          Sign up at <Ext href="https://dashboard.ngrok.com/signup">ngrok.com</Ext> and add a payment method. ngrok requires one for TCP tunnels even on the free plan, which includes 1 GB of traffic a month.
        </p>
      </Step>
      <Step n={2} title="Add CraftPanel's key to it">
        <p>
          Open <Ext href="https://dashboard.ngrok.com/ssh-keys">SSH Keys in the ngrok dashboard</Ext>, choose New SSH Key and paste this. It is a public key, not a secret, and the same for all servers.
        </p>
        <Command>{t.ssh.publicKey}</Command>
      </Step>
      <Step n={3} done={p.state === "online"} title={p.state === "online" ? "The tunnel is open" : "Turn on the tunnel for this server"}>
        <div className="space-y-3">
          {p.state === "off" && <p>Nothing to install: CraftPanel connects to ngrok over SSH and keeps the tunnel open. Without a reserved address you get a new one each time it reconnects.</p>}
          {p.state === "off" && (
            <Field label="Reserved address (optional)" htmlFor={addressId} className="max-w-md" help={<>For an address that stays the same, reserve one under <Ext href="https://dashboard.ngrok.com/tcp-addresses">TCP Addresses</Ext> at ngrok. Needs a plan that includes it.</>}>
              <Input id={addressId} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="1.tcp.eu.ngrok.io:12345" className="font-mono" />
            </Field>
          )}
          <StatusLine status={p} />
          <Button size="sm" variant={p.state !== "off" ? "secondary" : "default"} onClick={() => toggle.mutate(p.state !== "off" ? { enabled: false } : { enabled: true, address })} loading={toggle.isPending} disabled={p.state === "off" && !!t.behindProxy}>
            {p.state !== "off" ? "Turn off" : "Turn on"}
          </Button>
        </div>
      </Step>
      <SendAddress n={4} status={p} server={s} provider="ngrok" />
    </Steps>
  );
}

// ---- e4mc --------------------------------------------------------------------

function E4mc({ server: s, t }: { server: ServerDetail; t: ServerTunnels }) {
  const mayInstall = useCan("plugins.manage");
  const e = t.e4mc!;
  const toggle = useTunnelToggle(s.id, "e4mc");
  return (
    <Steps>
      <Step n={1} done={e.state === "online"} title={e.state === "online" ? "The server has an address" : e.state === "off" ? "Install the e4mc mod" : "Start the server"}>
        <div className="space-y-3">
          {e.state === "off" && (
            <p>
              CraftPanel installs <Ext href="https://modrinth.com/mod/e4mc">e4mc</Ext> from Modrinth. The mod connects the server to its free relay, without an account. Players need no mod for it. Its makers built it for playing with friends from a single-player world, so prefer playit.gg for a server that is always on.
            </p>
          )}
          <StatusLine status={e} />
          {mayInstall ? <ToggleButton toggle={toggle} on={e.state !== "off"} labels={[e.installed ? "Turn on" : "Install e4mc", "Turn off"]} disabled={!!t.behindProxy} /> : <p>You need the permission to manage mods for this.</p>}
        </div>
      </Step>
      <SendAddress n={2} status={e} server={s} provider="e4mc">
        <p>The address changes at every start of the server.</p>
      </SendAddress>
    </Steps>
  );
}

// ---- Minekube Connect ----------------------------------------------------------

function Minekube({ server: s, t }: { server: ServerDetail; t: ServerTunnels }) {
  const mayInstall = useCan("plugins.manage");
  const m = t.minekube!;
  const toggle = useTunnelToggle(s.id, "minekube");
  return (
    <Steps>
      <Step n={1} done={m.state === "online"} title={m.state === "online" ? "The server has an address" : m.state === "off" ? "Install the Minekube Connect plugin" : "Start the server"}>
        <div className="space-y-3">
          {m.state === "off" && (
            <>
              <p>
                CraftPanel installs <Ext href="https://modrinth.com/plugin/minekube-connect">Minekube Connect</Ext> from Modrinth. The plugin connects the server to Minekube&apos;s network and gets a permanent address, without an account. Players need nothing extra, and Bedrock players can use the same address with port 19132.
              </p>
              <p>It checks players&apos; Minecraft accounts itself, so CraftPanel turns off the signed chat requirement{s.software === "velocity" ? "" : " and Bukkit's connection throttle"} for this server.</p>
            </>
          )}
          <Callout variant="warning" icon={<AlertTriangle />} title="Strangers can find the server" className="max-w-3xl">
            Minekube lists servers in its public browser; only its paid plan can hide them. Use the whitelist if just your friends should get in.
          </Callout>
          <StatusLine status={m} />
          {mayInstall ? <ToggleButton toggle={toggle} on={m.state !== "off"} labels={[m.installed ? "Turn on" : "Install Minekube Connect", "Turn off"]} disabled={!!t.behindProxy} /> : <p>You need the permission to manage plugins for this.</p>}
        </div>
      </Step>
      <SendAddress n={2} status={m} server={s} provider="minekube" />
    </Steps>
  );
}

// ---- something else ------------------------------------------------------------

function OwnTunnel({ server, t }: { server: ServerDetail; t: ServerTunnels }) {
  return (
    <Steps>
      <Step n={1} title="Run your tunnel on this computer">
        <p>
          frp, bore, a WireGuard relay or any other program that passes on TCP works. Let it send players to <Code>{hostPort(t)}</Code>.
        </p>
      </Step>
      <Step n={2} done={!!t.manual.address} title="Enter the address it gives you">
        <ManualAddress server={server} t={t} placeholder="play.example.com" />
        {t.manual.address && <TestAddress serverId={server.id} provider="manual" address={t.manual.address} />}
      </Step>
    </Steps>
  );
}

function ManualAddress({ server: s, t, placeholder }: { server: ServerDetail; t: ServerTunnels; placeholder: string }) {
  const saved = t.manual.address ?? "";
  const [value, setValue] = React.useState(saved);
  React.useEffect(() => setValue(saved), [saved]);
  const save = useAction((address: string) => api.put(`/api/servers/${s.id}/tunnels/manual`, { address }), { success: "Address saved", invalidate: tunnelKeys(s.id) });
  const id = React.useId();
  return (
    <form
      className="max-w-md"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(value);
      }}
    >
      <Field label="Address for players" htmlFor={id} help="Shown on this page and the server's overview. CraftPanel doesn't check whether it works.">
        <div className="flex gap-2">
          <Input id={id} value={value} onChange={(e) => setValue(e.target.value)} placeholder={placeholder} className="font-mono" />
          <Button type="submit" variant="secondary" loading={save.isPending} disabled={value.trim() === saved}>
            Save
          </Button>
        </div>
      </Field>
    </form>
  );
}

function SendAddress({ n, status, server, provider, children }: { n: number; status: TunnelStatus; server: ServerDetail; provider: TunnelProviderId; children?: React.ReactNode }) {
  const on = status.state === "online" && status.address;
  return (
    <Step n={n} disabled={!on} title="Send your friends the address">
      {on && <ShareAddress address={status.address!} running={server.status === "running"} />}
      {on && <TestAddress serverId={server.id} provider={provider} address={status.address!} />}
      {on && children}
    </Step>
  );
}
