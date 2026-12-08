import type { Metadata } from "next";
import { Building2, KeyRound, Users } from "lucide-react";
import { Logo } from "@/components/logo";
import { CreateOrgForm } from "@/components/app/create-org-form";
import { ThemeToggle } from "@/components/theme-toggle";

export const metadata: Metadata = { title: "Create your organization" };

const NEXT_STEPS = [
  { icon: Building2, title: "Create your organization", body: "It holds keys, budgets and your team." },
  { icon: KeyRound, title: "Create an API key", body: "Point the OpenAI SDK at TokenGuard." },
  { icon: Users, title: "Invite your team", body: "Add people whenever you're ready." },
];

export default function OnboardingPage() {
  return (
    <div className="relative flex min-h-screen flex-col overflow-hidden bg-surface">
      <div className="bg-grid pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_60%_50%_at_50%_0%,black,transparent)]" aria-hidden />
      <header className="relative flex h-16 items-center justify-between px-4 sm:px-8">
        <Logo href="/app" />
        <ThemeToggle />
      </header>
      <main id="main" className="relative mx-auto w-full max-w-md flex-1 animate-fade-up px-4 py-12 sm:py-20">
        <p className="eyebrow mb-3">Step 1 of 3</p>
        <h1 className="text-3xl font-semibold tracking-tight">Create your organization</h1>
        <p className="mt-3 text-muted-foreground">
          An organization holds your API keys, provider keys, budgets and team. You&apos;ll be its owner. You can invite people later.
        </p>
        <div className="mt-8 rounded-2xl border bg-card p-6 shadow-sm">
          <CreateOrgForm />
        </div>
        <ol className="mt-10 space-y-4" aria-label="What happens next">
          {NEXT_STEPS.map(({ icon: Icon, title, body }, i) => (
            <li key={title} className="flex items-start gap-3">
              <span
                className={
                  i === 0
                    ? "flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground text-background"
                    : "flex size-8 shrink-0 items-center justify-center rounded-lg border bg-background text-muted-foreground"
                }
              >
                <Icon className="size-4" aria-hidden />
              </span>
              <span className="text-sm">
                <span className="block font-medium">{title}</span>
                <span className="text-muted-foreground">{body}</span>
              </span>
            </li>
          ))}
        </ol>
      </main>
    </div>
  );
}
