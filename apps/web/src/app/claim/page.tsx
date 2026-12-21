import type { Metadata } from "next";
import { ClaimPage } from "./_components/claim-page";

export const metadata: Metadata = { title: "Approve your agent" };

export default function Page() {
  return <ClaimPage />;
}
