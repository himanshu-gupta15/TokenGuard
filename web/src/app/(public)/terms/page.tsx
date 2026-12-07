import type { Metadata } from "next";

export const metadata: Metadata = { title: "Terms" };

export default function TermsPage() {
  return (
    <article className="mx-auto max-w-3xl space-y-5 px-4 py-16 leading-relaxed">
      <h1 className="text-3xl font-semibold tracking-tight">Terms of service</h1>
      <p className="text-sm text-muted-foreground">This is a template for the operator of this TokenGuard deployment; have it reviewed before you rely on it.</p>
      <h2 className="text-xl font-semibold">The service</h2>
      <p>TokenGuard forwards your requests to the language-model providers you choose. It is provided as is, without warranty, during the beta.</p>
      <h2 className="text-xl font-semibold">Your responsibilities</h2>
      <ul className="list-disc space-y-1 pl-6">
        <li>Keep your API keys secret and revoke any key you think is exposed.</li>
        <li>Follow the terms of the providers you use, including their acceptable-use policies.</li>
        <li>Don&apos;t use the service to break the law or to attack it or others.</li>
      </ul>
      <h2 className="text-xl font-semibold">Costs</h2>
      <p>Provider charges for requests made with your provider keys are yours. Budgets and limits help you control them but are best-effort.</p>
      <h2 className="text-xl font-semibold">Ending</h2>
      <p>You can delete your account at any time. We may suspend organizations that abuse the service.</p>
    </article>
  );
}
