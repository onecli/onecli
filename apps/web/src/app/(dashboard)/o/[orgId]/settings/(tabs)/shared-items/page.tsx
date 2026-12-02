import type { Metadata } from "next";
import { SharedItemsScreen } from "@private/settings";

export const metadata: Metadata = { title: "Shared items" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function SharedItemsSettingsPage({ params }: Props) {
  const { orgId } = await params;
  return <SharedItemsScreen orgId={orgId} />;
}
