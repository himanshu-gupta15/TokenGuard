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
import { signUpWithPassword, type SessionResult } from "@/lib/firebase";
import { safeNext } from "@/lib/redirect";

const schema = z.object({
  name: z.string().trim().max(100, "Keep it under 100 characters."),
  email: z.email("Enter a valid email address."),
  password: z.string().min(8, "Use at least 8 characters.").max(128),
});

export function SignUpForm({ next }: { next: string | null }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.infer<typeof schema>>({ resolver: zodResolver(schema), defaultValues: { name: "", email: "", password: "" } });
  const dest = safeNext(next);
  const done = (r: SessionResult) => router.replace(r.user.email_verified ? dest : `/verify-email?next=${encodeURIComponent(dest)}`);
  const onSubmit = form.handleSubmit(async ({ name, email, password }) => {
    setError(null);
    try {
      done(await signUpWithPassword(email, password, name));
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
          <Label htmlFor="name">Name</Label>
          <Input id="name" autoComplete="name" {...form.register("name")} />
          {errors.name ? <p className="text-sm text-destructive">{errors.name.message}</p> : null}
        </div>
        <div className="space-y-2">
          <Label htmlFor="email">Work email</Label>
          <Input id="email" type="email" autoComplete="email" aria-invalid={!!errors.email} aria-describedby="email-error" {...form.register("email")} />
          {errors.email ? (
            <p id="email-error" className="text-sm text-destructive">
              {errors.email.message}
            </p>
          ) : null}
        </div>
        <div className="space-y-2">
          <Label htmlFor="password">Password</Label>
          <Input id="password" type="password" autoComplete="new-password" aria-invalid={!!errors.password} aria-describedby="password-hint" {...form.register("password")} />
          <p id="password-hint" className={errors.password ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
            {errors.password?.message ?? "At least 8 characters."}
          </p>
        </div>
        <FormError message={error} />
        <Button type="submit" size="lg" className="w-full" disabled={isSubmitting}>
          {isSubmitting ? "Creating your account…" : "Create account"}
        </Button>
        <p className="text-center text-xs text-muted-foreground">
          By signing up you agree to the{" "}
          <Link href="/terms" className="underline underline-offset-4">
            terms
          </Link>{" "}
          and{" "}
          <Link href="/privacy" className="underline underline-offset-4">
            privacy policy
          </Link>
          .
        </p>
      </form>
    </>
  );
}
