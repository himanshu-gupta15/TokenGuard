"use client";
import { useState } from "react";
import { FormError } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authErrorMessage } from "@/lib/auth-errors";
import { sendPasswordReset } from "@/lib/firebase";

export function ForgotPasswordForm() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (sent) {
    return (
      <p role="status" className="text-sm">
        If an account exists for <strong>{email}</strong>, we sent a link to reset the password. Check your inbox and spam folder.
      </p>
    );
  }
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await sendPasswordReset(email);
          setSent(true);
        } catch (err) {
          // Don't reveal whether the account exists.
          const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : "";
          if (code === "auth/user-not-found") setSent(true);
          else setError(authErrorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="space-y-2">
        <Label htmlFor="email">Email</Label>
        <Input id="email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </div>
      <FormError message={error} />
      <Button type="submit" size="lg" className="w-full" disabled={busy || !email}>
        {busy ? "Sending…" : "Send reset link"}
      </Button>
    </form>
  );
}
