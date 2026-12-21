import { BrandLogo } from "@/lib/components/brand-logo";

/**
 * The frame of the claim page: the logo over one column, with no sidebar
 * and no navigation. It asks for no sign-in: the page first shows what is
 * asked, to whoever holds the link.
 *
 * The root is the page's `main` landmark, logo included, as on the sign-in
 * screens: the page draws outside the dashboard, so nothing else gives a
 * screen reader one.
 */
export default function ClaimLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <main className="bg-muted/20 flex min-h-svh flex-col items-center px-4 py-10 sm:justify-center sm:p-6">
      <BrandLogo />
      <div className="flex w-full max-w-lg flex-col gap-6">{children}</div>
    </main>
  );
}
