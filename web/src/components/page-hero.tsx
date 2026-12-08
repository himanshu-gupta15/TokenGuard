import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The title block at the top of public pages: pricing, docs, demo, contact, legal. */
export function PageHero({ eyebrow, title, children, center, className }: { eyebrow?: string; title: string; children?: ReactNode; center?: boolean; className?: string }) {
  return (
    <header className={cn("relative overflow-hidden border-b bg-surface", className)}>
      <div className="bg-grid pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_60%_80%_at_50%_0%,black,transparent)]" aria-hidden />
      <div className={cn("container-page relative py-14 md:py-20", center && "text-center")}>
        {eyebrow ? <p className="eyebrow mb-3">{eyebrow}</p> : null}
        <h1 className="text-4xl font-semibold tracking-[-0.025em] md:text-5xl">{title}</h1>
        {children ? <div className={cn("mt-4 max-w-2xl text-lg leading-relaxed text-muted-foreground", center && "mx-auto")}>{children}</div> : null}
      </div>
    </header>
  );
}
