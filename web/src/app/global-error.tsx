"use client";
import "./globals.css";
import { RouteError } from "@/components/route-error";

/** Replaces the root layout when it fails, so it brings its own <html>. */
export default function GlobalError(props: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body>
        <RouteError {...props} />
      </body>
    </html>
  );
}
