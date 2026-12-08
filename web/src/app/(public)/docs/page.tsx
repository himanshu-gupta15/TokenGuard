import type { Metadata } from "next";
import type { ReactNode } from "react";
import { CodeBlock } from "@/components/code-block";
import { PageHero } from "@/components/page-hero";

export const metadata: Metadata = { title: "Quickstart" };

const NODE = `npm install openai

import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://your-tokenguard-host/v1",
  apiKey: process.env.TOKENGUARD_API_KEY, // tg_live_…
});

const stream = await client.chat.completions.create({
  model: "auto",
  stream: true,
  messages: [{ role: "user", content: "Write a haiku about caching." }],
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? "");`;

const PYTHON = `pip install openai

import os
from openai import OpenAI

client = OpenAI(
    base_url="https://your-tokenguard-host/v1",
    api_key=os.environ["TOKENGUARD_API_KEY"],  # tg_live_…
)

answer = client.chat.completions.create(
    model="gpt-4o-mini",
    messages=[{"role": "user", "content": "Write a haiku about caching."}],
)
print(answer.choices[0].message.content)`;

const CURL = `curl https://your-tokenguard-host/v1/chat/completions \\
  -H "Authorization: Bearer $TOKENGUARD_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Hello"}]}' -i`;

export default function DocsPage() {
  return (
    <>
      <PageHero eyebrow="Docs" title="Quickstart">
        TokenGuard speaks the OpenAI API. Change the base URL and the key; keep the rest of your code.
      </PageHero>
      <div className="container-page grid gap-12 py-12 md:py-16 lg:grid-cols-[200px_1fr]">
        <nav aria-label="On this page" className="hidden lg:block">
          <div className="sticky top-24 space-y-1 text-sm">
            <p className="mb-2 text-xs font-medium text-muted-foreground uppercase">On this page</p>
            {SECTIONS.map(([id, label]) => (
              <a key={id} href={`#${id}`} className="block rounded-md px-2 py-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
                {label}
              </a>
            ))}
          </div>
        </nav>
        <article className="min-w-0 max-w-3xl space-y-12">
          <Step id="key" n={1} title="Create an API key">
            <p className="text-muted-foreground">
              Sign up, create an organization, then open <strong className="text-foreground">API keys</strong> and create a key. It is shown once: store it in your
              secret manager. Add your own provider keys under <strong className="text-foreground">Provider keys</strong>, or use the ones your administrator
              configured.
            </p>
          </Step>
          <Step id="node" n={2} title="Node.js">
            <CodeBlock code={NODE} language="TypeScript" />
          </Step>
          <Step id="python" n={3} title="Python">
            <CodeBlock code={PYTHON} language="Python" />
          </Step>
          <Step id="headers" n={4} title="See what happened">
            <p className="text-muted-foreground">
              Every response carries <code className="rounded bg-muted px-1 py-0.5 font-mono text-sm">x-tokenguard-*</code> headers: cache status and similarity,
              the provider and model that answered, retries, fallback, and for <code className="rounded bg-muted px-1 py-0.5 font-mono text-sm">model: &quot;auto&quot;</code>{" "}
              the tier and the reason.
            </p>
            <CodeBlock code={CURL} language="Shell" />
          </Step>
          <Step id="limits" title="Limits and errors">
            <p className="text-muted-foreground">
              Errors use the OpenAI format. Rate limits return 429 with <code className="rounded bg-muted px-1 py-0.5 font-mono text-sm">Retry-After</code>; a
              spent budget returns 429 <code className="rounded bg-muted px-1 py-0.5 font-mono text-sm">budget_exceeded</code>. Use the playground in the app to try
              models and see the cache, routing and redaction decisions for each request.
            </p>
          </Step>
        </article>
      </div>
    </>
  );
}

const SECTIONS = [
  ["key", "Create an API key"],
  ["node", "Node.js"],
  ["python", "Python"],
  ["headers", "See what happened"],
  ["limits", "Limits and errors"],
] as const;

function Step({ id, n, title, children }: { id: string; n?: number; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-24 space-y-4">
      <h2 className="flex items-center gap-3 text-xl font-semibold tracking-tight">
        {n ? (
          <span className="flex size-7 items-center justify-center rounded-full bg-foreground font-mono text-xs text-background" aria-hidden>
            {n}
          </span>
        ) : null}
        <span>
          {n ? <span className="sr-only">{n}. </span> : null}
          {title}
        </span>
      </h2>
      {children}
    </section>
  );
}
