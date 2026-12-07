import type { Metadata } from "next";
import { ContactForm } from "@/components/billing/contact-form";

export const metadata: Metadata = { title: "Contact sales" };

export default function ContactPage() {
  return (
    <div className="mx-auto max-w-2xl px-4 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">Contact sales</h1>
      <p className="mt-2 text-muted-foreground">Tell us about your team and volume. We usually answer within one business day.</p>
      <ContactForm />
    </div>
  );
}
