import type { ComponentType, ReactNode } from "react";
import { AlertTriangle, Inbox, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { isApiError } from "@/lib/api";
import { cn } from "@/lib/utils";

type Icon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;

export function PageHeader({ title, description, actions, eyebrow }: { title: string; description?: ReactNode; actions?: ReactNode; eyebrow?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        {eyebrow ? <p className="eyebrow mb-1.5">{eyebrow}</p> : null}
        <h1 className="text-2xl font-semibold tracking-tight sm:text-[1.75rem]">{title}</h1>
        {description ? <p className="mt-1.5 max-w-2xl text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/** A titled group of controls inside a page: settings sections, billing panels. */
export function Section({ title, description, actions, children, className }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("space-y-4", className)}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-base font-semibold tracking-tight">{title}</h2>
          {description ? <p className="mt-0.5 text-sm text-muted-foreground">{description}</p> : null}
        </div>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function EmptyState({ title, body, action, icon: IconCmp = Inbox }: { title: string; body?: ReactNode; action?: ReactNode; icon?: Icon }) {
  return (
    <div className="bg-grid relative flex flex-col items-center gap-2 overflow-hidden rounded-2xl border border-dashed bg-surface/60 px-6 py-14 text-center">
      <span className="mb-2 flex size-11 items-center justify-center rounded-xl border bg-background text-muted-foreground shadow-xs">
        <IconCmp className="size-5" aria-hidden />
      </span>
      <p className="font-semibold">{title}</p>
      {body ? <p className="max-w-md text-sm text-muted-foreground">{body}</p> : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  const message = isApiError(error) ? error.message : "Something went wrong while loading this page.";
  return (
    <div role="alert" className="flex flex-col items-center gap-2 rounded-2xl border border-destructive/25 bg-destructive/[0.04] px-6 py-12 text-center">
      <span className="mb-2 flex size-11 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
        <AlertTriangle className="size-5" aria-hidden />
      </span>
      <p className="font-semibold">Couldn&apos;t load this</p>
      <p className="max-w-md text-sm text-muted-foreground">{message}</p>
      {retry ? (
        <Button variant="outline" size="sm" className="mt-3" onClick={retry}>
          Try again
        </Button>
      ) : null}
    </div>
  );
}

export function LoadingRows({ rows = 4 }: { rows?: number }) {
  return (
    <div className="overflow-hidden rounded-xl border" aria-busy="true" aria-label="Loading">
      <Skeleton className="h-10 w-full rounded-none" />
      <div className="divide-y">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex items-center gap-4 px-4 py-3.5">
            <Skeleton className="h-4 w-1/4" />
            <Skeleton className="h-4 w-1/6" />
            <Skeleton className="ml-auto h-4 w-16" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function RoleNotice({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 rounded-lg border bg-surface px-3.5 py-2.5 text-sm text-muted-foreground">
      <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>{children}</span>
    </p>
  );
}

/** Full-width notice under the app header: unverified email, disabled org, plan problems. */
export function Banner({ tone, children, role, testId }: { tone: "alert" | "warn" | "info"; children: ReactNode; role?: "alert" | "status"; testId?: string }) {
  return (
    <div
      role={role ?? (tone === "alert" ? "alert" : "status")}
      data-testid={testId}
      className={cn(
        "flex items-start gap-2 border-b px-4 py-2.5 text-sm md:px-8",
        tone === "alert" && "border-destructive/20 bg-destructive/[0.06] text-destructive",
        tone === "warn" && "border-warning/20 bg-warning-soft text-warning",
        tone === "info" && "border-info/20 bg-info-soft text-info",
      )}
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 text-foreground/85 [&_a]:text-current">{children}</div>
    </div>
  );
}
