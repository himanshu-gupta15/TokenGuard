"use client";
import { useState } from "react";
import { FormError } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api, isApiError } from "@/lib/api";
import { MONTHLY_REQUESTS, TEAM_SIZES } from "@/lib/billing";

const selectClass = "h-9 w-full rounded-md border bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ContactForm() {
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (sent) {
    return (
      <div role="status" className="mt-8 rounded-xl border bg-card p-6">
        <h2 className="text-lg font-semibold">Thanks, we got your message.</h2>
        <p className="mt-1 text-sm text-muted-foreground">We&apos;ll reply to the email you gave us.</p>
      </div>
    );
  }
  return (
    <form
      className="mt-8 space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const value = (k: string) => String(data.get(k) ?? "");
        setBusy(true);
        setError(null);
        try {
          await api("/api/contact", {
            method: "POST",
            body: {
              name: value("name"),
              email: value("email"),
              company: value("company"),
              team_size: value("team_size"),
              monthly_requests: value("monthly_requests"),
              message: value("message"),
              website: value("website"),
            },
          });
          setSent(true);
        } catch (err) {
          setError(isApiError(err) ? err.message : "Could not send your message. Please try again.");
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="c-name">Name</Label>
          <Input id="c-name" name="name" required maxLength={100} autoComplete="name" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="c-email">Work email</Label>
          <Input id="c-email" name="email" type="email" required maxLength={254} autoComplete="email" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="c-company">Company</Label>
          <Input id="c-company" name="company" required maxLength={200} autoComplete="organization" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="c-size">Team size</Label>
          <select id="c-size" name="team_size" required defaultValue="" className={selectClass}>
            <option value="" disabled>
              Choose…
            </option>
            {TEAM_SIZES.map((s) => (
              <option key={s} value={s}>
                {s} people
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="c-volume">Expected monthly requests</Label>
          <select id="c-volume" name="monthly_requests" required defaultValue="" className={selectClass}>
            <option value="" disabled>
              Choose…
            </option>
            {MONTHLY_REQUESTS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="c-message">Message</Label>
        <Textarea id="c-message" name="message" required maxLength={5000} rows={5} placeholder="What do you need: hosting, volume, compliance, SSO…" />
      </div>
      {/* Honeypot: hidden from people (and screen readers); bots fill it in. */}
      <div aria-hidden className="absolute -left-[9999px] h-0 w-0 overflow-hidden">
        <label htmlFor="c-website">Website</label>
        <input id="c-website" name="website" type="text" tabIndex={-1} autoComplete="off" />
      </div>
      <FormError message={error} />
      <Button type="submit" disabled={busy}>
        {busy ? "Sending…" : "Send"}
      </Button>
    </form>
  );
}
