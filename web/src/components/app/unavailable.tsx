import Link from "next/link";
import { Button } from "@/components/ui/button";

export function Unavailable() {
  return (
    <main id="main" className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center gap-4 px-4 text-center">
      <h1 className="text-xl font-semibold">We can&apos;t reach the service right now</h1>
      <p className="text-muted-foreground">Your data is safe. Please try again in a moment.</p>
      <Button asChild>
        <Link href="/app">Retry</Link>
      </Button>
    </main>
  );
}
