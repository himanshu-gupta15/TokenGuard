"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { Activity, BarChart3, Check, ChevronsUpDown, CreditCard, KeyRound, LogOut, Menu, MessageSquare, Plug, Plus, Settings, Shield, Users } from "lucide-react";
import { useMe } from "@/components/app/me-context";
import { useOrg } from "@/components/app/org-context";
import { Banner } from "@/components/app/states";
import { PlanBanners } from "@/components/billing/plan-banners";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { signOutEverywhere } from "@/lib/firebase";
import { ROLE_LABEL } from "@/lib/format";
import { cn } from "@/lib/utils";

const NAV_GROUPS = [
  {
    label: "Monitor",
    items: [
      { href: "", label: "Overview", icon: BarChart3 },
      { href: "/usage", label: "Usage logs", icon: Activity },
      { href: "/playground", label: "Playground", icon: MessageSquare },
    ],
  },
  {
    label: "Configure",
    items: [
      { href: "/keys", label: "API keys", icon: KeyRound },
      { href: "/provider-keys", label: "Provider keys", icon: Plug },
    ],
  },
  {
    label: "Organization",
    items: [
      { href: "/team", label: "Team", icon: Users },
      { href: "/billing", label: "Billing", icon: CreditCard },
      { href: "/settings", label: "Settings", icon: Settings },
    ],
  },
];
const NAV = NAV_GROUPS.flatMap((g) => g.items);

function Initial({ text, className }: { text: string; className?: string }) {
  return (
    <span className={cn("flex size-6 shrink-0 items-center justify-center rounded-md bg-brand-soft text-[0.6875rem] font-semibold uppercase text-brand", className)} aria-hidden>
      {text.slice(0, 1)}
    </span>
  );
}

function OrgSwitcher() {
  const me = useMe();
  const org = useOrg();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="h-10 w-full justify-between gap-2 px-2" aria-label={`Organization: ${org.name}. Switch organization`}>
          <span className="flex min-w-0 items-center gap-2">
            <Initial text={org.name} />
            <span className="truncate font-medium">{org.name}</span>
          </span>
          <ChevronsUpDown className="size-4 opacity-50" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-(--radix-dropdown-menu-trigger-width) min-w-60">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Organizations</DropdownMenuLabel>
        {me.orgs.map((o) => (
          <DropdownMenuItem key={o.id} asChild>
            <Link href={`/app/${o.id}`}>
              <Initial text={o.name} className="size-5" />
              <span className="flex-1 truncate">{o.name}</span>
              {o.id === org.id ? <Check className="size-4" aria-label="current" /> : <span className="text-xs text-muted-foreground">{ROLE_LABEL[o.role]}</span>}
            </Link>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/app/onboarding">
            <Plus aria-hidden /> Create organization
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const org = useOrg();
  const pathname = usePathname();
  return (
    <nav aria-label="Organization" className="flex flex-col gap-5">
      {NAV_GROUPS.map((group) => (
        <div key={group.label} className="flex flex-col gap-0.5">
          <p className="px-2.5 pb-1 text-[0.6875rem] font-medium tracking-wide text-muted-foreground/80 uppercase" aria-hidden>
            {group.label}
          </p>
          {group.items.map(({ href, label, icon: Icon }) => {
            const to = `${org.base}${href}`;
            const active = href === "" ? pathname === to : pathname.startsWith(to);
            return (
              <Link
                key={href}
                href={to}
                onClick={onNavigate}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "group relative flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm transition-colors",
                  active ? "bg-sidebar-accent font-medium text-foreground" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
                )}
              >
                {active ? <span className="absolute inset-y-2 -left-3 w-0.5 rounded-full bg-brand" aria-hidden /> : null}
                <Icon className={cn("size-4", active ? "text-brand" : "text-muted-foreground group-hover:text-foreground")} aria-hidden /> {label}
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

export function UserMenu() {
  const me = useMe();
  const router = useRouter();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="h-11 w-full justify-start gap-2.5 px-2" aria-label="Account menu">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-foreground text-xs font-semibold text-background uppercase" aria-hidden>
            {(me.user.name ?? me.user.email).slice(0, 1)}
          </span>
          <span className="flex min-w-0 flex-col text-left leading-tight">
            <span className="truncate text-sm font-medium">{me.user.name ?? me.user.email}</span>
            {me.user.name ? <span className="truncate text-xs font-normal text-muted-foreground">{me.user.email}</span> : null}
          </span>
          <ChevronsUpDown className="ml-auto size-3.5 opacity-50" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        <DropdownMenuLabel className="truncate font-normal text-muted-foreground">{me.user.email}</DropdownMenuLabel>
        {me.super_admin ? (
          <DropdownMenuItem asChild>
            <Link href="/admin">
              <Shield aria-hidden /> Super admin
            </Link>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onClick={async () => {
            try {
              await signOutEverywhere();
            } finally {
              router.replace("/signin");
              router.refresh();
            }
          }}
        >
          <LogOut aria-hidden /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SidebarBody({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <div className="flex h-full flex-col gap-5 p-3">
      <div className="flex h-9 items-center justify-between pl-1.5">
        <Logo href="/app" />
        <ThemeToggle />
      </div>
      <OrgSwitcher />
      <div className="-mx-3 flex-1 overflow-y-auto px-3">
        <NavLinks onNavigate={onNavigate} />
      </div>
      <div className="border-t pt-3">
        <UserMenu />
      </div>
    </div>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const me = useMe();
  const org = useOrg();
  const pathname = usePathname();
  const current = NAV.find(({ href }) => (href === "" ? pathname === org.base : pathname.startsWith(`${org.base}${href}`)));
  return (
    <div className="flex min-h-screen bg-sidebar">
      <aside className="sticky top-0 hidden h-screen w-64 shrink-0 bg-sidebar md:block">
        <SidebarBody />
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
              <SidebarBody onNavigate={() => setOpen(false)} />
            </SheetContent>
          </Sheet>
          <span className="min-w-0 truncate text-sm">
            <span className="font-medium">{org.name}</span>
            {current ? <span className="text-muted-foreground"> / {current.label}</span> : null}
          </span>
        </header>
        {!me.user.email_verified ? (
          <Banner tone="warn">
            Verify your email to create API keys, add provider keys and invite people.{" "}
            <Link href={`/verify-email?next=${org.base}`} className="font-medium underline underline-offset-4">
              Verify now
            </Link>
          </Banner>
        ) : null}
        {org.status === "disabled" ? (
          <Banner tone="alert">This organization is disabled: its API keys and the playground don&apos;t work. Contact support.</Banner>
        ) : null}
        <PlanBanners />
        <main id="main" className="mx-auto w-full max-w-6xl flex-1 animate-fade-up px-4 py-8 md:px-8 md:py-10">
          {children}
        </main>
      </div>
    </div>
  );
}
