import type { Metadata } from "next";
import { CLAIM_PREVIEW } from "@/lib/link-previews";
import { ClaimPage } from "./_components/claim-page";

export const metadata: Metadata = CLAIM_PREVIEW;

export default function Page() {
  return <ClaimPage />;
}
