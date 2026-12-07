import type { Metadata } from "next";

export const metadata: Metadata = { title: "Privacy" };

export default function PrivacyPage() {
  return (
    <article className="mx-auto max-w-3xl space-y-5 px-4 py-16 leading-relaxed">
      <h1 className="text-3xl font-semibold tracking-tight">Privacy</h1>
      <p className="text-sm text-muted-foreground">This is a template for the operator of this TokenGuard deployment; have it reviewed before you rely on it.</p>
      <h2 className="text-xl font-semibold">What we store</h2>
      <ul className="list-disc space-y-1 pl-6">
        <li>Your account: email address, name, and the sign-in method (via Firebase Authentication).</li>
        <li>Your organizations, members, roles, invitations and an audit log of administrative actions.</li>
        <li>API keys as a SHA-256 hash and a short visible prefix; provider keys encrypted with AES-256-GCM.</li>
        <li>Usage records per request: time, model, provider, token counts, cost, latency and cache status. Not prompts or answers.</li>
        <li>
          When caching is on, cached answers and the (redacted) prompts that produced them, so repeated questions can be answered. Recognised personal data
          (email, phone, Aadhaar, PAN, card numbers) is replaced before anything is cached or sent to a provider.
        </li>
      </ul>
      <h2 className="text-xl font-semibold">What we don&apos;t do</h2>
      <p>We do not log prompts or answers, sell data, or use your traffic to train models.</p>
      <h2 className="text-xl font-semibold">Providers</h2>
      <p>Requests are forwarded to the model providers you configure (OpenAI, Groq, OpenRouter, Google). Their privacy terms apply to what they receive.</p>
      <h2 className="text-xl font-semibold">Deleting your data</h2>
      <p>You can delete your account and your organizations from Settings. Deleting an organization revokes its keys immediately.</p>
    </article>
  );
}
