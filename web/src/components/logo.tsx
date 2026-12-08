import Link from "next/link";
import { cn } from "@/lib/utils";

/** The TokenGuard mark: a shield drawn as a "G", with a blue dot. Outline follows the text colour. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cn("size-7 shrink-0", className)} fill="none" aria-hidden>
      <path
        d="M19 7.2V6.2a1.7 1.7 0 0 0-1.7-1.7H6.7A1.7 1.7 0 0 0 5 6.2v4.9c0 4.4 2.9 7.9 7 9.4 4.1-1.5 7-5 7-9.4v-.4h-5.6"
        stroke="currentColor"
        strokeWidth={2.3}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx={9.9} cy={11} r={1.9} fill="#2EA8F5" />
    </svg>
  );
}

export function Logo({ href = "/", className }: { href?: string; className?: string }) {
  return (
    <Link href={href} className={cn("flex items-center gap-2.5 rounded-md font-semibold tracking-tight", className)} aria-label="TokenGuard home">
      <LogoMark />
      <span className="text-[0.9375rem]">TokenGuard</span>
    </Link>
  );
}
