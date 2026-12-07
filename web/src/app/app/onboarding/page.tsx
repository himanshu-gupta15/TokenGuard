import type { Metadata } from "next";
import { Logo } from "@/components/logo";
import { CreateOrgForm } from "@/components/app/create-org-form";

export const metadata: Metadata = { title: "Create your organization" };

export default function OnboardingPage() {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex h-14 items-center px-4">
        <Logo href="/app" />
      </header>
      <main id="main" className="mx-auto w-full max-w-md flex-1 px-4 py-16">
        <h1 className="text-2xl font-semibold tracking-tight">Create your organization</h1>
        <p className="mt-2 text-muted-foreground">
          An organization holds your API keys, provider keys, budgets and team. You&apos;ll be its owner. You can invite people later.
        </p>
        <div className="mt-8">
          <CreateOrgForm />
        </div>
      </main>
    </div>
  );
}
