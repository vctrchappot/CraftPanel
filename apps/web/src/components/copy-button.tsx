"use client";

import * as React from "react";
import { Copy } from "lucide-react";
import { Button } from "@craftpanel/ui";

export function CopyButton({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = React.useState(false);
  return (
    <Button
      variant="ghost"
      size="xs"
      onClick={async () => {
        await navigator.clipboard.writeText(value).catch(() => undefined);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      aria-label={`Copy ${label ?? value}`}
    >
      <Copy />
      {copied ? "Copied" : (label ?? "Copy")}
    </Button>
  );
}
