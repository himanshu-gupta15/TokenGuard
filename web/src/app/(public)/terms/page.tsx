import type { Metadata } from "next";
import { PageHero } from "@/components/page-hero";

export const metadata: Metadata = { title: "Terms" };

export default function TermsPage() {
  return (
    <>
      <PageHero eyebrow="Legal" title="Terms of service">
        <p className="text-base">This is a template for the operator of this TokenGuard deployment; have it reviewed before you rely on it.</p>
      </PageHero>
      <article className="container-page prose-page max-w-3xl py-12 md:py-16">
      <h2>The service</h2>
      <p>TokenGuard forwards your requests to the language-model providers you choose. It is provided as is, without warranty, during the beta.</p>
      <h2>Your responsibilities</h2>
      <ul>
        <li>Keep your API keys secret and revoke any key you think is exposed.</li>
        <li>Follow the terms of the providers you use, including their acceptable-use policies.</li>
        <li>Don&apos;t use the service to break the law or to attack it or others.</li>
      </ul>
      <h2>Costs</h2>
      <p>Provider charges for requests made with your provider keys are yours. Budgets and limits help you control them but are best-effort.</p>
      <h2>Ending</h2>
      <p>You can delete your account at any time. We may suspend organizations that abuse the service.</p>
      </article>
    </>
  );
}
