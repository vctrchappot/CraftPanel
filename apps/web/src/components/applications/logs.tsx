"use client";

import * as React from "react";
import { ArrowDownToLine, Clock, Download, Search } from "lucide-react";
import { Button, Input, NativeSelect, Tooltip, cn } from "@craftpanel/ui";
import type { ApplicationDetail, ConsoleLine } from "@craftpanel/shared";
import { useConnectionState, type ApplicationStream } from "@/lib/realtime";
import { ApplicationBadge } from "../status";
import { ConsoleLines } from "../server/console";

/** Colours a line only when it says itself what it is; stderr is ordinary output for many programs. */
function levelOf(text: string): ConsoleLine["level"] {
  const m = /\b(FATAL|ERROR|WARN(?:ING)?)\b/i.exec(text.slice(0, 120));
  if (!m) return "INFO";
  const word = m[1]!.toUpperCase();
  return word === "WARNING" ? "WARN" : (word as ConsoleLine["level"]);
}

export function LogsTab({ application: a, stream }: { application: ApplicationDetail; stream: ApplicationStream }) {
  const connection = useConnectionState();
  const [query, setQuery] = React.useState("");
  const [service, setService] = React.useState("");
  const [follow, setFollow] = React.useState(true);
  const [showTime, setShowTime] = React.useState(false);
  const several = a.capabilities.services;
  const lines = React.useMemo(() => {
    const q = query.toLowerCase();
    return stream.lines
      .filter((l) => (!service || l.service === service) && (!q || l.text.toLowerCase().includes(q)))
      .map((l): ConsoleLine => ({ seq: l.seq, ts: l.ts, stream: l.stream, level: levelOf(l.text), text: several && !service ? `${l.service.padEnd(12)} ${l.text}` : l.text }));
  }, [stream.lines, query, service, several]);
  const download = () => {
    const url = URL.createObjectURL(new Blob([lines.map((l) => `${new Date(l.ts).toISOString()} ${l.text}`).join("\n")], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${a.name.replace(/[^A-Za-z0-9_-]/g, "_")}.log`;
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-48 flex-1">
          <Search className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter output…" className="h-8 pl-8 text-[13px]" aria-label="Filter log" />
        </div>
        {several && (
          <NativeSelect value={service} onChange={(e) => setService(e.target.value)} className="h-8 w-40 text-[13px]" aria-label="Service">
            <option value="">All services</option>
            {a.definition.services.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
          </NativeSelect>
        )}
        <Tooltip content="Timestamps">
          <Button variant={showTime ? "secondary" : "ghost"} size="icon-sm" onClick={() => setShowTime((v) => !v)} aria-pressed={showTime} aria-label="Toggle timestamps"><Clock /></Button>
        </Tooltip>
        <Tooltip content={follow ? "Auto-scroll on" : "Auto-scroll off"}>
          <Button variant={follow ? "secondary" : "ghost"} size="icon-sm" onClick={() => setFollow((v) => !v)} aria-pressed={follow} aria-label="Toggle auto-scroll"><ArrowDownToLine /></Button>
        </Tooltip>
        <Tooltip content="Download visible output">
          <Button variant="ghost" size="icon-sm" aria-label="Download" onClick={download}><Download /></Button>
        </Tooltip>
      </div>
      <div className="overflow-hidden rounded-lg border border-border bg-console">
        <div className="flex items-center gap-3 border-b border-console-foreground/10 px-4 py-2 text-xs text-console-muted">
          <ApplicationBadge status={a.status} />
          <span className="flex items-center gap-1.5">
            <span className={cn("size-1.5 rounded-full", connection === "open" ? "bg-status-running" : "bg-status-starting animate-pulse")} />
            {connection === "open" ? "Live" : "Connecting…"}
          </span>
          <span className="ml-auto tabular-nums">{lines.length} lines</span>
        </div>
        <ConsoleLines lines={lines} autoScroll={follow} onAutoScrollChange={setFollow} showTime={showTime} className="h-[min(60vh,560px)]" />
      </div>
    </div>
  );
}
