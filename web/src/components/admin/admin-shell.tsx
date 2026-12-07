"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { ArrowLeft, BarChart3, Boxes, Building2, Inbox, Tag } from "lucide-react";
import { UserMenu } from "@/components/app/sidebar";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const NAV = [
  { href: "/admin", label: "Organizations", icon: Building2 },
  { href: "/admin/models", label: "Models & routes", icon: Boxes },
  { href: "/admin/prices", label: "Prices", icon: Tag },
  { href: "/admin/usage", label: "Platform usage", icon: BarChart3 },
  { href: "/admin/contact", label: "Contact requests", icon: Inbox },
];

export function AdminShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <div className="flex min-h-svh flex-col">
      <header className="border-b">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <div className="flex items-center gap-2">
            <Logo href="/admin" />
            <Badge variant="destructive">Super admin</Badge>
          </div>
          <nav aria-label="Super admin" className="order-last flex w-full gap-1 overflow-x-auto md:order-none md:w-auto">
            {NAV.map(({ href, label, icon: Icon }) => {
              const active = href === "/admin" ? pathname === href : pathname.startsWith(href);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={cn("flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-sm hover:bg-muted", active ? "bg-muted font-medium" : "text-muted-foreground")}
                >
                  <Icon className="size-4" aria-hidden /> {label}
                </Link>
              );
            })}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <Link href="/app" className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
              <ArrowLeft className="size-4" aria-hidden /> App
            </Link>
            <ThemeToggle />
            <div className="w-44">
              <UserMenu />
            </div>
          </div>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-4 py-8">
        {children}
      </main>
    </div>
  );
}
