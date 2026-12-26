"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Check, Cloud, ExternalLink, Globe, Loader2, Router, Server, ShieldCheck, Timer, Waypoints, type LucideIcon } from "lucide-react";
import { Badge, Button, Callout, ChoiceCard, ConfirmDialog, Field, Input, Panel, Section, Skeleton, cn } from "@craftpanel/ui";
import type { ServerDetail, ServerTunnels, TunnelStatus } from "@craftpanel/shared";
import { api } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useAction } from "@/lib/queries";
import { CopyButton } from "./workspace";

type Method = "playit" | "pinggy" | "router" | "tailscale" | "ngrok" | "vps";

const METHODS: { id: Method; icon: LucideIcon; name: string; summary: string; badge?: string }[] = [
  { id: "playit", icon: Globe, name: "playit.gg", summary: "Permanent address. Free, needs an account. CraftPanel sets it up.", badge: "Recommended" },
  { id: "pinggy", icon: Timer, name: "Quick link", summary: "Works at once without an account. Ends after 60 minutes." },
  { id: "router", icon: Router, name: "Port forwarding", summary: "Direct and fast, no third party. Needs access to your router." },
  { id: "tailscale", icon: ShieldCheck, name: "Tailscale", summary: "Private network for a fixed group. Friends install an app." },
  { id: "ngrok", icon: Cloud, name: "ngrok", summary: "Known tunnel service. Its free plan asks for a payment card." },
  { id: "vps", icon: Server, name: "Own VPS", summary: "Your own relay over SSH, with your own address." },
];

interface Props {
  server: ServerDetail;
  port: number;
  forwardTarget: string | null;
  vpnAddress: string | null;
}

/** Every way to let people outside the home network join, each with its complete instructions. */
export function InternetAccess(props: Props) {
  const { server: s } = props;
  const q = useQuery({
    queryKey: ["tunnels", s.id],
    queryFn: () => api.get<ServerTunnels>(`/api/servers/${s.id}/tunnels`),
    // Quick while something is being set up, so the next step shows up by itself.
    refetchInterval: ({ state: { data: d } }) => (d && (d.playit.account.claim || d.playit.state === "starting" || d.pinggy.state === "starting") ? 2000 : 15_000),
  });
  const [picked, setPicked] = React.useState<Method | null>(null);
  const t = q.data;
  const method = picked ?? (t && t.playit.state === "off" && t.pinggy.state !== "off" ? "pinggy" : "playit");

  return (
    <Section title="Play over the internet" description="Pick one way. Only this server's Minecraft port is opened, never the CraftPanel dashboard.">
      <div role="group" aria-label="Way to connect" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {METHODS.map((m) => (
          <ChoiceCard key={m.id} selected={method === m.id} aria-pressed={method === m.id} onClick={() => setPicked(m.id)} className="flex items-start gap-3 p-4 text-left">
            <m.icon className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 space-y-1">
              <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                {m.name}
                {t && (m.id === "playit" || m.id === "pinggy") && t[m.id].state === "online" ? <Badge variant="success">On</Badge> : m.badge && <Badge>{m.badge}</Badge>}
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
          {t.behindProxy && method !== "tailscale" && (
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
            {method === "router" && <RouterGuide {...props} />}
            {method === "tailscale" && <TailscaleGuide {...props} />}
            {method === "ngrok" && <NgrokGuide server={s} t={t} />}
            {method === "vps" && <VpsGuide server={s} t={t} />}
          </Panel>
          {method !== "router" && method !== "tailscale" && (
            <p className="text-xs text-muted-foreground">Through a tunnel every player appears with this computer&apos;s own IP address. Ban players by name: an IP ban would lock out everyone who uses the tunnel.</p>
          )}
        </div>
      )}
    </Section>
  );
}

// ---- playit.gg ---------------------------------------------------------------

function Playit({ server: s, t }: { server: ServerDetail; t: ServerTunnels }) {
  const mayLink = useCan("app.configure");
  const p = t.playit;
  const { account } = p;
  const claim = account.claim;
  const invalidate = [["tunnels", s.id], ["network", s.id], ["overview", s.id]];
  const link = useAction(() => api.post("/api/tunnels/playit/link"), { invalidate });
  const cancel = useAction(() => api.post("/api/tunnels/playit/link/cancel"), { invalidate });
  const unlink = useAction(() => api.del("/api/tunnels/playit/link"), { success: "playit.gg unlinked", invalidate: [["tunnels"], ["network"], ["overview"]] });
  const toggle = useAction((enabled: boolean) => api.put(`/api/servers/${s.id}/tunnels/playit`, { enabled }), { invalidate });
  const remove = useAction(() => api.del(`/api/servers/${s.id}/tunnels/playit`), { success: "Tunnel removed", invalidate });
  const [confirm, setConfirm] = React.useState<"unlink" | "remove" | null>(null);

  // The address reaches the cards above as soon as it is known.
  useRefreshAddresses(s.id, p);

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
                {p.state === "off" ? (
                  <Button size="sm" onClick={() => toggle.mutate(true)} loading={toggle.isPending} disabled={!!t.behindProxy}>
                    Turn on
                  </Button>
                ) : (
                  <Button size="sm" variant="secondary" onClick={() => toggle.mutate(false)} loading={toggle.isPending}>
                    Turn off
                  </Button>
                )}
                {p.exists && (
                  <Button size="sm" variant="ghost" onClick={() => setConfirm("remove")}>
                    Remove tunnel
                  </Button>
                )}
              </div>
            </div>
          )}
        </Step>
        <Step n={3} disabled={p.state !== "online"} title="Send your friends the address">
          {p.state === "online" && <ShareAddress address={p.address!} running={s.status === "running"} />}
        </Step>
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
  const invalidate = [["tunnels", s.id], ["network", s.id], ["overview", s.id]];
  const toggle = useAction((enabled: boolean) => api.put(`/api/servers/${s.id}/tunnels/pinggy`, { enabled }), { invalidate });
  useRefreshAddresses(s.id, p);
  const open = p.state === "online" || p.state === "starting";
  return (
    <div className="space-y-5">
      <Steps>
        <Step n={1} done={p.state === "online"} title={p.state === "online" ? "The link is open" : "Open a temporary link"}>
          <div className="space-y-3">
            {!open && <p>Good for a quick game or a test. CraftPanel connects to pinggy.io over SSH; there is nothing to install or sign up for. The free service ends after 60 minutes, disconnects players and gives you a new address next time.</p>}
            {!open && <p>The address contains your public IP address, so share it only with people you trust.</p>}
            <StatusLine status={p} />
            {p.expiresAt && <p>Ends at {new Date(p.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.</p>}
            <Button size="sm" variant={open ? "secondary" : "default"} onClick={() => toggle.mutate(!open)} loading={toggle.isPending} disabled={!open && !!t.behindProxy}>
              {open ? "Close link" : "Open link"}
            </Button>
          </div>
        </Step>
        <Step n={2} disabled={p.state !== "online"} title="Send your friends the address">
          {p.state === "online" && <ShareAddress address={p.address!} running={s.status === "running"} />}
        </Step>
      </Steps>
    </div>
  );
}

// ---- guides ------------------------------------------------------------------

function RouterGuide({ port, forwardTarget }: Props) {
  const target = forwardTarget ?? "this computer's local address";
  return (
    <Steps>
      <Step n={1} title="Check that it can work">
        <p>Run &quot;Check public IP &amp; CGNAT&quot; above. If it reports carrier-grade NAT, port forwarding can&apos;t work with your provider; use playit.gg instead.</p>
      </Step>
      <Step n={2} title="Give this computer a fixed local address">
        <p>
          Open your router&apos;s settings (often <Code>192.168.1.1</Code> or <Code>192.168.0.1</Code>) and reserve {forwardTarget ? <Code>{forwardTarget}</Code> : target} for this computer under DHCP.
        </p>
      </Step>
      <Step n={3} title="Forward the port">
        <p>
          Add a rule under Port forwarding (also called NAT or virtual server): protocol TCP, external port <Code>{port}</Code>, to {forwardTarget ? <Code>{forwardTarget}</Code> : target}, internal port <Code>{port}</Code>. CraftPanel never changes your router.
        </p>
      </Step>
      <Step n={4} title="Allow it in the firewall">
        <p>
          On Windows, allow inbound TCP port {port}. On Linux with ufw:
        </p>
        <Command>{`sudo ufw allow ${port}/tcp`}</Command>
      </Step>
      <Step n={5} title="Send your friends the address">
        <p>They join with your public IP address{port === 25565 ? "" : ` followed by :${port}`}. If it changes from time to time, set up a free name under Settings → Dynamic DNS. Never forward the dashboard&apos;s port.</p>
      </Step>
    </Steps>
  );
}

function TailscaleGuide({ port, vpnAddress }: Props) {
  const suffix = port === 25565 ? "" : `:${port}`;
  return (
    <Steps>
      <Step n={1} done={!!vpnAddress} title={vpnAddress ? "This computer is in a VPN" : "Install Tailscale on this computer"}>
        {!vpnAddress && (
          <p>
            Download it from <Ext href="https://tailscale.com/download">tailscale.com/download</Ext> and sign in. The Personal plan is free for private use.
          </p>
        )}
      </Step>
      <Step n={2} title="Share this computer with your friends">
        <p>
          In the <Ext href="https://login.tailscale.com/admin/machines">Tailscale admin console</Ext>, open the menu next to this computer, choose Share and send each friend the link. They only see this one computer, not your network.
        </p>
      </Step>
      <Step n={3} title="Friends install Tailscale too">
        <p>They sign in with their own free account and open your link.</p>
      </Step>
      <Step n={4} title="They join with the VPN address">
        {vpnAddress ? <AddressBox value={vpnAddress + suffix} /> : <p>It appears here and under &quot;How players connect&quot; once Tailscale is running on this computer.</p>}
      </Step>
    </Steps>
  );
}

function NgrokGuide({ server, t }: { server: ServerDetail; t: ServerTunnels }) {
  return (
    <Steps>
      <Step n={1} title="Create an ngrok account">
        <p>
          Sign up at <Ext href="https://dashboard.ngrok.com/signup">ngrok.com</Ext> and add a payment method. ngrok requires one for TCP tunnels even on the free plan, which includes 1 GB of traffic a month.
        </p>
      </Step>
      <Step n={2} title="Install ngrok on this computer">
        <p>
          Follow <Ext href="https://ngrok.com/download">ngrok.com/download</Ext>, then store the authtoken from your ngrok dashboard:
        </p>
        <Command>ngrok config add-authtoken YOUR_TOKEN</Command>
      </Step>
      <Step n={3} title="Start the tunnel">
        <Command>{`ngrok tcp ${hostPort(t)}`}</Command>
        <p>Keep the window open while people play.</p>
      </Step>
      <Step n={4} title="Enter the address">
        <p>
          ngrok shows it next to Forwarding, for example <Code>tcp://0.tcp.eu.ngrok.io:12345</Code>.
        </p>
        <ManualAddress server={server} t={t} placeholder="0.tcp.eu.ngrok.io:12345" />
      </Step>
    </Steps>
  );
}

function VpsGuide({ server, t }: { server: ServerDetail; t: ServerTunnels }) {
  return (
    <Steps>
      <Step n={1} title="Prepare the VPS">
        <p>
          Any small Linux server with a public address works. Let SSH open public ports by adding this line to <Code>/etc/ssh/sshd_config</Code>:
        </p>
        <Command>GatewayPorts clientspecified</Command>
        <p>Then restart SSH and open the Minecraft port:</p>
        <Command>sudo systemctl restart ssh</Command>
        <Command>sudo ufw allow 25565/tcp</Command>
      </Step>
      <Step n={2} title="Connect this computer to it">
        <p>
          Run this here and replace <Code>user@your-vps</Code>. Keep it running while people play.
        </p>
        <Command>{`ssh -N -o ServerAliveInterval=30 -R 0.0.0.0:25565:${hostPort(t)} user@your-vps`}</Command>
      </Step>
      <Step n={3} title="Enter the address">
        <p>The VPS&apos;s public IP address or a domain that points to it. frp, bore or another relay works the same way.</p>
        <ManualAddress server={server} t={t} placeholder="play.example.com" />
      </Step>
    </Steps>
  );
}

function ManualAddress({ server: s, t, placeholder }: { server: ServerDetail; t: ServerTunnels; placeholder: string }) {
  const saved = t.manual.address ?? "";
  const [value, setValue] = React.useState(saved);
  React.useEffect(() => setValue(saved), [saved]);
  const save = useAction((address: string) => api.put(`/api/servers/${s.id}/tunnels/manual`, { address }), { success: "Address saved", invalidate: [["tunnels", s.id], ["network", s.id], ["overview", s.id]] });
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

// ---- parts -------------------------------------------------------------------

const hostPort = (t: ServerTunnels) => `${t.target.host.includes(":") ? `[${t.target.host}]` : t.target.host}:${t.target.port}`;

function useRefreshAddresses(serverId: string, status: TunnelStatus) {
  const key = `${status.state} ${status.address}`;
  const refresh = useAction(async () => undefined, { invalidate: [["network", serverId], ["overview", serverId]] }).mutate;
  const last = React.useRef(key);
  React.useEffect(() => {
    if (last.current === key) return;
    last.current = key;
    refresh();
  }, [key, refresh]);
}

function Steps({ children }: { children: React.ReactNode }) {
  return <ol className="space-y-5">{children}</ol>;
}

function Step({ n, title, done, disabled, children }: { n: number; title: string; done?: boolean; disabled?: boolean; children?: React.ReactNode }) {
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

function StatusLine({ status }: { status: TunnelStatus }) {
  if (status.state === "error")
    return (
      <Callout variant="danger" icon={<AlertTriangle />} title={status.message}>
        {status.hint}
      </Callout>
    );
  if (status.state === "starting") return <Waiting>{status.message ?? "Connecting"}</Waiting>;
  return status.message ? <p>{status.message}</p> : null;
}

function Waiting({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" className="flex items-center gap-2">
      <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> {children}…
    </p>
  );
}

function ShareAddress({ address, running }: { address: string; running: boolean }) {
  return (
    <>
      <AddressBox value={address} />
      <p>In Minecraft: Multiplayer → Add Server → paste the address.{running ? "" : " Start the server first; until then nobody can join."}</p>
    </>
  );
}

function AddressBox({ value }: { value: string }) {
  return (
    <div className="flex max-w-xl items-center justify-between gap-2 rounded-lg border border-border px-3 py-2">
      <span className="min-w-0 break-all font-mono text-foreground">{value}</span>
      <CopyButton value={value} />
    </div>
  );
}

function Command({ children }: { children: string }) {
  return (
    <div className="flex max-w-xl items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-3 py-1.5">
      <code className="scrollbar-thin min-w-0 overflow-x-auto whitespace-nowrap font-mono text-xs text-foreground">{children}</code>
      <CopyButton value={children} />
    </div>
  );
}

function Code({ children }: { children: React.ReactNode }) {
  return <code className="font-mono text-foreground">{children}</code>;
}

function Ext({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-2">
      {children}
    </a>
  );
}
