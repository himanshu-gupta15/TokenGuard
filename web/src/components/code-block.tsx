"use client";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function CopyButton({ value, label = "Copy", className }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={cn("size-7", className)}
      aria-label={copied ? "Copied" : label}
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </Button>
  );
}

export function CodeBlock({ code, language, className, title }: { code: string; language?: string; className?: string; title?: string }) {
  return (
    <div className={cn("relative overflow-hidden rounded-xl border bg-card shadow-sm", className)}>
      <div className="flex h-10 items-center gap-3 border-b bg-surface px-4">
        <span className="flex gap-1.5" aria-hidden>
          <span className="size-2.5 rounded-full bg-foreground/12" />
          <span className="size-2.5 rounded-full bg-foreground/12" />
          <span className="size-2.5 rounded-full bg-foreground/12" />
        </span>
        {title || language ? <span className="font-mono text-xs text-muted-foreground">{title ?? language}</span> : null}
        <CopyButton value={code} label="Copy code" className="ml-auto -mr-2" />
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[0.8125rem] leading-relaxed sm:p-5">
        <code>{code}</code>
      </pre>
    </div>
  );
}
