import type { Metadata } from "next";
import { AuthCard } from "@/components/auth/auth-card";
import { AcceptInvite } from "@/components/auth/accept-invite";

export const metadata: Metadata = { title: "Join an organization" };

export default function InvitePage() {
  return (
    <AuthCard title="You're invited" description="Join your team on TokenGuard.">
      <AcceptInvite />
    </AuthCard>
  );
}
