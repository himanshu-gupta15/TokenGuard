import type { Metadata } from "next";
import { AuthCard } from "@/components/auth/auth-card";
import { VerifyEmail } from "@/components/auth/verify-email";

export const metadata: Metadata = { title: "Verify your email" };

export default async function VerifyEmailPage({ searchParams }: PageProps<"/verify-email">) {
  const next = (await searchParams).next;
  return (
    <AuthCard title="Check your inbox">
      <VerifyEmail next={typeof next === "string" ? next : null} />
    </AuthCard>
  );
}
