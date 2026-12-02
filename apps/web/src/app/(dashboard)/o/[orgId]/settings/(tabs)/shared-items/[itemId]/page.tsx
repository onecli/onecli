import type { Metadata } from "next";
import { SharedItemScreen } from "@private/settings";

export const metadata: Metadata = { title: "Shared item" };

interface Props {
  params: Promise<{ orgId: string; itemId: string }>;
}

export default async function SharedItemSettingsPage({ params }: Props) {
  const { orgId, itemId } = await params;
  return <SharedItemScreen orgId={orgId} itemId={itemId} />;
}
