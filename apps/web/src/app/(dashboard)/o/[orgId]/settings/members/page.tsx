import type { Metadata } from "next";
import { MembersScreen } from "@private/settings";

export const metadata: Metadata = { title: "Team" };

interface Props {
  params: Promise<{ orgId: string }>;
}

export default async function MembersPage({ params }: Props) {
  const { orgId } = await params;
  return <MembersScreen orgId={orgId} />;
}
