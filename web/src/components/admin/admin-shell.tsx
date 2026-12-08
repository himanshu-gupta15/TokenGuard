"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { ArrowLeft, BarChart3, Boxes, Building2, Inbox, Menu, Tag } from "lucide-react";
import { UserMenu } from "@/components/app/sidebar";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/admin", label: "Organizations", icon: Building2 },
  { href: "/admin/models", label: "Models & routes", icon: Boxes },
  { href: "/admin/prices", label: "Prices", icon: Tag },
  { href: "/admin/usage", label: "Platform usage", icon: BarChart3 },
  { href: "/admin/contact", label: "Contact requests", icon: Inbox },
];

function AdminNav({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Super admin" className="flex flex-col gap-0.5">
      <p className="px-2.5 pb-1 text-[0.6875rem] font-medium tracking-wide text-muted-foreground/80 uppercase" aria-hidden>
        Platform
      </p>
      {NAV.map(({ href, label, icon: Icon }) => {
        const active = href === "/admin" ? pathname === href : pathname.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            onClick={onNavigate}
            aria-current={active ? "page" : undefined}
            className={cn(
              "group relative flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm whitespace-nowrap transition-colors",
              active ? "bg-sidebar-accent font-medium text-foreground" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
            )}
          >
            {active ? <span className="absolute inset-y-2 -left-3 w-0.5 rounded-full bg-brand" aria-hidden /> : null}
            <Icon className={cn("size-4", active ? "text-brand" : "text-muted-foreground group-hover:text-foreground")} aria-hidden /> {label}
          </Link>
        );
      })}
    </nav>
  );
}

function AdminSidebar({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <div className="flex h-full flex-col gap-5 p-3">
      <div className="flex h-9 items-center justify-between pl-1.5">
        <Logo href="/admin" />
        <ThemeToggle />
      </div>
      <div className="flex items-center justify-between rounded-lg border border-destructive/20 bg-destructive/[0.05] px-3 py-2">
        <span className="text-xs text-muted-foreground">Signed in as</span>
        <Badge variant="destructive">Super admin</Badge>
      </div>
      <div className="flex-1 overflow-y-auto">
        <AdminNav onNavigate={onNavigate} />
      </div>
      <div className="space-y-1 border-t pt-3">
        <Link href="/app" className="flex h-9 items-center gap-2 rounded-lg px-2.5 text-sm text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground">
          <ArrowLeft className="size-4" aria-hidden /> App
        </Link>
        <UserMenu />
      </div>
    </div>
  );
}

export function AdminShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-h-svh bg-sidebar">
      <aside className="sticky top-0 hidden h-svh w-64 shrink-0 bg-sidebar md:block">
        <AdminSidebar />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col bg-background md:border-l">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b bg-background/85 px-3 backdrop-blur md:hidden">
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Open navigation">
                <Menu className="size-5" aria-hidden />
              </Button>
            </SheetTrigger>
            <SheetContent side="left" className="w-72 bg-sidebar p-0">
              <SheetTitle className="sr-only">Navigation</SheetTitle>
              <AdminSidebar onNavigate={() => setOpen(false)} />
            </SheetContent>
          </Sheet>
          <span className="text-sm font-medium">Super admin</span>
        </header>
        <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 md:px-8 md:py-10">
          {children}
        </main>
      </div>
    </div>
  );
}
