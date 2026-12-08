"use client";
import { zodResolver } from "@hookform/resolvers/zod";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Divider, FormError } from "@/components/auth/auth-card";
import { OAuthButtons } from "@/components/auth/oauth-buttons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authErrorMessage } from "@/lib/auth-errors";
import { signInWithPassword, signInWithSso, type SessionResult } from "@/lib/firebase";
import { safeNext } from "@/lib/redirect";

/** Shown when the deployment runs the gateway with SSO_ENABLED (compiled in, like the Firebase config). */
const SSO_ENABLED = process.env.NEXT_PUBLIC_SSO_ENABLED === "true";

const schema = z.object({
  email: z.email("Enter a valid email address."),
  password: z.string().min(1, "Enter your password."),
});

export function SignInForm({ next }: { next: string | null }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.infer<typeof schema>>({ resolver: zodResolver(schema), defaultValues: { email: "", password: "" } });
  const [sso, setSso] = useState(false);
  const done = (r: SessionResult) => router.replace(r.user.email_verified ? safeNext(next) : `/verify-email?next=${encodeURIComponent(safeNext(next))}`);
  const onSubmit = form.handleSubmit(async ({ email, password }) => {
    setError(null);
    try {
      done(await signInWithPassword(email, password));
    } catch (err) {
      setError(authErrorMessage(err));
    }
  });
  const { errors, isSubmitting } = form.formState;
  return (
    <>
      <OAuthButtons onSignedIn={done} onError={setError} />
      <Divider label="or" />
      <form onSubmit={onSubmit} className="space-y-4" noValidate>
        <div className="space-y-2">
          <Label htmlFor="email">Email</Label>
          <Input id="email" type="email" autoComplete="email" aria-invalid={!!errors.email} aria-describedby="email-error" {...form.register("email")} />
          {errors.email ? (
            <p id="email-error" className="text-sm text-destructive">
              {errors.email.message}
            </p>
          ) : null}
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">Password</Label>
            <Link href="/forgot-password" className="text-sm text-muted-foreground hover:text-foreground">
              Forgot password?
            </Link>
          </div>
          <Input id="password" type="password" autoComplete="current-password" aria-invalid={!!errors.password} aria-describedby="password-error" {...form.register("password")} />
          {errors.password ? (
            <p id="password-error" className="text-sm text-destructive">
              {errors.password.message}
            </p>
          ) : null}
        </div>
        <FormError message={error} />
        <Button type="submit" size="lg" className="w-full" disabled={isSubmitting}>
          {isSubmitting ? "Signing in…" : "Sign in"}
        </Button>
      </form>
      {SSO_ENABLED ? (
        <Button
          type="button"
          variant="ghost"
          className="w-full"
          disabled={sso}
          onClick={async () => {
            const email = form.getValues("email").trim();
            if (!email) return setError("Enter your work email first, then choose single sign-on.");
            setError(null);
            setSso(true);
            try {
              done(await signInWithSso(email));
            } catch (err) {
              setError(authErrorMessage(err));
            } finally {
              setSso(false);
            }
          }}
        >
          {sso ? "Opening your identity provider…" : "Sign in with SSO"}
        </Button>
      ) : null}
    </>
  );
}
