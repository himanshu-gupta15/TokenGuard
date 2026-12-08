import Link from "next/link";
import { ArrowRight, Check, Gauge, GitBranch, KeyRound, Layers, Lock, Route, ShieldCheck } from "lucide-react";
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

/** Measured in the repository's benchmarks (README → Benchmarks). */
const STATS = [
  { value: "52.7%", label: "of benchmark requests answered from cache" },
  { value: "30.3%", label: "saved by cost-aware routing" },
  { value: "1 ms", label: "median gateway overhead" },
  { value: "4", label: "providers: OpenAI, Groq, OpenRouter and Gemini" },
];

const STEPS = [
  { icon: KeyRound, title: "Create a key", body: "Sign up, create an organization and an API key. Add your provider keys, or use the ones your administrator configured." },
  { icon: Route, title: "Change the base URL", body: "Point the official OpenAI SDK at TokenGuard. Streaming, tools and JSON mode keep working." },
  { icon: Gauge, title: "Watch the bill drop", body: "Every response says what happened: cache, route, provider, retries. The dashboard adds it up." },
];

const HEADERS = [
  ["x-tokenguard-cache", "hit-semantic"],
  ["x-tokenguard-cache-similarity", "0.9612"],
  ["x-tokenguard-route-tier", "cheap"],
  ["x-tokenguard-provider", "groq"],
] as const;

export default async function LandingPage() {
  const demo = await demoConfig();
  return (
    <>
      <section className="relative overflow-hidden">
        <div className="bg-grid pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_70%_60%_at_50%_0%,black,transparent)]" aria-hidden />
        <div
          className="pointer-events-none absolute -top-40 left-1/2 h-[420px] w-[900px] -translate-x-1/2 rounded-full bg-brand/10 blur-3xl"
          aria-hidden
        />
        <div className="container-page relative grid items-center gap-12 py-16 md:py-24 lg:grid-cols-[1.05fr_1fr] lg:gap-16">
          <div className="animate-fade-up space-y-7">
            <Link
              href="/docs"
              className="inline-flex items-center gap-2 rounded-full border bg-background/80 py-1 pr-3 pl-1 text-xs font-medium shadow-xs backdrop-blur transition-colors hover:bg-muted"
            >
              <span className="rounded-full bg-brand-soft px-2 py-0.5 text-brand">Open source</span>
              OpenAI-compatible LLM gateway
              <ArrowRight className="size-3 text-muted-foreground" aria-hidden />
            </Link>
            <h1 className="text-[2.5rem] leading-[1.05] font-semibold tracking-[-0.03em] sm:text-5xl lg:text-[3.5rem]">
              Cut your LLM bill <span className="text-muted-foreground">without changing your code.</span>
            </h1>
            <p className="max-w-xl text-lg leading-relaxed text-muted-foreground">
              TokenGuard is an OpenAI-compatible gateway. Point the official SDK at it and get caching, PII redaction, cost-aware routing, fallbacks and
              budgets on every request.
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
            <ul className="flex flex-wrap gap-x-5 gap-y-2 text-sm text-muted-foreground">
              {["No SDK changes", "Bring your own keys", "MIT licensed"].map((t) => (
                <li key={t} className="flex items-center gap-1.5">
                  <Check className="size-4 text-brand" aria-hidden /> {t}
                </li>
              ))}
            </ul>
          </div>
          <div className="relative min-w-0 animate-fade-up [animation-delay:120ms]">
            <CodeBlock code={SNIPPET} title="app.ts" className="shadow-xl" />
            <div className="relative -mt-6 ml-auto w-[88%] rounded-xl border bg-card/95 p-4 shadow-lg backdrop-blur sm:-mt-10 sm:mr-[-1.5rem] sm:w-80">
              <p className="mb-2.5 flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <span className="size-1.5 rounded-full bg-success" aria-hidden /> Response headers
              </p>
              <dl className="space-y-1.5 font-mono text-[0.6875rem]">
                {HEADERS.map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-3">
                    <dt className="truncate text-muted-foreground">{k}</dt>
                    <dd className="shrink-0 font-medium text-brand">{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
        </div>
      </section>

      <section aria-label="Measured results" className="border-y bg-surface">
        <dl className="container-page grid grid-cols-2 gap-y-8 py-10 lg:grid-cols-4">
          {STATS.map((s) => (
            <div key={s.label} className="flex flex-col-reverse px-2 lg:border-l lg:px-6 lg:first:border-l-0 lg:first:pl-0">
              <dt className="mt-1 text-sm text-muted-foreground">{s.label}</dt>
              <dd className="text-3xl font-semibold tracking-tight tabular-nums">{s.value}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section aria-labelledby="savings" className="container-page py-20 md:py-28">
        <div className="mb-10 max-w-2xl">
          <p className="eyebrow mb-3">Savings calculator</p>
          <h2 id="savings" className="text-3xl font-semibold tracking-tight md:text-4xl">
            See what you would save
          </h2>
          <p className="mt-3 text-muted-foreground">Pick your model and volume. The estimate uses the hit rate and routing savings we measured.</p>
        </div>
        <SavingsDemo />
      </section>

      <section aria-labelledby="features" className="border-t bg-surface">
        <div className="container-page py-20 md:py-28">
          <div className="mb-12 max-w-2xl">
            <p className="eyebrow mb-3">Platform</p>
            <h2 id="features" className="text-3xl font-semibold tracking-tight md:text-4xl">
              Everything between your app and the model
            </h2>
            <p className="mt-3 text-muted-foreground">One hop that makes every request cheaper, safer and more reliable, with nothing new to learn.</p>
          </div>
          <ul className="grid gap-px overflow-hidden rounded-2xl border bg-border sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map(({ icon: Icon, title, body }) => (
              <li key={title} className="group bg-card p-7 transition-colors hover:bg-background">
                <span className="mb-5 flex size-10 items-center justify-center rounded-xl border bg-background text-brand shadow-xs transition-transform group-hover:-translate-y-0.5">
                  <Icon className="size-5" aria-hidden />
                </span>
                <h3 className="font-semibold tracking-tight">{title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{body}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section aria-labelledby="how" className="container-page py-20 md:py-28">
        <div className="mb-12 max-w-2xl">
          <p className="eyebrow mb-3">How it works</p>
          <h2 id="how" className="text-3xl font-semibold tracking-tight md:text-4xl">
            Live in minutes
          </h2>
        </div>
        <ol className="grid gap-6 md:grid-cols-3">
          {STEPS.map(({ icon: Icon, title, body }, i) => (
            <li key={title} className="relative rounded-2xl border bg-card p-7 shadow-xs">
              <div className="mb-5 flex items-center justify-between">
                <span className="flex size-10 items-center justify-center rounded-xl bg-foreground text-background">
                  <Icon className="size-5" aria-hidden />
                </span>
                <span className="font-mono text-sm text-muted-foreground">0{i + 1}</span>
              </div>
              <h3 className="font-semibold tracking-tight">{title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="container-page pb-20 md:pb-28">
        <div className="relative overflow-hidden rounded-3xl border bg-ink px-6 py-14 text-ink-foreground sm:px-12 md:py-16">
          <div className="pointer-events-none absolute -right-24 -bottom-24 size-80 rounded-full bg-brand/30 blur-3xl" aria-hidden />
          <div className="relative flex flex-col gap-8 md:flex-row md:items-center md:justify-between">
            <div className="max-w-xl">
              <h2 className="text-3xl font-semibold tracking-tight md:text-4xl">Start saving on your next request.</h2>
              <p className="mt-3 text-ink-foreground/70">Free for small teams. Bring your own provider keys: we never mark up model usage.</p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Button size="lg" className="bg-ink-foreground text-ink hover:bg-ink-foreground/90" asChild>
                <Link href="/signup">
                  Create a free account <ArrowRight aria-hidden />
                </Link>
              </Button>
              <Button size="lg" variant="ghost" className="text-ink-foreground hover:bg-ink-foreground/10 hover:text-ink-foreground dark:hover:bg-ink-foreground/10" asChild>
                <Link href="/pricing">See pricing</Link>
              </Button>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
