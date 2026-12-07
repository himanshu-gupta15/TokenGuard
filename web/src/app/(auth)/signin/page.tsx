import type { Metadata } from "next";
import Link from "next/link";
import { AuthCard } from "@/components/auth/auth-card";
import { SignInForm } from "@/components/auth/sign-in-form";

export const metadata: Metadata = { title: "Sign in" };

export default async function SignInPage({ searchParams }: PageProps<"/signin">) {
  const next = (await searchParams).next;
  return (
    <AuthCard
      title="Sign in"
      description="Welcome back."
      footer={
        <span>
          New here?{" "}
          <Link href={`/signup${typeof next === "string" ? `?next=${encodeURIComponent(next)}` : ""}`} className="font-medium text-foreground underline-offset-4 hover:underline">
            Create an account
          </Link>
        </span>
      }
    >
      <SignInForm next={typeof next === "string" ? next : null} />
    </AuthCard>
  );
}
