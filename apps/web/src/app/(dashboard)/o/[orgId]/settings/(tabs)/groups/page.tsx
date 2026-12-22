import type { Metadata } from "next";
import { GroupsScreen } from "@private/settings";

export const metadata: Metadata = { title: "Groups" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function GroupsSettingsPage({ params }: Props) {
  const { orgId } = await params;
  return <GroupsScreen orgId={orgId} />;
}
