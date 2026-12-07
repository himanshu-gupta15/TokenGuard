import type { Metadata } from "next";
import { CodeBlock } from "@/components/code-block";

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
    <article className="mx-auto max-w-3xl space-y-8 px-4 py-16">
      <header>
        <h1 className="text-3xl font-semibold tracking-tight">Quickstart</h1>
        <p className="mt-2 text-muted-foreground">TokenGuard speaks the OpenAI API. Change the base URL and the key; keep the rest of your code.</p>
      </header>
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">1. Create an API key</h2>
        <p className="text-muted-foreground">
          Sign up, create an organization, then open <strong>API keys</strong> and create a key. It is shown once: store it in your secret manager. Add your own
          provider keys under <strong>Provider keys</strong>, or use the ones your administrator configured.
        </p>
      </section>
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">2. Node.js</h2>
        <CodeBlock code={NODE} language="TypeScript" />
      </section>
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">3. Python</h2>
        <CodeBlock code={PYTHON} language="Python" />
      </section>
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">4. See what happened</h2>
        <p className="text-muted-foreground">
          Every response carries <code className="font-mono text-sm">x-tokenguard-*</code> headers: cache status and similarity, the provider and model that
          answered, retries, fallback, and for <code className="font-mono text-sm">model: &quot;auto&quot;</code> the tier and the reason.
        </p>
        <CodeBlock code={CURL} language="Shell" />
      </section>
      <section className="space-y-3">
        <h2 className="text-xl font-semibold">Limits and errors</h2>
        <p className="text-muted-foreground">
          Errors use the OpenAI format. Rate limits return 429 with <code className="font-mono text-sm">Retry-After</code>; a spent budget returns 429
          <code className="font-mono text-sm"> budget_exceeded</code>. Use the playground in the app to try models and see the cache, routing and redaction
          decisions for each request.
        </p>
      </section>
    </article>
  );
}
