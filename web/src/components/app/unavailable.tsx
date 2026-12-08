import Link from "next/link";
import { CloudOff } from "lucide-react";
import { Button } from "@/components/ui/button";

export function Unavailable() {
  return (
    <main id="main" className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-3 px-4 py-24 text-center">
      <span className="mb-2 flex size-12 items-center justify-center rounded-2xl border bg-surface text-muted-foreground shadow-xs">
        <CloudOff className="size-6" aria-hidden />
      </span>
      <h1 className="text-2xl font-semibold tracking-tight">We can&apos;t reach the service right now</h1>
      <p className="text-muted-foreground">Your data is safe. Please try again in a moment.</p>
      <Button className="mt-2" asChild>
        <Link href="/app">Retry</Link>
      </Button>
    </main>
  );
}
