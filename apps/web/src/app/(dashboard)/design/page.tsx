import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isGalleryEnabled } from "./_components/gallery-enabled";
import { DesignGallery } from "./_components/design-gallery";

// The flag is read per request, so one build serves both answers.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Design gallery",
  robots: { index: false, follow: false },
};

export default function DesignPage() {
  if (!isGalleryEnabled()) notFound();
  return <DesignGallery />;
}
