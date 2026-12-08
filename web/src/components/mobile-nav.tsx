"use client";
import Link from "next/link";
import { useState } from "react";
import { Menu } from "lucide-react";
import { Logo } from "@/components/logo";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";

/** The marketing header's menu below the `sm` breakpoint. */
export function MobileNav({ links }: { links: { href: string; label: string }[] }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="ghost" size="icon" className="sm:hidden" aria-label="Open menu">
          <Menu className="size-5" aria-hidden />
        </Button>
      </SheetTrigger>
      <SheetContent side="right" className="w-80 max-w-[85vw] p-0">
        <SheetTitle className="sr-only">Menu</SheetTitle>
        <div className="flex h-full flex-col gap-6 p-5">
          <Logo />
          <nav aria-label="Mobile" className="flex flex-col">
            {links.map((l) => (
              <Link key={l.href} href={l.href} onClick={close} className="rounded-lg px-3 py-3 text-base font-medium transition-colors hover:bg-muted">
                {l.label}
              </Link>
            ))}
            <Link href="/demo" onClick={close} className="rounded-lg px-3 py-3 text-base font-medium transition-colors hover:bg-muted">
              Live demo
            </Link>
          </nav>
          <div className="mt-auto grid gap-2">
            <Button variant="outline" size="lg" asChild>
              <Link href="/signin" onClick={close}>
                Sign in
              </Link>
            </Button>
            <Button size="lg" asChild>
              <Link href="/signup" onClick={close}>
                Get started
              </Link>
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
