import type { Metadata } from "next";
import { ContactForm } from "@/components/billing/contact-form";
import { PageHero } from "@/components/page-hero";

export const metadata: Metadata = { title: "Contact sales" };

export default function ContactPage() {
  return (
    <>
      <PageHero eyebrow="Enterprise" title="Contact sales">
        Tell us about your team and volume. We usually answer within one business day.
      </PageHero>
      <div className="container-page max-w-3xl py-12 md:py-16">
        <ContactForm />
      </div>
    </>
  );
}
