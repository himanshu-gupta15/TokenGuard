"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { FormError } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { api, isApiError } from "@/lib/api";
import type { Me, OrgSummary } from "@/lib/types";

const TOKEN_KEY = "tg_invite_token";

const MESSAGES: Record<string, string> = {
  invite_invalid: "This invitation has expired, was revoked, or was already used. Ask for a new one.",
  invite_email_mismatch: "This invitation was sent to a different email address. Sign in with that address to accept it.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
};

export function AcceptInvite() {
  const router = useRouter();
  const [state, setState] = useState<{ token: string | null; me: Me | "signed_out" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsVerification, setNeedsVerification] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // The token travels in the URL fragment (never sent to a server). Keep it for the sign-in
    // round trip, and take it out of the address bar and history.
    const fromHash = new URLSearchParams(window.location.hash.slice(1)).get("token");
    if (fromHash) {
      sessionStorage.setItem(TOKEN_KEY, fromHash);
      window.history.replaceState(null, "", "/invite");
    }
    const token = fromHash ?? sessionStorage.getItem(TOKEN_KEY);
    api<Me>("/api/app/me")
      .then((me) => setState({ token, me }))
      .catch(() => setState({ token, me: "signed_out" }));
  }, []);

  if (state === null) return <p className="text-sm text-muted-foreground">Loading…</p>;
  const { token, me } = state;
  if (!token) return <p className="text-sm">This link is incomplete. Open the invitation link again, exactly as you received it.</p>;
  if (me === "signed_out") {
    return (
      <div className="space-y-4">
        <p className="text-sm">Sign in or create an account with the email address the invitation was sent to.</p>
        <div className="grid gap-2">
          <Button asChild>
            <Link href="/signup?next=/invite">Create an account</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link href="/signin?next=/invite">Sign in</Link>
          </Button>
        </div>
      </div>
    );
  }

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const org = await api<OrgSummary>("/api/app/invites/accept", { method: "POST", body: { token } });
      sessionStorage.removeItem(TOKEN_KEY);
      router.replace(`/app/${org.id}`);
    } catch (err) {
      if (isApiError(err) && err.code === "email_not_verified") setNeedsVerification(true);
      else if (isApiError(err) && err.code === "already_member") {
        sessionStorage.removeItem(TOKEN_KEY);
        router.replace("/app");
      } else setError(isApiError(err) ? (MESSAGES[err.code] ?? err.message) : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-sm">
        You&apos;re signed in as <strong>{me.user.email}</strong>.
      </p>
      {needsVerification ? (
        <p role="alert" className="text-sm">
          Verify your email address before joining.{" "}
          <Link href="/verify-email?next=/invite" className="font-medium underline underline-offset-4">
            Verify now
          </Link>
        </p>
      ) : null}
      <FormError message={error} />
      <Button className="w-full" onClick={accept} disabled={busy}>
        {busy ? "Joining…" : "Accept invitation"}
      </Button>
    </div>
  );
}
