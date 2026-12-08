import { Check } from "lucide-react";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";

const POINTS = [
  "Exact and semantic caching with a lookalike guard",
  "PII redacted before the cache and the provider see it",
  "Cost-aware routing, fallbacks, budgets and rate limits",
];

export default function AuthLayout({ children }: LayoutProps<"/">) {
  return (
    <div className="grid min-h-screen lg:grid-cols-[1fr_minmax(0,560px)]">
      <div className="flex min-h-screen flex-col">
        <header className="flex h-16 items-center justify-between px-4 sm:px-8">
          <Logo />
          <ThemeToggle />
        </header>
        <main id="main" className="flex flex-1 items-start justify-center px-4 py-10 sm:items-center">
          <div className="w-full max-w-[400px] animate-fade-up">{children}</div>
        </main>
        <p className="px-4 py-6 text-center text-xs text-muted-foreground sm:px-8">© {new Date().getFullYear()} TokenGuard</p>
      </div>
      <aside className="relative hidden overflow-hidden bg-ink text-ink-foreground lg:flex lg:flex-col lg:justify-between lg:p-12" aria-label="About TokenGuard">
        <div className="pointer-events-none absolute -top-32 -right-32 size-[28rem] rounded-full bg-brand/25 blur-3xl" aria-hidden />
        <div
          className="pointer-events-none absolute inset-0 opacity-[0.07] [background-image:radial-gradient(currentColor_1px,transparent_1px)] [background-size:22px_22px]"
          aria-hidden
        />
        <p className="relative text-sm text-ink-foreground/60">OpenAI-compatible LLM gateway</p>
        <div className="relative space-y-8">
          <p className="text-3xl leading-tight font-semibold tracking-tight">Cut your LLM bill without changing your code.</p>
          <ul className="space-y-3 text-sm text-ink-foreground/80">
            {POINTS.map((p) => (
              <li key={p} className="flex items-start gap-3">
                <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-brand/25 text-brand">
                  <Check className="size-3" aria-hidden />
                </span>
                {p}
              </li>
            ))}
          </ul>
        </div>
        <dl className="relative grid grid-cols-3 gap-6 border-t border-ink-foreground/15 pt-8">
          {[
            ["52.7%", "cache hit rate"],
            ["30.3%", "saved by routing"],
            ["1 ms", "median overhead"],
          ].map(([v, l]) => (
            <div key={l} className="flex flex-col-reverse">
              <dt className="mt-1 text-xs text-ink-foreground/60">{l}</dt>
              <dd className="text-2xl font-semibold tabular-nums">{v}</dd>
            </div>
          ))}
        </dl>
      </aside>
    </div>
  );
}
