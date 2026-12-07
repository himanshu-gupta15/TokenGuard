"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { Activity, BarChart3, Check, ChevronsUpDown, CreditCard, KeyRound, LogOut, Menu, MessageSquare, Plug, Settings, Shield, Users } from "lucide-react";
import { useMe } from "@/components/app/me-context";
import { useOrg } from "@/components/app/org-context";
import { PlanBanners } from "@/components/billing/plan-banners";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { signOutEverywhere } from "@/lib/firebase";
import { ROLE_LABEL } from "@/lib/format";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "", label: "Overview", icon: BarChart3 },
  { href: "/playground", label: "Playground", icon: MessageSquare },
  { href: "/keys", label: "API keys", icon: KeyRound },
  { href: "/usage", label: "Usage logs", icon: Activity },
  { href: "/provider-keys", label: "Provider keys", icon: Plug },
  { href: "/team", label: "Team", icon: Users },
  { href: "/billing", label: "Billing", icon: CreditCard },
  { href: "/settings", label: "Settings", icon: Settings },
];

function OrgSwitcher() {
  const me = useMe();
  const org = useOrg();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="w-full justify-between" aria-label={`Organization: ${org.name}. Switch organization`}>
          <span className="truncate">{org.name}</span>
          <ChevronsUpDown className="size-4 opacity-60" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        <DropdownMenuLabel>Organizations</DropdownMenuLabel>
        {me.orgs.map((o) => (
          <DropdownMenuItem key={o.id} asChild>
            <Link href={`/app/${o.id}`}>
              <span className="flex-1 truncate">{o.name}</span>
              {o.id === org.id ? <Check className="size-4" aria-label="current" /> : <span className="text-xs text-muted-foreground">{ROLE_LABEL[o.role]}</span>}
            </Link>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/app/onboarding">Create organization</Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const org = useOrg();
  const pathname = usePathname();
  return (
    <nav aria-label="Organization" className="flex flex-col gap-0.5">
      {NAV.map(({ href, label, icon: Icon }) => {
        const to = `${org.base}${href}`;
        const active = href === "" ? pathname === to : pathname.startsWith(to);
        return (
          <Link
            key={href}
            href={to}
            onClick={onNavigate}
            aria-current={active ? "page" : undefined}
            className={cn("flex items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-muted", active ? "bg-muted font-medium" : "text-muted-foreground")}
          >
            <Icon className="size-4" aria-hidden /> {label}
          </Link>
        );
      })}
    </nav>
  );
}

export function UserMenu() {
  const me = useMe();
  const router = useRouter();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="w-full justify-start gap-2 px-2" aria-label="Account menu">
          <span className="flex size-7 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold uppercase" aria-hidden>
            {(me.user.name ?? me.user.email).slice(0, 1)}
          </span>
          <span className="min-w-0 truncate text-left text-sm">{me.user.name ?? me.user.email}</span>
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
    <div className="flex h-full flex-col gap-4 p-3">
      <div className="flex items-center justify-between px-1 pt-1">
        <Logo href="/app" />
        <ThemeToggle />
      </div>
      <OrgSwitcher />
      <NavLinks onNavigate={onNavigate} />
      <div className="mt-auto border-t pt-3">
        <UserMenu />
      </div>
    </div>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const me = useMe();
  const org = useOrg();
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 border-r bg-muted/20 md:block">
        <SidebarBody />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 items-center gap-2 border-b px-4 md:hidden">
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Open navigation">
                <Menu className="size-5" aria-hidden />
              </Button>
            </SheetTrigger>
            <SheetContent side="left" className="w-64 p-0">
              <SheetTitle className="sr-only">Navigation</SheetTitle>
              <SidebarBody onNavigate={() => setOpen(false)} />
            </SheetContent>
          </Sheet>
          <span className="truncate font-medium">{org.name}</span>
        </header>
        {!me.user.email_verified ? (
          <div role="status" className="border-b bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            Verify your email to create API keys, add provider keys and invite people.{" "}
            <Link href={`/verify-email?next=${org.base}`} className="font-medium underline underline-offset-4">
              Verify now
            </Link>
          </div>
        ) : null}
        {org.status === "disabled" ? (
          <div role="alert" className="border-b bg-destructive/10 px-4 py-2 text-sm text-destructive">
            This organization is disabled: its API keys and the playground don&apos;t work. Contact support.
          </div>
        ) : null}
        <PlanBanners />
        <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 md:px-8">
          {children}
        </main>
      </div>
    </div>
  );
}
