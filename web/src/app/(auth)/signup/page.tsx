import type { Metadata } from "next";
import Link from "next/link";
import { AuthCard } from "@/components/auth/auth-card";
import { SignUpForm } from "@/components/auth/sign-up-form";

export const metadata: Metadata = { title: "Create your account" };

export default async function SignUpPage({ searchParams }: PageProps<"/signup">) {
  const next = (await searchParams).next;
  return (
    <AuthCard
      title="Create your account"
      description="Free while in beta. No card needed."
      footer={
        <span>
          Already have an account?{" "}
          <Link href={`/signin${typeof next === "string" ? `?next=${encodeURIComponent(next)}` : ""}`} className="font-medium text-foreground underline-offset-4 hover:underline">
            Sign in
          </Link>
        </span>
      }
    >
      <SignUpForm next={typeof next === "string" ? next : null} />
    </AuthCard>
  );
}
