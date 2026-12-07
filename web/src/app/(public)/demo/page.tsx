import type { Metadata } from "next";
import Link from "next/link";
import { DemoPlayground } from "@/components/demo-playground";
import { Button } from "@/components/ui/button";
import { demoConfig } from "@/lib/demo";

export const metadata: Metadata = {
  title: "Live demo",
  description: "Try TokenGuard without signing up: see caching, routing and PII redaction on real requests.",
};

export default async function DemoPage() {
  const config = await demoConfig();
  if (!config) {
    return (
      <section className="mx-auto max-w-2xl space-y-4 px-4 py-24 text-center">
        <h1 className="text-3xl font-semibold tracking-tight">The live demo is off right now</h1>
        <p className="text-muted-foreground">Create a free account to try the playground with your own limits.</p>
        <Button asChild>
          <Link href="/signup">Start free</Link>
        </Button>
      </section>
    );
  }
  return (
    <section className="mx-auto max-w-6xl space-y-6 px-4 py-12">
      <div className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Try TokenGuard live</h1>
        <p className="max-w-3xl text-muted-foreground">
          Ask anything, then ask it again or rephrase it to see the cache answer. Put an email address or a phone number in your message to see what the
          model receives after redaction. The demo is shared and limited: {config.requests_per_minute} requests a minute and {config.requests_per_day} a day,
          answers up to {config.max_tokens} tokens. Please don&apos;t enter real personal data.
        </p>
        <p className="text-sm">
          <Link href="/signup" className="underline underline-offset-4">
            Sign up free
          </Link>{" "}
          for your own API keys, every model and full limits.
        </p>
      </div>
      <DemoPlayground models={config.models} maxChars={config.max_prompt_chars} />
    </section>
  );
}
