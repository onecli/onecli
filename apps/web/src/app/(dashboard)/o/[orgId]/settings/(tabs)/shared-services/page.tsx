import type { Metadata } from "next";
import { SharedServicesScreen } from "@private/settings";

export const metadata: Metadata = { title: "Shared services" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function SharedServicesSettingsPage({ params }: Props) {
  const { orgId } = await params;
  return <SharedServicesScreen orgId={orgId} />;
}
