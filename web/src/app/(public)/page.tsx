import Link from "next/link";
import { ArrowRight, Gauge, GitBranch, Layers, Lock, Route, ShieldCheck } from "lucide-react";
import { CodeBlock } from "@/components/code-block";
import { SavingsDemo } from "@/components/savings-demo";
import { Button } from "@/components/ui/button";
import { demoConfig } from "@/lib/demo";

const SNIPPET = `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://your-tokenguard-host/v1", // ← the only change
  apiKey: process.env.TOKENGUARD_API_KEY,
});

const answer = await client.chat.completions.create({
  model: "auto", // or any model in your catalog
  messages: [{ role: "user", content: "Summarise this ticket…" }],
});`;

const FEATURES = [
  { icon: Layers, title: "Exact and semantic caching", body: "Repeated and paraphrased questions are answered from cache, with a guard that refuses lookalikes that differ in numbers, dates, names or negation." },
  { icon: Route, title: "Cost-aware routing", body: 'Send model "auto" and simple prompts go to a cheap model, hard ones to a strong model. Measured: 30% cheaper than always using the strong model.' },
  { icon: Lock, title: "PII redaction", body: "Emails, phone numbers, Aadhaar, PAN and card numbers are replaced before the cache and the provider see them, and restored in the answer." },
  { icon: GitBranch, title: "Fallbacks and retries", body: "Per-model fallback chains, retries that honour Retry-After, circuit breakers and timeouts: one provider's outage is not yours." },
  { icon: Gauge, title: "Budgets and rate limits", body: "Monthly budgets per key and per organization, per-key RPM/TPM limits, and usage analytics for every request." },
  { icon: ShieldCheck, title: "Your keys or ours", body: "Bring your own OpenAI, Groq, OpenRouter or Gemini keys, stored encrypted with AES-256-GCM. Gateway overhead: 1 ms median." },
];

export default async function LandingPage() {
  const demo = await demoConfig();
  return (
    <>
      <section className="mx-auto grid max-w-6xl gap-10 px-4 py-16 md:grid-cols-2 md:py-24">
        <div className="space-y-6">
          <h1 className="text-4xl font-semibold tracking-tight md:text-5xl">Cut your LLM bill without changing your code.</h1>
          <p className="text-lg text-muted-foreground">
            TokenGuard is an OpenAI-compatible gateway. Point the official SDK at it and get caching, PII redaction, cost-aware routing, fallbacks and budgets
            on every request.
          </p>
          <div className="flex flex-wrap gap-3">
            <Button size="lg" asChild>
              <Link href="/signup">
                Start free <ArrowRight aria-hidden />
              </Link>
            </Button>
            {demo ? (
              <Button size="lg" variant="outline" asChild>
                <Link href="/demo">Try it live</Link>
              </Button>
            ) : null}
            <Button size="lg" variant={demo ? "ghost" : "outline"} asChild>
              <Link href="/docs">Read the quickstart</Link>
            </Button>
          </div>
        </div>
        <CodeBlock code={SNIPPET} language="TypeScript" />
      </section>

      <section aria-labelledby="savings" className="mx-auto max-w-6xl px-4 pb-16">
        <h2 id="savings" className="mb-2 text-2xl font-semibold tracking-tight">
          See what you would save
        </h2>
        <p className="mb-6 text-muted-foreground">Pick your model and volume. The estimate uses the hit rate and routing savings we measured.</p>
        <SavingsDemo />
      </section>

      <section aria-labelledby="features" className="border-t bg-muted/30">
        <div className="mx-auto max-w-6xl px-4 py-16">
          <h2 id="features" className="mb-8 text-2xl font-semibold tracking-tight">
            Everything between your app and the model
          </h2>
          <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map(({ icon: Icon, title, body }) => (
              <li key={title} className="rounded-xl border bg-card p-5">
                <Icon className="mb-3 size-5 text-primary" aria-hidden />
                <h3 className="font-medium">{title}</h3>
                <p className="mt-1 text-sm text-muted-foreground">{body}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </>
  );
}
