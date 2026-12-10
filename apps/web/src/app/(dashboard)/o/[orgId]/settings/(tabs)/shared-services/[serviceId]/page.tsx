import type { Metadata } from "next";
import { SharedServiceScreen } from "@private/settings";

export const metadata: Metadata = { title: "Shared service" };

interface Props {
  params: Promise<{ orgId: string; serviceId: string }>;
}

export default async function SharedServiceSettingsPage({ params }: Props) {
  const { orgId, serviceId } = await params;
  return <SharedServiceScreen orgId={orgId} serviceId={serviceId} />;
}
