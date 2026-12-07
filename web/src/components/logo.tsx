import Link from "next/link";
import { ShieldCheck } from "lucide-react";

export function Logo({ href = "/" }: { href?: string }) {
  return (
    <Link href={href} className="flex items-center gap-2 font-semibold tracking-tight" aria-label="TokenGuard home">
      <ShieldCheck className="size-5 text-primary" aria-hidden />
      <span>TokenGuard</span>
    </Link>
  );
}
