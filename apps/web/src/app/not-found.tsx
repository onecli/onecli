import type { Metadata } from "next";
import Link from "next/link";
import { BrandWordmark } from "@/lib/components/brand-wordmark";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <div className="flex h-svh flex-col items-center justify-center gap-4">
      <BrandWordmark />
      <h1 className="text-2xl font-semibold">Page not found</h1>
      <p className="text-muted-foreground text-sm">
        The page you&apos;re looking for doesn&apos;t exist.
      </p>
      <Link
        href="/"
        className="text-brand text-sm underline underline-offset-4"
      >
        Go to Dashboard
      </Link>
    </div>
  );
}
