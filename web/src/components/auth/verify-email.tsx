"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { FormError } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, isApiError } from "@/lib/api";
import { authErrorMessage } from "@/lib/auth-errors";
import { resendVerification, resendVerificationWithProvider } from "@/lib/firebase";
import { safeNext } from "@/lib/redirect";
import type { Me } from "@/lib/types";

const COOLDOWN_S = 60;
const SENT_KEY = "tg_verify_sent_at";

export function VerifyEmail({ next }: { next: string | null }) {
  const router = useRouter();
  const dest = safeNext(next);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(0);

  // Check now, then every 5 s while the page is open (the link may be opened in another tab).
  const query = useQuery({
    queryKey: ["me"],
    queryFn: () => api<Me>("/api/app/me"),
    refetchInterval: () => (typeof document !== "undefined" && document.visibilityState === "visible" ? 5000 : false),
  });
  const me = query.data ?? null;
  const signedOut = isApiError(query.error, 401);
  useEffect(() => {
    if (me?.user.email_verified) router.replace(dest);
  }, [me, router, dest]);
  const check = async () => {
    setStatus(null);
    setError(null);
    const result = await query.refetch();
    if (result.data && !result.data.user.email_verified) setStatus("Not verified yet. Open the link in the email, then try again.");
    else if (result.error && !isApiError(result.error, 401)) setError(authErrorMessage(result.error));
  };

  // Resend cooldown, kept across reloads.
  useEffect(() => {
    const tick = () => {
      const sentAt = Number(sessionStorage.getItem(SENT_KEY) ?? 0);
      setLeft(Math.max(0, COOLDOWN_S - Math.floor((Date.now() - sentAt) / 1000)));
    };
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, []);

  const resend = async (how: "password" | "google" | "github") => {
    if (!me) return;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      if (how === "password") await resendVerification(me.user.email, password);
      else await resendVerificationWithProvider(how);
      sessionStorage.setItem(SENT_KEY, String(Date.now()));
      setLeft(COOLDOWN_S);
      setStatus(`We sent a new link to ${me.user.email}.`);
      setPassword("");
    } catch (err) {
      setError(authErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (signedOut) {
    return (
      <p className="text-sm">
        Your session has ended.{" "}
        <Link href={`/signin?next=${encodeURIComponent(dest)}`} className="font-medium underline underline-offset-4">
          Sign in
        </Link>{" "}
        to continue.
      </p>
    );
  }
  return (
    <div className="space-y-5">
      <p className="text-sm">
        We sent a verification link to <strong>{me?.user.email ?? "your email address"}</strong>. Until you verify it you can look around, but you can&apos;t create API
        keys, add provider keys or invite people.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button onClick={check}>I&apos;ve verified my email</Button>
        <Button variant="outline" asChild>
          <Link href={dest}>Continue for now</Link>
        </Button>
      </div>
      <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
        {status}
      </p>
      <FormError message={error} />
      <details className="rounded-xl border bg-surface p-4 text-sm">
        <summary className="cursor-pointer font-medium">Didn&apos;t get the email?</summary>
        <form
          className="mt-3 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void resend("password");
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="password">Confirm your password to resend</Label>
            <Input id="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          <Button type="submit" variant="secondary" className="w-full" disabled={busy || left > 0 || !password}>
            {left > 0 ? `Resend in ${left} s` : busy ? "Sending…" : "Resend email"}
          </Button>
        </form>
        <p className="mt-3 text-muted-foreground">Signed up with Google or GitHub?</p>
        <div className="mt-2 grid grid-cols-2 gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy || left > 0} onClick={() => resend("google")}>
            Resend via Google
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={busy || left > 0} onClick={() => resend("github")}>
            Resend via GitHub
          </Button>
        </div>
      </details>
    </div>
  );
}
