"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { Archive, CheckCircle2, Download, History, MoreHorizontal, Trash2 } from "lucide-react";
import { Badge, Button, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, EmptyState, Panel, Section } from "@craftpanel/ui";
import type { ApplicationBackupInfo, ApplicationDetail } from "@craftpanel/shared";
import { api, downloadUrl } from "@/lib/api";
import { useCan } from "@/lib/auth";
import { useAction } from "@/lib/queries";
import { formatBytes, formatDateTime, timeAgo } from "@/lib/format";

const KIND_LABEL: Record<ApplicationBackupInfo["kind"], string> = {
  manual: "Manual",
  scheduled: "Scheduled",
  "pre-update": "Before update",
  "pre-restore": "Before restore",
  "pre-delete": "Before delete",
  craftpanel: "CraftPanel backup",
  platform: "Backup",
};

export function ApplicationBackupTable({ backups, showApplication, application: a }: { backups: ApplicationBackupInfo[]; showApplication?: boolean; application?: ApplicationDetail }) {
  const canRestore = useCan("application.restore") && (a?.capabilities.backupRestore ?? true);
  const canDelete = useCan("application.delete") && (a?.capabilities.backupDelete ?? true);
  const base = a?.host ? `/api/applications/${a.id}/backups` : "/api/application-backups";
  const router = useRouter();
  const [restoring, setRestoring] = React.useState<ApplicationBackupInfo | null>(null);
  const [deleting, setDeleting] = React.useState<ApplicationBackupInfo | null>(null);
  const inv = [["application-backups"], ["applications"]];
  const restore = useAction((id: string) => api.post<{ applicationId: string }>(`${base}/${id}/restore`), {
    success: "Restoring the backup…", invalidate: inv,
    onSuccess: (r) => { if (showApplication) router.push(`/application/?id=${r.applicationId}`); },
  });
  const remove = useAction((id: string) => api.del(`${base}/${id}`), { success: "Backup deleted", invalidate: inv });
  return (
    <Panel className="overflow-x-auto">
      <table className="cp-table w-full min-w-[520px] text-[13px]">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            {showApplication && <th className="px-4 py-2.5 font-medium">Application</th>}
            <th className="px-4 py-2.5 font-medium">Created</th>
            <th className="px-4 py-2.5 font-medium">Type</th>
            <th className="px-4 py-2.5 font-medium">Size</th>
            <th className="px-4 py-2.5 font-medium">Status</th>
            <th className="w-12" aria-label="Actions" />
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {backups.map((b) => (
            <tr key={b.id}>
              {showApplication && <td className="px-4 py-3 font-medium">{b.applicationName ?? "Deleted application"}</td>}
              <td className="px-4 py-3" title={formatDateTime(b.createdAt)}>{timeAgo(b.createdAt)}</td>
              <td className="px-4 py-3 text-muted-foreground">{b.reason ?? KIND_LABEL[b.kind]}</td>
              <td className="px-4 py-3 tabular-nums">{b.status === "completed" ? formatBytes(b.size) : "—"}</td>
              <td className="px-4 py-3">
                {b.status === "completed" ? <Badge variant="success"><CheckCircle2 /> Complete</Badge> : b.status === "failed" ? <Badge variant="danger">Failed</Badge> : <Badge>Working…</Badge>}
                {b.error && <p className="mt-1 max-w-xs text-xs text-destructive">{b.error}</p>}
              </td>
              <td className="cp-row-actions px-2 py-2 text-right">
                {b.status !== "running" && (canDelete || (canRestore && b.status === "completed")) && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="icon-sm" variant="ghost" aria-label="Backup actions"><MoreHorizontal /></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent>
                      {canRestore && b.status === "completed" && (
                        <>
                          {b.kind !== "platform" && <DropdownMenuItem onSelect={() => downloadUrl(`/api/application-backups/${b.id}/download`)}><Download /> Download</DropdownMenuItem>}
                          <DropdownMenuItem onSelect={() => setRestoring(b)}><History /> Restore…</DropdownMenuItem>
                        </>
                      )}
                      {canDelete && (
                        <>
                          {canRestore && b.status === "completed" && <DropdownMenuSeparator />}
                          <DropdownMenuItem destructive onSelect={() => setDeleting(b)}><Trash2 /> Delete</DropdownMenuItem>
                        </>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ConfirmDialog
        open={!!restoring}
        onOpenChange={(o) => !o && setRestoring(null)}
        title="Restore this backup?"
        description={showApplication
          ? `The application comes back with its settings and data from ${formatDateTime(restoring?.createdAt)}.`
          : a?.host ? `The stored data goes back to ${formatDateTime(restoring?.createdAt)}. ${a.host.name} backs up the current data first, and it stays in use if the restore doesn't work.`
          : `Settings and stored data go back to ${formatDateTime(restoring?.createdAt)}. The current state is backed up first, and it stays in use if the restore doesn't work.`}
        confirmLabel="Restore"
        destructive={!showApplication}
        onConfirm={() => restore.mutateAsync(restoring!.id)}
      />
      <ConfirmDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)} title="Delete backup?" description="The backup is permanently removed." destructive confirmLabel="Delete" onConfirm={() => remove.mutateAsync(deleting!.id)} />
    </Panel>
  );
}

export function BackupsTab({ application: a }: { application: ApplicationDetail }) {
  const q = useQuery({ queryKey: ["application-backups", a.id], queryFn: () => api.get<ApplicationBackupInfo[]>(`/api/applications/${a.id}/backups`) });
  const canCreate = useCan("application.backup") && a.capabilities.backupCreate;
  const create = useAction(() => api.post(`/api/applications/${a.id}/backups`), { success: "Backup started", invalidate: [["application-backups", a.id]] });
  return (
    <Section
      title="Backups"
      description={a.host
        ? `The stored data, made and kept by ${a.host.name}. The application stops for a moment, so that the copy is complete.`
        : "Settings and stored data in one file; passwords stay encrypted in it. The application stops for a moment, so that the copy is complete. CraftPanel also backs up before every update."}
      actions={canCreate && <Button size="sm" onClick={() => create.mutate()} loading={create.isPending} disabled={!a.revision || a.status === "deploying"}><Archive /> Back up now</Button>}
    >
      {q.data?.length ? <ApplicationBackupTable backups={q.data} application={a} /> : <EmptyState icon={<Archive />} title="No backups yet" description={a.capabilities.backupCreate ? "Create one now, or schedule them under Automation." : undefined} />}
    </Section>
  );
}
