"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Copy, KeyRound, Plus, RefreshCw, Server, ShieldOff, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  Callout,
  Field,
  Input,
  Panel,
  Section,
  Skeleton,
} from "@craftpanel/ui";
import { LOCAL_HOST_ID, type HostStatus, type HostSummary } from "@craftpanel/shared";
import { api, errorMessage } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import { useAction } from "@/lib/queries";

interface PairingPayload {
  hostId: string;
  hostName: string;
  pairingToken: string;
  expiresAt: number;
}

const STATUS_BADGE: Record<HostStatus, { label: string; variant: "success" | "warning" | "danger" | "default" | "info" }> = {
  online: { label: "Online", variant: "success" },
  offline: { label: "Offline", variant: "default" },
  pending: { label: "Waiting to pair", variant: "warning" },
  revoked: { label: "Revoked", variant: "danger" },
};

function copyText(text: string, label: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast.success(`${label} copied`),
    () => toast.error("Could not copy to clipboard"),
  );
}

export function HostsSettings() {
  const hostsQuery = useQuery({
    queryKey: ["hosts"],
    queryFn: () => api.get<HostSummary[]>("/api/hosts"),
    refetchInterval: 15_000,
  });
  const [newName, setNewName] = React.useState("");
  const [pairing, setPairing] = React.useState<PairingPayload | null>(null);
  const [renaming, setRenaming] = React.useState<{ id: string; name: string } | null>(null);

  const create = useAction(
    () => api.post<{ host: HostSummary; pairingToken: string; expiresAt: number }>("/api/hosts", { name: newName.trim() }),
    {
      onSuccess: (res) => {
        setNewName("");
        setPairing({ hostId: res.host.id, hostName: res.host.name, pairingToken: res.pairingToken, expiresAt: res.expiresAt });
        toast.success(`Created host “${res.host.name}”. Run the pairing command on the target machine.`);
      },
      invalidate: [["hosts"]],
    },
  );

  const repair = useAction(
    (host: HostSummary) => api.post<{ pairingToken: string; expiresAt: number }>(`/api/hosts/${host.id}/pairing-token`).then((r) => ({ ...r, host })),
    {
      onSuccess: (res) => {
        setPairing({ hostId: res.host.id, hostName: res.host.name, pairingToken: res.pairingToken, expiresAt: res.expiresAt });
        toast.success(`Generated a new pairing token for “${res.host.name}”`);
      },
      invalidate: [["hosts"]],
    },
  );

  const rename = useAction(
    (p: { id: string; name: string }) => api.patch<HostSummary>(`/api/hosts/${p.id}`, { name: p.name.trim() }),
    {
      success: "Host renamed",
      onSuccess: () => setRenaming(null),
      invalidate: [["hosts"]],
    },
  );

  const revoke = useAction(
    (id: string) => api.post<HostSummary>(`/api/hosts/${id}/revoke`),
    { success: "Host key revoked and disconnected", invalidate: [["hosts"]] },
  );

  const remove = useAction(
    (id: string) => api.del(`/api/hosts/${id}`),
    { success: "Host removed", invalidate: [["hosts"]] },
  );

  const origin = typeof window !== "undefined" ? window.location.origin : "https://panel.example";
  // Linux: the installer sets up the runtime and the agent as services. Elsewhere the agent is paired and started by hand.
  const installCommand = pairing
    ? `curl -fsSL https://github.com/vctrchappot/CraftPanel/releases/latest/download/install.sh | sudo bash -s -- --agent --url ${origin} --token ${pairing.pairingToken}`
    : "";
  const pairCommand = pairing
    ? `node apps/api/dist/agent.js pair --url ${origin} --token ${pairing.pairingToken}`
    : "";

  return (
    <div className="max-w-3xl space-y-6">
      <Section
        title="Hosts"
        description="Manage this machine and remote CraftPanel agents connected over outbound TLS with Ed25519 keys. Remote agents work behind NAT without port forwarding."
      >
        {hostsQuery.isLoading ? (
          <Skeleton className="h-32 rounded-lg" />
        ) : hostsQuery.error ? (
          <Callout variant="danger">{errorMessage(hostsQuery.error)}</Callout>
        ) : (
          <Panel>
            <ul className="divide-y divide-border">
              {hostsQuery.data?.map((host) => {
                const badge = STATUS_BADGE[host.status];
                const isLocal = host.id === LOCAL_HOST_ID;
                const editing = renaming?.id === host.id;
                return (
                  <li key={host.id} className="space-y-2 px-4 py-3 text-[13px]">
                    <div className="flex flex-wrap items-center gap-3">
                      <Server className="size-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        {editing ? (
                          <form
                            className="flex flex-wrap items-center gap-2"
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (renaming.name.trim()) rename.mutate(renaming);
                            }}
                          >
                            <Input
                              value={renaming.name}
                              onChange={(e) => setRenaming({ ...renaming, name: e.target.value })}
                              className="h-8 max-w-xs"
                              aria-label="Host name"
                            />
                            <Button size="sm" type="submit" loading={rename.isPending} disabled={!renaming.name.trim()}>
                              Save
                            </Button>
                            <Button size="sm" variant="secondary" type="button" onClick={() => setRenaming(null)}>
                              Cancel
                            </Button>
                          </form>
                        ) : (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{host.name}</span>
                            {isLocal && <Badge variant="info">Local</Badge>}
                            <Badge variant={badge.variant}>{badge.label}</Badge>
                          </div>
                        )}
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {host.hostInfo ? (
                            <>
                              {host.hostInfo.board ? `${host.hostInfo.board} · ` : ""}
                              {host.hostInfo.arch} · {host.hostInfo.cpus} cores · {formatBytes(host.hostInfo.memoryBytes)}
                            </>
                          ) : (
                            "Hardware info will appear after pairing."
                          )}
                          {host.agentVersion ? ` · Agent ${host.agentVersion}` : ""}
                          {host.lastSeenAt ? ` · Last seen ${formatDateTime(host.lastSeenAt)}` : ""}
                        </p>
                        {host.keyFingerprint && (
                          <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={host.keyFingerprint}>
                            Key: {host.keyFingerprint.slice(0, 16)}…
                          </p>
                        )}
                        {host.lastError && <p className="mt-1 text-xs text-destructive">{host.lastError}</p>}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {!editing && (
                          <Button size="sm" variant="secondary" onClick={() => setRenaming({ id: host.id, name: host.name })}>
                            Rename
                          </Button>
                        )}
                        {!isLocal && (
                          <>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => repair.mutate(host)}
                              loading={repair.isPending && repair.variables?.id === host.id}
                            >
                              <RefreshCw /> Re-pair
                            </Button>
                            {host.status !== "revoked" && (
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => revoke.mutate(host.id)}
                                loading={revoke.isPending && revoke.variables === host.id}
                              >
                                <ShieldOff /> Revoke
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="destructive-ghost"
                              onClick={() => remove.mutate(host.id)}
                              loading={remove.isPending && remove.variables === host.id}
                              aria-label={`Remove ${host.name}`}
                            >
                              <Trash2 />
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </Panel>
        )}
      </Section>

      {pairing && (
        <Callout variant="warning" icon={<KeyRound />} title={`Pair “${pairing.hostName}”`}>
          <div className="space-y-2 text-[13px]">
            <p>
              Run this on the <strong>Linux</strong> machine before <strong>{formatDateTime(pairing.expiresAt)}</strong>. The token is single-use and will not be shown again.
              The dashboard must be reachable there over HTTPS; for a self-signed certificate append <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">--pin &lt;spki-sha256&gt;</code>.
            </p>
            <div className="flex items-center gap-2 rounded-md border border-border bg-background px-3 py-2">
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs">{installCommand}</code>
              <Button size="sm" variant="secondary" onClick={() => copyText(installCommand, "Install command")}>
                <Copy /> Copy
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Windows or macOS, or a machine that already runs CraftPanel's runtime: pair by hand, then start the agent with{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">node apps/api/dist/agent.js run</code>.
            </p>
            <div className="flex items-center gap-2 rounded-md border border-border bg-background px-3 py-2">
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-xs">{pairCommand}</code>
              <Button size="sm" variant="secondary" onClick={() => copyText(pairCommand, "Pairing command")}>
                <Copy /> Copy
              </Button>
            </div>
            <Button size="sm" variant="secondary" onClick={() => setPairing(null)}>
              Done
            </Button>
          </div>
        </Callout>
      )}

      <Section title="Add remote host" description="Creates a pending host entry and generates a single-use pairing token valid for 15 minutes.">
        <form
          className="flex max-w-md flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (newName.trim()) create.mutate();
          }}
        >
          <div className="min-w-[220px] flex-1">
            <Field label="Host name" htmlFor="new-host-name">
              <Input
                id="new-host-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g. Raspberry Pi 5"
                maxLength={80}
              />
            </Field>
          </div>
          <Button type="submit" loading={create.isPending} disabled={!newName.trim()}>
            <Plus /> Add host
          </Button>
        </form>
      </Section>
    </div>
  );
}
